import * as v from "valibot";
import type { Memory } from "../db/schema";
import { describeDateFact, isDateString, mergeDateRanges, resolveRelativeDates, tokyoToday } from "./dates";
import { embedTexts } from "./embed";
import { errorName, llmJson } from "./llm";
import { ANALYZE_SYSTEM } from "./prompts";
import { RERANK_CANDIDATE_LIMIT, rerankMemories, type RankedMemory } from "./rerank";
import { activeTopicKeys, getMemories, toView, type MemoryView } from "./store";

const RRF_K = 60;
const ROUTE_LIMIT = 20;
const MAX_DATE_RANGES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const MESSAGE_HIT_LIMIT = 10;

// §7.2 route weights
export const WEIGHTS = {
  key: 3.0,
  dateRange: { day: 2.0, week: 1.5, month: 0.8, broad: 0.5 },
  memoriesFts: 1.0,
  queryVector: 1.0,
  hydeVector: 1.0,
  messagesFts: 0.3,
} as const;

const AnalysisSchema = v.object({
  topic_keys: v.array(v.string()),
  terms: v.array(v.string()),
  hyde: v.string(),
});
type Analysis = v.InferOutput<typeof AnalysisSchema>;

export type RecallRanking = "rerank" | "rrf";

export type RecallResult = {
  reference_date: string;
  date_facts: string[];
  ranking: RecallRanking;
  results: (Pick<MemoryView, "id" | "type" | "topic_key" | "summary" | "content" | "event_at" | "updated_at"> & { score: number })[];
};

export async function recall(env: Env, query: string, opts: { referenceDate?: string; limit?: number } = {}): Promise<RecallResult> {
  const referenceDate = opts.referenceDate && isDateString(opts.referenceDate) ? opts.referenceDate : tokyoToday();
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 30);

  // 1. Resolve relative dates in code, then run query analysis and query embedding in parallel.
  // Either analysis or embedding may fail without failing recall.
  const resolvedDates = resolveRelativeDates(query, referenceDate);
  const dateFacts = resolvedDates.map(describeDateFact);
  const allDateRanges = mergeDateRanges(resolvedDates);
  const dateRanges = allDateRanges.slice(-MAX_DATE_RANGES);

  const keysPromise = activeTopicKeys(env);
  const [keys, analysis, queryVector] = await Promise.all([
    keysPromise,
    keysPromise
      .then((existing) =>
        llmJson(
          env,
          "analyze",
          ANALYZE_SYSTEM,
          {
            today: referenceDate,
            ...(dateFacts.length > 0 ? { date_facts: dateFacts } : {}),
            existing_topic_keys: existing,
            question: query,
          },
          AnalysisSchema,
        ),
      )
      .catch(() => null),
    embedTexts(env, [query])
      .then((v) => v[0]!)
      .catch(() => null),
  ]);

  const hydeVector = analysis?.hyde.trim()
    ? await embedTexts(env, [analysis.hyde])
        .then((v) => v[0]!)
        .catch(() => null)
    : null;

  // 2. Search every route in parallel (active memories only)
  const terms = searchTerms(query, analysis);
  const knownKeys = new Set(keys);
  const candidateKeys = (analysis?.topic_keys ?? []).filter((k) => knownKeys.has(k));

  const [byKey, byDateRange, byFts, byQueryVec, byHydeVec, byMessages] = await Promise.all([
    route("key", searchByKeys(env, candidateKeys)),
    dateRanges.length ? route("date_range", searchByDateRanges(env, dateRanges)) : [],
    route("memories_fts", searchMemoriesText(env, terms)),
    queryVector ? route("query_vector", searchVector(env, queryVector)) : [],
    hydeVector ? route("hyde_vector", searchVector(env, hydeVector)) : [],
    route("messages_fts", searchMessagesText(env, terms)),
  ]);

  // 3. Reciprocal rank fusion
  const scores = rrf([
    { weight: WEIGHTS.key, ids: byKey },
    { weight: dateRangeWeight(dateRanges), ids: byDateRange },
    { weight: WEIGHTS.memoriesFts, ids: byFts },
    { weight: WEIGHTS.queryVector, ids: byQueryVec },
    { weight: WEIGHTS.hydeVector, ids: byHydeVec },
    { weight: WEIGHTS.messagesFts, ids: byMessages },
  ]);

  const rows = (await getMemories(env, [...scores.keys()])).filter((m) => m.status === "active");
  const candidates = rankRows(rows, scores).slice(0, Math.max(RERANK_CANDIDATE_LIMIT, limit));

  // 4. Cross-Encoder reranking with Gemini Decision 1 (falls back to RRF order on error)
  let reranked: RankedMemory[] = candidates;
  let ranking: RecallRanking = "rrf";
  if (candidates.length > 0) {
    try {
      reranked = await rerankMemories(env, candidates, {
        query,
        referenceDate,
        dateFacts,
        dateRanges: allDateRanges,
      });
      ranking = "rerank";
    } catch (e) {
      console.warn(`recall rerank failed (${errorName(e)}), using RRF order`);
    }
  }

  const ranked = reranked.slice(0, limit);

  return {
    reference_date: referenceDate,
    date_facts: dateFacts,
    ranking,
    results: ranked.map(({ memory, score }) => {
      const view = toView(memory);
      return {
        id: view.id,
        type: view.type,
        topic_key: view.topic_key,
        summary: view.summary,
        content: view.content,
        event_at: view.event_at,
        updated_at: view.updated_at,
        score: Math.round(score * 10_000) / 10_000,
      };
    }),
  };
}

/** A failing route contributes nothing instead of failing the whole recall. */
async function route(name: string, search: Promise<string[]>): Promise<string[]> {
  try {
    return await search;
  } catch (e) {
    console.warn(`recall route ${name} failed (${e instanceof Error ? e.name : "unknown"})`);
    return [];
  }
}

/** Weighted RRF: score(d) = Σ weight / (k + rank), rank starting at 1. */
export function rrf(lists: { weight: number; ids: string[] }[], k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>();
  for (const { weight, ids } of lists) {
    ids.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + weight / (k + i + 1)));
  }
  return scores;
}

/** Narrower ranges are stronger signals; broad ranges (month/year) must not crowd out topical hits. */
export function dateRangeWeight(ranges: readonly [number, number][]): number {
  const days = ranges.reduce((sum, [start, end]) => sum + Math.max(0, end - start), 0) / DAY_MS;
  if (days <= 0) return 0;
  if (days <= 1) return WEIGHTS.dateRange.day;
  if (days <= 7) return WEIGHTS.dateRange.week;
  if (days <= 35) return WEIGHTS.dateRange.month;
  return WEIGHTS.dateRange.broad;
}

/** Highest score first; ties go to the most recently updated memory. */
export function rankRows(rows: Memory[], scores: Map<string, number>): { memory: Memory; score: number }[] {
  return rows
    .map((memory) => ({ memory, score: scores.get(memory.id) ?? 0 }))
    .sort((a, b) => b.score - a.score || b.memory.updatedAt - a.memory.updatedAt);
}

const SHORT_EN_STOPWORDS = new Set([
  "a", "i", "am", "an", "as", "at", "be", "by", "do", "he", "if", "in",
  "is", "it", "me", "my", "no", "of", "on", "or", "so", "to", "up", "us", "we",
]);
const ALL_CAPS_ACRONYMS = new Set(["IT", "US"]);
const isShortStopword = (t: string) => SHORT_EN_STOPWORDS.has(t.toLowerCase()) && !ALL_CAPS_ACRONYMS.has(t);

/**
 * Terms for full-text search: the analysis terms, plus words taken from the query itself
 * (runs of kanji, katakana or Latin letters; hiragana runs and short English stopwords are skipped).
 */
export function searchTerms(query: string, analysis: Pick<Analysis, "terms"> | null): string[] {
  const fromQuery = query.normalize("NFKC").match(/[\p{Script=Han}々]+|[\p{Script=Katakana}ー]+|[\p{Script=Latin}\p{N}][\p{Script=Latin}\p{N}_.+#-]*/gu) ?? [];
  const words = [...(analysis?.terms ?? []), ...fromQuery]
    .map((t) => t.normalize("NFKC").trim())
    .filter((t) => t && !/^[\p{Script=Hiragana}ー]+$/u.test(t) && !isShortStopword(t));
  return [...new Set(words)].slice(0, 20);
}

/** trigram FTS needs at least 3 characters; shorter terms are matched directly in SQL. */
export function splitTerms(terms: string[]): { fts: string | null; short: string[] } {
  const long = terms.filter((t) => [...t].length >= 3);
  const short = terms.filter((t) => [...t].length < 3 && !isShortStopword(t));
  const fts = long.length ? long.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ") : null;
  return { fts, short };
}

const likePattern = (t: string) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const globEscape = (t: string) => t.replace(/[*?[]/g, (c) => `[${c}]`);

/**
 * Matches short (< 3 char) terms. Terms starting or ending with an ASCII letter use case-folded
 * GLOB with `[^a-z]` boundaries so "go" does not match "good"/"ago" while still matching "Go言語".
 */
function shortMatch(column: string, term: string, index: number): { sql: string; bind: string } {
  const lower = term.toLowerCase();
  const hasAsciiLeft = /^[a-z]/.test(lower);
  const hasAsciiRight = /[a-z]$/.test(lower);
  if (hasAsciiLeft || hasAsciiRight) {
    const left = hasAsciiLeft ? "[^a-z]" : "";
    const right = hasAsciiRight ? "[^a-z]" : "";
    return {
      sql: `(' ' || lower(${column}) || ' ') GLOB ?${index}`,
      bind: `*${left}${globEscape(lower)}${right}*`,
    };
  }
  return {
    sql: `${column} LIKE ?${index} ESCAPE '\\'`,
    bind: likePattern(term),
  };
}

async function searchByKeys(env: Env, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const placeholders = keys.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(
    `SELECT id, topic_key FROM memories WHERE status = 'active' AND topic_key IN (${placeholders})`,
  )
    .bind(...keys)
    .all<{ id: string; topic_key: string }>();
  // Keep the order the analysis returned the keys in
  return keys.flatMap((k) => results.filter((r) => r.topic_key === k).map((r) => r.id));
}

export function buildDateRangeQuery(ranges: readonly [number, number][]): { sql: string; params: number[] } | null {
  const bounded = ranges.slice(-MAX_DATE_RANGES);
  if (bounded.length === 0) return null;
  const clauses = bounded.map((_, i) => `(event_at >= ?${i * 2 + 1} AND event_at < ?${i * 2 + 2})`);
  const limitParam = bounded.length * 2 + 1;
  return {
    sql: `SELECT id FROM memories
     WHERE status = 'active' AND type = 'event' AND (${clauses.join(" OR ")})
     ORDER BY event_at DESC, updated_at DESC LIMIT ?${limitParam}`,
    params: [...bounded.flat(), ROUTE_LIMIT],
  };
}

async function searchByDateRanges(env: Env, ranges: readonly [number, number][]): Promise<string[]> {
  const q = buildDateRangeQuery(ranges);
  if (!q) return [];
  const { results } = await env.DB.prepare(q.sql)
    .bind(...q.params)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

async function searchMemoriesText(env: Env, terms: string[]): Promise<string[]> {
  const { fts, short } = splitTerms(terms);
  const ids: string[] = [];
  if (fts) {
    const { results } = await env.DB.prepare(
      `SELECT m.id FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH ?1 AND m.status = 'active'
       ORDER BY bm25(memories_fts, 2.0, 1.0, 1.0) LIMIT ?2`,
    )
      .bind(fts, ROUTE_LIMIT)
      .all<{ id: string }>();
    ids.push(...results.map((r) => r.id));
  }
  if (short.length) {
    const clauses = short.map((_, i) => `(summary LIKE ?${i + 1} ESCAPE '\\' OR content LIKE ?${i + 1} ESCAPE '\\' OR search_queries LIKE ?${i + 1} ESCAPE '\\')`);
    const { results } = await env.DB.prepare(
      `SELECT id FROM memories WHERE status = 'active' AND (${clauses.join(" OR ")}) ORDER BY updated_at DESC LIMIT ${ROUTE_LIMIT}`,
    )
      .bind(...short.map(likePattern))
      .all<{ id: string }>();
    ids.push(...results.map((r) => r.id));
  }
  return [...new Set(ids)];
}

const ACTIVE_MESSAGE_LINKS_CTE = `links AS MATERIALIZED (
  SELECT m.id AS mem_id, m.updated_at, j.value AS mid
  FROM memories m, json_each(m.source_message_ids) j
  WHERE m.status = 'active'
)`;

/** Matches source messages, then ranks the active memories that cite them. */
export async function searchMessagesText(env: Env, terms: string[]): Promise<string[]> {
  const { fts, short } = splitTerms(terms);
  const searches: Promise<string[]>[] = [];
  if (fts) {
    searches.push(
      env.DB.prepare(
        `WITH ${ACTIVE_MESSAGE_LINKS_CTE},
         hits AS (
           SELECT messages.id AS mid, bm25(messages_fts) AS rank
           FROM messages_fts JOIN messages ON messages.rowid = messages_fts.rowid
           WHERE messages_fts MATCH ?1 AND messages.id IN (SELECT mid FROM links)
           ORDER BY rank LIMIT ${MESSAGE_HIT_LIMIT}
         )
         SELECT l.mem_id AS id
         FROM hits
         JOIN links l ON l.mid = hits.mid
         GROUP BY l.mem_id
         ORDER BY MIN(hits.rank), MAX(l.updated_at) DESC, l.mem_id DESC
         LIMIT ?2`,
      )
        .bind(fts, ROUTE_LIMIT)
        .all<{ id: string }>()
        .then(({ results }) => results.map((r) => r.id)),
    );
  }
  if (short.length) {
    const matchers = short.map((t, i) => shortMatch("msg.content", t, i + 1));
    const matches = matchers.map((m) => `CASE WHEN ${m.sql} THEN 1 ELSE 0 END`).join(" + ");
    searches.push(
      env.DB.prepare(
        `WITH ${ACTIVE_MESSAGE_LINKS_CTE},
         scored AS MATERIALIZED (
           SELECT msg.id AS mid, (${matches}) AS matches, msg.ts
           FROM (SELECT DISTINCT mid FROM links) c
           JOIN messages msg ON msg.id = c.mid
         )
         SELECT l.mem_id AS id
         FROM scored s
         JOIN links l ON l.mid = s.mid
         WHERE s.matches > 0
         GROUP BY l.mem_id
         ORDER BY MAX(s.matches) DESC, MAX(s.ts) DESC, MAX(l.updated_at) DESC, l.mem_id DESC
         LIMIT ?${matchers.length + 1}`,
      )
        .bind(...matchers.map((m) => m.bind), ROUTE_LIMIT)
        .all<{ id: string }>()
        .then(({ results }) => results.map((r) => r.id)),
    );
  }
  if (searches.length === 0) return [];
  const settled = await Promise.allSettled(searches);
  const ids: string[] = [];
  const failures: unknown[] = [];
  for (const res of settled) {
    if (res.status === "fulfilled") ids.push(...res.value);
    else failures.push(res.reason);
  }
  if (failures.length === searches.length) throw failures[0];
  for (const err of failures) {
    console.warn(`recall route messages_fts partial failure (${err instanceof Error ? err.name : "unknown"})`);
  }
  return [...new Set(ids)].slice(0, ROUTE_LIMIT);
}

async function searchVector(env: Env, vector: number[]): Promise<string[]> {
  const res = await env.VECTORIZE.query(vector, { topK: ROUTE_LIMIT, filter: { status: "active" }, returnMetadata: "none" });
  return res.matches.map((m) => m.id);
}
