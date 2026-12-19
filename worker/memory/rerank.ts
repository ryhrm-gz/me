import type { Memory } from "../db/schema";
import { formatTokyo } from "./dates";
import { llmDecide, type DecisionScoreQuestion } from "./llm";
import { RERANK_CRITERIA, rerankInstructions } from "./prompts";

export const RERANK_CANDIDATE_LIMIT = 30;
// Chosen with eval/ (docs/design.md §13.1): answers score 0.65 or more, while 0.25 (raw 0.75 on the 0..3 rubric)
// removes over half of the unrelated results and keeps about 90% of the related ones.
export const RERANK_MIN_SCORE = 0.25;
export const MAX_RERANK_CONTENT_CHARS = 2_000;
export const RERANK_TIMEOUT_MS = 3_000;

export type RankedMemory = { memory: Memory; score: number };
export type RerankContext = {
  query: string;
  referenceDate: string;
  dateFacts: readonly string[];
  dateRanges: readonly [number, number][];
};

/** Maps a 0..(levels-1) expected score from Gemini Decision to [0, 1]. */
export function normalizeDecisionScore(rawScore: number, levels: number): number {
  if (!Number.isFinite(rawScore) || levels <= 1) return 0;
  return Math.min(1, Math.max(0, rawScore / (levels - 1))) || 0;
}

function truncateContent(text: string): string {
  if (text.length <= MAX_RERANK_CONTENT_CHARS) return text;
  // Slice by Unicode code points so surrogate pairs (e.g. emoji) are not split.
  const chars = [...text];
  return chars.length <= MAX_RERANK_CONTENT_CHARS ? text : `${chars.slice(0, MAX_RERANK_CONTENT_CHARS).join("")}…`;
}

function matchesDateRanges(eventAt: number, ranges: readonly [number, number][]): boolean {
  return ranges.some(([start, end]) => eventAt >= start && eventAt < end);
}

/** Builds the shared JSON payload and per-candidate score questions for Gemini Decision 1. */
export function buildRerankRequest(
  candidates: readonly Memory[],
  ctx: RerankContext,
): { input: string; questions: Record<string, DecisionScoreQuestion> } {
  const memories: Record<string, Record<string, unknown>> = {};
  const questions: Record<string, DecisionScoreQuestion> = {};

  candidates.forEach((m, i) => {
    const key = `m${i}`;
    memories[key] = {
      type: m.type,
      ...(m.topicKey ? { topic_key: m.topicKey } : {}),
      summary: m.summary,
      content: truncateContent(m.content),
      ...(m.eventAt != null ? { event_at: formatTokyo(m.eventAt) } : {}),
      ...(ctx.dateRanges.length > 0 && m.eventAt != null
        ? { in_date_range: matchesDateRanges(m.eventAt, ctx.dateRanges) }
        : {}),
    };
    questions[key] = {
      type: "score",
      instructions: rerankInstructions(key),
      criteria: [...RERANK_CRITERIA],
    };
  });

  const input = JSON.stringify({
    today: ctx.referenceDate,
    ...(ctx.dateFacts.length > 0 ? { date_facts: ctx.dateFacts } : {}),
    question: ctx.query,
    memories,
  });

  return { input, questions };
}

/**
 * Scores RRF candidates in one parallel Decision request, filters low-relevance noise,
 * and sorts by Decision score, breaking ties by original RRF score and then recency.
 */
export async function rerankMemories(
  env: Env,
  candidates: readonly RankedMemory[],
  ctx: RerankContext,
): Promise<RankedMemory[]> {
  if (candidates.length === 0) return [];

  const { input, questions } = buildRerankRequest(
    candidates.map((c) => c.memory),
    ctx,
  );
  const { answers } = await llmDecide(env, input, questions, { timeoutMs: RERANK_TIMEOUT_MS });

  return candidates
    .map((c, i) => ({
      memory: c.memory,
      score: normalizeDecisionScore(answers[`m${i}`]!.score, RERANK_CRITERIA.length),
      rrfScore: c.score,
    }))
    .filter((item) => item.score >= RERANK_MIN_SCORE)
    .sort((a, b) => b.score - a.score || b.rrfScore - a.rrfScore || b.memory.updatedAt - a.memory.updatedAt)
    .map(({ memory, score }) => ({ memory, score }));
}
