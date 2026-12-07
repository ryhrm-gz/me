import { afterEach, describe, expect, it, vi } from "vitest";
import type { Memory } from "../worker/db/schema";
import { parseTokyoDateTime } from "../worker/memory/dates";
import { DECISION_MODEL } from "../worker/memory/llm";
import { RERANK_CRITERIA } from "../worker/memory/prompts";
import {
  buildRerankRequest,
  MAX_RERANK_CONTENT_CHARS,
  normalizeDecisionScore,
  RERANK_MIN_SCORE,
  RERANK_TIMEOUT_MS,
  rerankMemories,
  type RankedMemory,
} from "../worker/memory/rerank";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeMemory(overrides: Partial<Memory> & { id: string }): Memory {
  return {
    type: "fact",
    topicKey: null,
    summary: `summary ${overrides.id}`,
    content: `content ${overrides.id}`,
    searchQueries: [],
    eventAt: null,
    status: "active",
    supersededBy: null,
    pinned: false,
    source: "admin",
    sourceMessageIds: null,
    embeddingModel: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("normalizeDecisionScore", () => {
  it("normalizes 0..(levels-1) to [0, 1] and handles edge cases safely", () => {
    expect(normalizeDecisionScore(0, 4)).toBe(0);
    expect(normalizeDecisionScore(1.5, 4)).toBe(0.5);
    expect(normalizeDecisionScore(3, 4)).toBe(1);
    expect(normalizeDecisionScore(3.5, 4)).toBe(1);
    expect(normalizeDecisionScore(-0.5, 4)).toBe(0);
    expect(Object.is(normalizeDecisionScore(-0, 4), 0)).toBe(true);
    expect(normalizeDecisionScore(Number.NaN, 4)).toBe(0);
    expect(normalizeDecisionScore(Number.POSITIVE_INFINITY, 4)).toBe(0);
    expect(normalizeDecisionScore(2, 1)).toBe(0);
    expect(normalizeDecisionScore(2, 0)).toBe(0);
  });
});

describe("buildRerankRequest", () => {
  it("omits date_facts and in_date_range when no date ranges exist", () => {
    const m = makeMemory({
      id: "m1",
      type: "fact",
      topicKey: "tools.editor",
      summary: "Zed を使っている",
      content: "ユーザーは普段のエディタとして Zed を使っている。",
    });
    const { input, questions } = buildRerankRequest([m], {
      query: "どのエディタを使ってる？",
      referenceDate: "2026-12-05",
      dateFacts: [],
      dateRanges: [],
    });

    const parsed = JSON.parse(input) as {
      today: string;
      date_facts?: string[];
      question: string;
      memories: Record<string, Record<string, unknown>>;
    };
    expect(parsed.today).toBe("2026-12-05");
    expect("date_facts" in parsed).toBe(false);
    expect(parsed.question).toBe("どのエディタを使ってる？");
    expect(parsed.memories.m0).toEqual({
      type: "fact",
      topic_key: "tools.editor",
      summary: "Zed を使っている",
      content: "ユーザーは普段のエディタとして Zed を使っている。",
    });
    expect("in_date_range" in parsed.memories.m0!).toBe(false);

    expect(Object.keys(questions)).toEqual(["m0"]);
    expect(questions.m0?.type).toBe("score");
    expect(questions.m0?.instructions).toContain("`memories.m0`");
    expect(questions.m0?.criteria).toEqual([...RERANK_CRITERIA]);
  });

  it("includes date_facts, Tokyo event_at, and accurate half-open in_date_range flags", () => {
    const start = parseTokyoDateTime("2026-11-01")!;
    const end = parseTokyoDateTime("2026-12-01")!; // exclusive upper bound for November
    const inRange = makeMemory({
      id: "e1",
      type: "event",
      summary: "ラーメン屋に行った",
      eventAt: parseTokyoDateTime("2026-11-30T23:30")!,
    });
    const atBoundary = makeMemory({
      id: "e2",
      type: "event",
      summary: "12月1日のイベント",
      eventAt: end,
    });
    const unDatedFact = makeMemory({
      id: "f1",
      type: "fact",
      topicKey: "pref.food",
      summary: "味噌ラーメンが好き",
      eventAt: null,
    });

    const { input, questions } = buildRerankRequest([inRange, atBoundary, unDatedFact], {
      query: "先月行ったラーメン屋",
      referenceDate: "2026-12-05",
      dateFacts: ["先月 = 2026-11-01〜2026-11-30"],
      dateRanges: [[start, end]],
    });

    const parsed = JSON.parse(input) as {
      date_facts: string[];
      memories: Record<string, Record<string, unknown>>;
    };
    expect(parsed.date_facts).toEqual(["先月 = 2026-11-01〜2026-11-30"]);
    expect(parsed.memories.m0).toMatchObject({
      type: "event",
      event_at: "2026-11-30 23:30",
      in_date_range: true,
    });
    expect(parsed.memories.m1).toMatchObject({
      type: "event",
      event_at: "2026-12-01",
      in_date_range: false,
    });
    expect("event_at" in parsed.memories.m2!).toBe(false);
    expect("in_date_range" in parsed.memories.m2!).toBe(false);
    expect(Object.keys(questions)).toEqual(["m0", "m1", "m2"]);
  });

  it("truncates long content without splitting UTF-16 surrogate pairs", () => {
    // 1999 ASCII chars + one 2-code-unit emoji puts the surrogate boundary across MAX_RERANK_CONTENT_CHARS
    const longWithEmojiAtBoundary = `${"a".repeat(MAX_RERANK_CONTENT_CHARS - 1)}😀tail`;
    const m = makeMemory({ id: "m-long", content: longWithEmojiAtBoundary });

    const { input } = buildRerankRequest([m], {
      query: "test",
      referenceDate: "2026-12-05",
      dateFacts: [],
      dateRanges: [],
    });
    const parsed = JSON.parse(input) as { memories: { m0: { content: string } } };
    const content = parsed.memories.m0.content;
    expect(content).toBe(`${"a".repeat(MAX_RERANK_CONTENT_CHARS - 1)}😀…`);
    expect(content.isWellFormed()).toBe(true);
  });

  it("keeps content unchanged when UTF-16 length exceeds MAX_RERANK_CONTENT_CHARS but code points fit", () => {
    const emojiContent = "😀".repeat(1500);
    expect(emojiContent.length).toBe(3000);
    const m = makeMemory({ id: "m-emoji", content: emojiContent });

    const { input } = buildRerankRequest([m], {
      query: "test",
      referenceDate: "2026-12-05",
      dateFacts: [],
      dateRanges: [],
    });
    const parsed = JSON.parse(input) as { memories: { m0: { content: string } } };
    expect(parsed.memories.m0.content).toBe(emojiContent);
  });
});

describe("rerankMemories", () => {
  const ctx = {
    query: "どのエディタを使ってる？",
    referenceDate: "2026-12-05",
    dateFacts: [],
    dateRanges: [],
  };

  function makeEnvWithScores(scores: Record<string, number>) {
    const run = vi.fn(async (_model: string, input: { questions: Record<string, unknown> }) => {
      const answers: Record<string, unknown> = {};
      for (const key of Object.keys(input.questions)) {
        answers[key] = {
          type: "score",
          score: scores[key] ?? 0,
          probabilities: {},
          legend: {},
          confidence: 0.9,
        };
      }
      return { answers };
    });
    return { env: { AI: { run }, AI_GATEWAY_ID: "gw" } as unknown as Env, run };
  }

  it("returns empty array without calling AI when candidates is empty", async () => {
    const { env, run } = makeEnvWithScores({});
    expect(await rerankMemories(env, [], ctx)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it("reorders candidates by normalized Decision score and filters out noise below threshold", async () => {
    const candidates: RankedMemory[] = [
      { memory: makeMemory({ id: "noise", updatedAt: 500 }), score: 0.9 },
      { memory: makeMemory({ id: "boundary", updatedAt: 200 }), score: 0.5 },
      { memory: makeMemory({ id: "best", updatedAt: 100 }), score: 0.2 },
    ];
    // Raw 0.44 -> 0.1467 (< 0.15, dropped); raw 0.45 -> 0.15 (kept); raw 2.7 -> 0.9
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const { env, run } = makeEnvWithScores({ m0: 0.44, m1: 0.45, m2: 2.7 });

    const out = await rerankMemories(env, candidates, ctx);
    expect(timeoutSpy).toHaveBeenCalledWith(RERANK_TIMEOUT_MS);
    expect(run).toHaveBeenCalledWith(DECISION_MODEL, expect.any(Object), expect.any(Object));
    expect(out.map((r) => r.memory.id)).toEqual(["best", "boundary"]);
    expect(out[0]?.score).toBeCloseTo(0.9);
    expect(out[1]?.score).toBeCloseTo(RERANK_MIN_SCORE);
  });

  it("returns empty array when all candidates score below RERANK_MIN_SCORE", async () => {
    const candidates: RankedMemory[] = [
      { memory: makeMemory({ id: "a" }), score: 0.8 },
      { memory: makeMemory({ id: "b" }), score: 0.4 },
    ];
    const { env } = makeEnvWithScores({ m0: 0.1, m1: 0.44 });

    expect(await rerankMemories(env, candidates, ctx)).toEqual([]);
  });

  it("breaks equal Decision scores by RRF score descending, then updatedAt descending", async () => {
    const candidates: RankedMemory[] = [
      { memory: makeMemory({ id: "low-rrf-new", updatedAt: 999 }), score: 0.2 },
      { memory: makeMemory({ id: "high-rrf-old", updatedAt: 100 }), score: 0.8 },
      { memory: makeMemory({ id: "tie-rrf-old", updatedAt: 100 }), score: 0.5 },
      { memory: makeMemory({ id: "tie-rrf-new", updatedAt: 500 }), score: 0.5 },
    ];
    const { env } = makeEnvWithScores({ m0: 2.4, m1: 2.4, m2: 2.4, m3: 2.4 });

    const out = await rerankMemories(env, candidates, ctx);
    expect(out.map((r) => r.memory.id)).toEqual([
      "high-rrf-old",
      "tie-rrf-new",
      "tie-rrf-old",
      "low-rrf-new",
    ]);
  });

  it("propagates llmDecide errors so recall can fall back to RRF order", async () => {
    const run = vi.fn(async () => {
      throw new Error("decision unavailable");
    });
    const env = { AI: { run }, AI_GATEWAY_ID: "gw" } as unknown as Env;
    await expect(
      rerankMemories(env, [{ memory: makeMemory({ id: "a" }), score: 0.5 }], ctx),
    ).rejects.toThrow("decision unavailable");
  });
});
