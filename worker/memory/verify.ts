import * as v from "valibot";
import { ExtractedMemorySchema, type ExtractedMemory } from "./extract";
import { llmJson } from "./llm";
import { VERIFY_SYSTEM } from "./prompts";

const VerifyOutputSchema = v.object({
  results: v.array(
    v.object({
      index: v.number(),
      verdict: v.picklist(["pass", "fix", "drop"]),
      reason: v.string(),
      fixed: v.nullable(ExtractedMemorySchema),
    }),
  ),
});

/**
 * Checks each candidate against the source text (8 points, see prompts.ts) and returns the survivors,
 * with fixes applied. A candidate the model did not return a verdict for is dropped.
 */
export async function verifyMemories(env: Env, text: string, today: string, candidates: ExtractedMemory[]): Promise<ExtractedMemory[]> {
  if (candidates.length === 0) return [];
  const out = await llmJson(
    env,
    "extract",
    VERIFY_SYSTEM,
    { today, source_text: text, candidates: candidates.map((c, index) => ({ index, ...c })) },
    VerifyOutputSchema,
  );

  const verdicts = new Map(out.results.map((r) => [r.index, r]));
  const kept: ExtractedMemory[] = [];
  candidates.forEach((candidate, i) => {
    const r = verdicts.get(i);
    if (!r || r.verdict === "drop") return;
    if (r.verdict === "fix") {
      if (r.fixed) kept.push(r.fixed);
      return;
    }
    kept.push(candidate);
  });
  return kept;
}
