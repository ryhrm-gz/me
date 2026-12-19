import { existsSync, readFileSync } from "node:fs";
import { createTestD1 } from "../test/helpers/d1";
import { parseTokyoDateTime } from "../worker/memory/dates";
import { EMBEDDING_MODEL, embeddingText, embedTexts } from "../worker/memory/embed";
import { DECISION_MODEL } from "../worker/memory/llm";
import { RERANK_CRITERIA } from "../worker/memory/prompts";
import { recall, WEIGHTS } from "../worker/memory/recall";
import { MAX_RERANK_CONTENT_CHARS, normalizeDecisionScore, RERANK_MIN_SCORE, RERANK_TIMEOUT_MS } from "../worker/memory/rerank";
import { evalAi, mapLimit, mean, pct, percentile, type Call, type Rewrite } from "./ai";

// A reference is a memory id or a topic key; an array means "any of these" (duplicates of one memory)
type Ref = string | string[];
type Question = { id: string; tag: string; q: string; must: Ref[]; ok: string[] };
type Row = Record<string, any>;
type Variant = { name: string; rewrite?: Rewrite; weights?: Record<string, any>; embedding?: string };
type Outcome = { q: Question; ids: string[]; candidates: { id: string; score: number }[]; ms: number; calls: Call[] };

const ANALYZE = "google/gemini-3.5-flash-lite";
const SCOUT = "@cf/meta/llama-4-scout-17b-16e-instruct";
const QWEN = "@cf/qwen/qwen3-embedding-0.6b";
const LIMIT = 10;

// The worker gives up on these calls after this long (llm.ts, rerank.ts)
const TIMEOUT_MS: Record<string, number> = { [ANALYZE]: 8_000, [DECISION_MODEL]: RERANK_TIMEOUT_MS };

const isAnalyze = (model: string) => model === ANALYZE || model === SCOUT;
const VARIANTS: Variant[] = [
  { name: "baseline" },
  { name: "no-rerank", rewrite: (m) => (m === DECISION_MODEL ? "fail" : undefined) },
  { name: "analyze-scout", rewrite: (m) => (m === ANALYZE ? "fail" : undefined) },
  { name: "analyze-none", rewrite: (m) => (isAnalyze(m) ? "fail" : undefined) },
  { name: "embed-qwen3", embedding: QWEN },
  { name: "weights-flat", weights: { key: 1, memoriesFts: 1, queryVector: 1, hydeVector: 1, messagesFts: 1, dateRange: { day: 1, week: 1, month: 1, broad: 1 } } },
  { name: "weights-vector", weights: { queryVector: 2, hydeVector: 2 } },
];

export async function run(o: { ai: any; gatewayId: string; only?: string[]; repeat: number; distractors: boolean; verbose: boolean }): Promise<void> {
  const local = (name: string) => JSON.parse(readFileSync(new URL(`./local/${name}`, import.meta.url), "utf8"));
  if (!existsSync(new URL("./local/questions.json", import.meta.url))) throw new Error("eval/local/questions.json is missing (see eval/README.md)");
  const snapshot = local("snapshot.json") as { memories: Row[]; messages: Row[] };
  const { reference_date: referenceDate, questions } = local("questions.json") as { reference_date: string; questions: Question[] };

  if (o.distractors) snapshot.memories.push(...distractors());

  const active = snapshot.memories.filter((m) => m.status === "active");
  const resolve = (ref: string): string => {
    const m = active.find((row) => row.id === ref || row.topic_key === ref);
    if (!m) throw new Error(`unknown memory reference: ${ref}`);
    return m.id;
  };
  for (const q of questions) {
    q.must = q.must.map((r) => (Array.isArray(r) ? r.map(resolve) : resolve(r)));
    q.ok = q.ok.map(resolve);
  }

  const DB = await loadDb(snapshot);
  const defaults = structuredClone(WEIGHTS);
  const table: Row[] = [];
  let baseline: Outcome[] = [];

  for (const variant of VARIANTS.filter((v) => !o.only || o.only.includes(v.name))) {
    Object.assign(WEIGHTS, structuredClone(defaults), variant.weights);
    const outcomes: Outcome[] = [];
    for (let round = 0; round < o.repeat; round++) {
      const makeEnv = (calls: Call[], rewrite?: Rewrite) =>
        ({ AI: evalAi(o.ai, { rewrite, round, calls }), DB, AI_GATEWAY_ID: o.gatewayId }) as unknown as Env;
      const embedDocs: Rewrite | undefined = variant.embedding ? (_, input) => ({ model: variant.embedding!, input: { documents: input.text } }) : undefined;
      const index = await buildIndex(makeEnv([], embedDocs), active);

      outcomes.push(
        ...(await mapLimit(questions, 3, async (q) => {
          const calls: Call[] = [];
          const rewrite: Rewrite = (model, input) => {
            if (variant.embedding && model === EMBEDDING_MODEL) {
              // The HyDE sentence is written like a stored memory, so only the question itself is embedded as a query
              return { model: variant.embedding, input: input.text[0] === q.q ? { queries: input.text } : { documents: input.text } };
            }
            return variant.rewrite?.(model, input);
          };
          const env = Object.assign(makeEnv(calls, rewrite), { VECTORIZE: index });
          const result = await recall(env, q.q, { referenceDate, limit: LIMIT });
          return { q, ids: result.results.map((r) => r.id), candidates: rerankCandidates(calls, active), ms: criticalPath(calls), calls };
        })),
      );
    }
    if (variant.name === "baseline") baseline = outcomes;
    table.push({ variant: variant.name, ...score(outcomes), ...beforeRerank(outcomes), ...failures(outcomes) });
    if (o.verbose) printMisses(variant.name, outcomes, active);
  }
  Object.assign(WEIGHTS, defaults);

  console.log(`\n${questions.length} questions x ${o.repeat}, ${active.length} active memories, limit ${LIMIT}`);
  console.table(table);

  if (baseline.length) {
    console.log("\nRerank threshold, recomputed from the baseline scores");
    console.table(
      [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5, 0.6].map((t) => ({
        threshold: t === RERANK_MIN_SCORE ? `${t} (now)` : `${t}`,
        ...score(baseline.map((x) => ({ ...x, ids: [...x.candidates].sort((a, b) => b.score - a.score).filter((c) => c.score >= t).slice(0, LIMIT).map((c) => c.id) }))),
      })),
    );
    const answerScores = baseline.flatMap((x) => x.q.must.map((r) => Math.max(0, ...x.candidates.filter((c) => [r].flat().includes(c.id)).map((c) => c.score))));
    const otherScores = baseline.flatMap((x) => x.candidates.filter((c) => !x.q.ok.includes(c.id) && !x.q.must.flat().includes(c.id)).map((c) => c.score));
    console.log(`Lowest scores of an answer: ${answerScores.sort((a, b) => a - b).slice(0, 8).map((x) => x.toFixed(2)).join(", ")}`);
    console.log(`Highest scores of an unrelated memory: ${otherScores.sort((a, b) => b - a).slice(0, 8).map((x) => x.toFixed(2)).join(", ")}`);
    console.log("\nBaseline by question type");
    console.table([...new Set(questions.map((q) => q.tag))].map((tag) => ({ tag, ...score(baseline.filter((x) => x.q.tag === tag)) })));
  }
}

/** Fictional memories on topics no question asks about, to see how search holds up in a larger store. */
function distractors(): Row[] {
  const items = JSON.parse(readFileSync(new URL("./cases/distractors.json", import.meta.url), "utf8")) as Row[];
  return items.map((m, i) => ({
    id: `distractor-${i}`,
    type: m.type,
    topic_key: null,
    summary: m.summary,
    content: m.content,
    search_queries: JSON.stringify(m.search_queries),
    event_at: parseTokyoDateTime(m.event_at),
    status: "active",
    pinned: 0,
    source: "eval",
    source_message_ids: null,
    created_at: 0,
    updated_at: 0,
  }));
}

/** The snapshot in an in-memory SQLite database with the real schema, including full-text search. */
async function loadDb(snapshot: { memories: Row[]; messages: Row[] }): Promise<D1Database> {
  const db = createTestD1();
  await db.exec(readFileSync(new URL("../migrations/0001_memories_fts.sql", import.meta.url), "utf8"));
  for (const table of ["messages", "memories"] as const) {
    for (const row of snapshot[table]) {
      const cols = Object.keys(row);
      await db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...Object.values(row)).run();
    }
  }
  return db;
}

/** Exact cosine search in memory, standing in for Vectorize. Tasks are not indexed, as in production. */
async function buildIndex(env: Env, active: Row[]): Promise<{ query: (v: number[], o: { topK: number }) => Promise<unknown> }> {
  const rows = active.filter((m) => m.type !== "task");
  const texts = rows.map((m) => embeddingText({ content: m.content, searchQueries: JSON.parse(m.search_queries) }));
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += 50) vectors.push(...(await embedTexts(env, texts.slice(i, i + 50))));
  const cosine = (a: number[], b: number[]) => {
    let dot = 0, aa = 0, bb = 0;
    for (let i = 0; i < a.length; i++) (dot += a[i]! * b[i]!), (aa += a[i]! ** 2), (bb += b[i]! ** 2);
    return dot / Math.sqrt(aa * bb);
  };
  return {
    async query(vector, { topK }) {
      const matches = rows.map((m, i) => ({ id: m.id, score: cosine(vector, vectors[i]!) })).sort((a, b) => b.score - a.score);
      return { matches: matches.slice(0, topK) };
    },
  };
}

/** Every reranked candidate with its normalized score, including those recall() dropped, in RRF order. */
function rerankCandidates(calls: Call[], active: Row[]): Outcome["candidates"] {
  const call = calls.find((c) => c.model === DECISION_MODEL && c.output);
  if (!call) return [];
  const { memories } = JSON.parse(call.input.input) as { memories: Record<string, Row> };
  const answers = (call.output.answers ?? call.output.result?.answers) as Record<string, { score: number }>;
  return Object.entries(memories).map(([key, shown]) => {
    const m = active.find((row) => row.summary === shown.summary && row.content.slice(0, MAX_RERANK_CONTENT_CHARS / 2) === shown.content.slice(0, MAX_RERANK_CONTENT_CHARS / 2));
    if (!m) throw new Error("reranked memory not found in the snapshot");
    return { id: m.id, score: normalizeDecisionScore(answers[key]!.score, RERANK_CRITERIA.length) };
  });
}

/** Model time of one recall: analysis and query embedding run in parallel, then HyDE embedding, then reranking. */
function criticalPath(calls: Call[]): number {
  const sum = (match: (c: Call) => boolean) => calls.filter(match).reduce((total, c) => total + c.ms, 0);
  const embeds = calls.filter((c) => c.model === EMBEDDING_MODEL || c.model === QWEN);
  return Math.max(sum((c) => isAnalyze(c.model)), embeds[0]?.ms ?? 0) + (embeds[1]?.ms ?? 0) + sum((c) => c.model === DECISION_MODEL);
}

const covers = (ref: Ref, ids: string[]) => (Array.isArray(ref) ? ref.some((r) => ids.includes(r)) : ids.includes(ref));

function score(outcomes: Outcome[]): Row {
  const answerable = outcomes.filter((x) => x.q.must.length > 0);
  const none = outcomes.filter((x) => x.q.must.length === 0);
  const found = (x: Outcome, k: number) => mean(x.q.must.map((r) => (covers(r, x.ids.slice(0, k)) ? 1 : 0)));
  const noise = (x: Outcome) => x.ids.filter((id) => !x.q.ok.includes(id) && !covers(id, x.q.must.flat())).length;
  return {
    "hit@1": answerable.length ? pct(mean(answerable.map((x) => (x.ids[0] && x.q.must.flat().includes(x.ids[0]) ? 1 : 0)))) : "-",
    "recall@3": answerable.length ? pct(mean(answerable.map((x) => found(x, 3)))) : "-",
    "recall@10": answerable.length ? pct(mean(answerable.map((x) => found(x, LIMIT)))) : "-",
    "related kept": pct(mean(outcomes.flatMap((x) => x.q.ok.map((id) => (x.ids.includes(id) ? 1 : 0))))),
    "noise/answerable": Number(mean(answerable.map(noise)).toFixed(2)),
    "noise/none": none.length ? Number(mean(none.map(noise)).toFixed(2)) : "-",
    "p50 ms": percentile(outcomes.map((x) => x.ms), 0.5),
    "p95 ms": percentile(outcomes.map((x) => x.ms), 0.95),
  };
}

/**
 * Where RRF alone puts the answers. With few memories nearly all of them reach the reranker, which hides
 * differences between the search routes; these columns show them, and matter more as the store grows.
 */
function beforeRerank(outcomes: Outcome[]): Row {
  const ranks = outcomes
    .filter((x) => x.candidates.length > 0)
    .flatMap((x) => x.q.must.map((r) => x.candidates.findIndex((c) => [r].flat().includes(c.id))))
    .map((i) => (i < 0 ? Infinity : i + 1));
  if (!ranks.length) return { "rrf@5": "-", "rrf@10": "-", "rrf worst": "-" };
  const within = (k: number) => pct(mean(ranks.map((r) => (r <= k ? 1 : 0))));
  return { "rrf@5": within(5), "rrf@10": within(10), "rrf worst": Math.max(...ranks) };
}

function failures(outcomes: Outcome[]): Row {
  const calls = outcomes.flatMap((x) => x.calls);
  return { errors: calls.filter((c) => c.error).length, "over timeout": calls.filter((c) => c.ms > (TIMEOUT_MS[c.model] ?? Infinity)).length };
}

function printMisses(name: string, outcomes: Outcome[], active: Row[]): void {
  const label = (id: string) => active.find((m) => m.id === id)!.summary.slice(0, 24);
  for (const x of outcomes) {
    const missing = x.q.must.filter((r) => !covers(r, x.ids.slice(0, 3)));
    const noise = x.ids.filter((id) => !x.q.ok.includes(id) && !x.q.must.flat().includes(id));
    if (!missing.length && !noise.length) continue;
    const at = (id: string) => x.candidates.find((c) => c.id === id)?.score.toFixed(2) ?? "not a candidate";
    console.log(`[${name}] ${x.q.id} ${x.q.q}`);
    for (const r of missing) console.log(`   missing from top 3: ${[r].flat().map((id) => `${label(id)} (${at(id)})`).join(" | ")}`);
    if (noise.length) console.log(`   noise: ${noise.map((id) => `${label(id)} (${at(id)})`).join(" | ")}`);
  }
}
