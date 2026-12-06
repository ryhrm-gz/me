import * as v from "valibot";
import { MEMORY_TYPES } from "../db/schema";
import { parseTokyoDateTime } from "./dates";
import { llmJson } from "./llm";
import { EXTRACT_SYSTEM } from "./prompts";

export const ExtractedMemorySchema = v.object({
  type: v.picklist(MEMORY_TYPES),
  topic_key: v.nullable(v.string()),
  summary: v.string(),
  content: v.string(),
  search_queries: v.array(v.string()),
  event_at: v.nullable(v.string()),
});

export type ExtractedMemory = v.InferOutput<typeof ExtractedMemorySchema>;

const ExtractOutputSchema = v.object({ memories: v.array(ExtractedMemorySchema) });

export async function extractMemories(
  env: Env,
  text: string,
  today: string,
  existingTopicKeys: string[],
): Promise<ExtractedMemory[]> {
  const out = await llmJson(env, "extract", EXTRACT_SYSTEM, { today, existing_topic_keys: existingTopicKeys, text }, ExtractOutputSchema);
  return out.memories;
}

export const TOPIC_KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,3}$/;

/** Collapses line breaks and ASCII whitespace runs into single spaces so summaries stay one line. */
export function normalizeSummary(s: string): string {
  return s.replace(/[\r\n\t\v\f \u0085\u2028\u2029]+/g, " ").trim();
}

/** Enforces the invariants the prompt asks for, so that a sloppy model cannot break the store. */
export function normalizeExtracted(m: ExtractedMemory): ExtractedMemory | null {
  const summary = normalizeSummary(m.summary);
  const content = m.content.trim() || summary;
  if (!summary) return null;

  const keyed = m.type === "fact" || m.type === "instruction";
  let topicKey = keyed ? (m.topic_key?.trim().toLowerCase() ?? null) : null;
  // An invalid key is dropped: the memory is kept, but without versioning
  if (topicKey && !TOPIC_KEY_RE.test(topicKey)) topicKey = null;

  const queries = [...new Set(m.search_queries.map((q) => q.trim()).filter(Boolean))].slice(0, 5);
  const rawEventAt = m.type === "event" ? (m.event_at?.trim() || null) : null;
  const eventAt = rawEventAt && parseTokyoDateTime(rawEventAt) !== null ? rawEventAt : null;

  return {
    type: m.type,
    topic_key: topicKey,
    summary,
    content,
    search_queries: queries,
    event_at: eventAt,
  };
}
