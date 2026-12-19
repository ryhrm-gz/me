import { readFileSync } from "node:fs";
import { extractMemories, normalizeExtracted, type ExtractedMemory } from "../worker/memory/extract";
import { verifyMemories } from "../worker/memory/verify";
import { evalAi, mapLimit, mean, pct, percentile, type Call, type Rewrite } from "./ai";

// Regular expressions are matched against summary + content. A missing event_at is not checked.
type Expected = { type: string; key?: string; has: string[]; event_at?: string | null };
type Case = { id: string; today: string; keys: string[]; text: string; expect: Expected[]; forbid?: string[]; max: number };

const HYDROGEN = "google/gemini-4-hydrogen";
const HELIUM = "google/gemini-helium";
const isGemini = (model: string) => model.startsWith("google/");
// [input, output] in USD per 1M tokens, from the official price lists (2026-12-19)
const PRICES: Record<string, [number, number]> = {
  [HELIUM]: [1.5, 7.5],
  [HYDROGEN]: [1.5, 7.5],
  "@cf/meta/llama-4-scout-17b-16e-instruct": [0.27, 0.85],
};
const use = (model: string): Rewrite => (current, input) => (isGemini(current) ? { model, input } : undefined);
const VARIANTS: { name: string; rewrite: Rewrite }[] = [
  { name: "helium", rewrite: use(HELIUM) },
  { name: "hydrogen", rewrite: use(HYDROGEN) },
  { name: "scout", rewrite: (model) => (isGemini(model) ? "fail" : undefined) },
];

type Checks = { found: number[]; key: number[]; date: number[]; extra: number; forbidden: number; notes: string[] };

export async function run(o: { ai: any; gatewayId: string; only?: string[]; repeat: number; verbose: boolean }): Promise<void> {
  const cases = JSON.parse(readFileSync(new URL("./cases/remember.json", import.meta.url), "utf8")) as Case[];
  const table: Record<string, unknown>[] = [];

  for (const variant of VARIANTS.filter((v) => !o.only || o.only.includes(v.name))) {
    const calls: Call[] = [];
    const runs = Array.from({ length: o.repeat }, (_, round) => cases.map((c) => ({ c, round }))).flat();
    const results = await mapLimit(runs, 3, async ({ c, round }) => {
      const mine: Call[] = [];
      const env = { AI: evalAi(o.ai, { rewrite: variant.rewrite, round, calls: mine }), AI_GATEWAY_ID: o.gatewayId } as unknown as Env;
      try {
        const extracted = clean(await extractMemories(env, c.text, c.today, c.keys));
        const verified = clean(await verifyMemories(env, c.text, c.today, extracted));
        return { c, round, extracted: check(c, extracted), verified: check(c, verified), failed: false };
      } catch {
        return { c, round, extracted: check(c, []), verified: check(c, []), failed: true };
      } finally {
        calls.push(...mine);
      }
    });

    for (const stage of ["extracted", "verified"] as const) {
      const all = results.map((r) => r[stage]);
      table.push({
        variant: variant.name,
        stage,
        found: pct(mean(all.flatMap((x) => x.found))),
        "key ok": pct(mean(all.flatMap((x) => x.key))),
        "date ok": pct(mean(all.flatMap((x) => x.date))),
        extra: all.reduce((n, x) => n + x.extra, 0),
        forbidden: all.reduce((n, x) => n + x.forbidden, 0),
        ...(stage === "verified"
          ? {
              failed: results.filter((r) => r.failed).length,
              "p50 ms/call": percentile(calls.map((c) => c.ms), 0.5),
              "p95 ms/call": percentile(calls.map((c) => c.ms), 0.95),
              "USD/remember": (calls.reduce((n, c) => n + cost(c), 0) / runs.length).toFixed(5),
            }
          : {}),
      });
    }
    if (o.verbose) {
      for (const r of results) {
        for (const stage of ["extracted", "verified"] as const) {
          for (const note of r[stage].notes) console.log(`[${variant.name}] ${r.c.id} #${r.round} ${stage}: ${note}`);
        }
      }
      for (const c of calls.filter((x) => x.error)) console.log(`[${variant.name}] ${c.model}: ${c.error}`);
    }
  }

  console.log(`\n${cases.length} texts about fictional people x ${o.repeat}`);
  console.table(table);
}

const clean = (items: ExtractedMemory[]) => items.map(normalizeExtracted).filter((m): m is ExtractedMemory => m !== null);

function check(c: Case, memories: ExtractedMemory[]): Checks {
  const out: Checks = { found: [], key: [], date: [], extra: 0, forbidden: 0, notes: [] };
  const textOf = (m: ExtractedMemory) => `${m.summary} ${m.content}`;
  for (const e of c.expect) {
    const m = memories.find((x) => new RegExp(`^(${e.type})$`).test(x.type) && e.has.every((h) => new RegExp(h, "i").test(textOf(x))));
    out.found.push(m ? 1 : 0);
    if (!m) {
      out.notes.push(`missing ${e.type} ${e.has.join(" & ")}; got ${memories.map((x) => `${x.type}:${x.summary}`).join(" | ") || "nothing"}`);
      continue;
    }
    if (e.key) {
      const ok = new RegExp(e.key).test(m.topic_key ?? "");
      out.key.push(ok ? 1 : 0);
      if (!ok) out.notes.push(`key ${m.topic_key} for ${e.has.join(" & ")}, expected ${e.key}`);
    }
    if (e.event_at !== undefined) {
      const ok = m.event_at === e.event_at;
      out.date.push(ok ? 1 : 0);
      if (!ok) out.notes.push(`event_at ${m.event_at}, expected ${e.event_at}`);
    }
  }
  out.extra = Math.max(0, memories.length - c.max);
  if (out.extra) out.notes.push(`${out.extra} too many: ${memories.map((x) => `${x.type}:${x.summary}`).join(" | ")}`);
  for (const f of c.forbid ?? []) {
    const bad = memories.find((m) => new RegExp(f).test(textOf(m)));
    if (bad) {
      out.forbidden++;
      out.notes.push(`forbidden /${f}/: ${bad.type}:${bad.content}`);
    }
  }
  return out;
}

/** Thinking tokens are billed as output but only show up in the total, so output = total - prompt. */
function cost(call: Call): number {
  const usage = call.output?.usage;
  const price = PRICES[call.model];
  if (!usage || !price) return 0;
  return (usage.prompt_tokens * price[0] + (usage.total_tokens - usage.prompt_tokens) * price[1]) / 1e6;
}
