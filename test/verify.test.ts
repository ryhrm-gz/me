import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractedMemory } from "../worker/memory/extract";
import { LlmError } from "../worker/memory/llm";
import { VERIFY_SYSTEM } from "../worker/memory/prompts";
import { verifyMemories } from "../worker/memory/verify";

const cand = (over: Partial<ExtractedMemory> = {}): ExtractedMemory => ({
  type: "fact",
  topic_key: "tools.editor",
  summary: "Zed",
  content: "ユーザーは Zed を使っている。",
  search_queries: ["エディタは？"],
  event_at: null,
  ...over,
});

function makeEnv(runImpl: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>) {
  return { AI: { run: runImpl }, AI_GATEWAY_ID: "gw-test" } as unknown as Env;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("verifyMemories", () => {
  it("returns [] immediately without calling AI when candidates are empty", async () => {
    const run = vi.fn();
    expect(await verifyMemories(makeEnv(run), "anything", "2026-12-06", [])).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it("sends VERIFY_SYSTEM and indexed candidates to the extract model", async () => {
    const c0 = cand({ summary: "A" });
    const c1 = cand({ type: "event", topic_key: null, summary: "B", event_at: "2026-12-05" });
    const run = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
      response: {
        results: [
          { index: 0, verdict: "pass", reason: "ok", fixed: null },
          { index: 1, verdict: "pass", reason: "ok", fixed: null },
        ],
      },
    }));

    const out = await verifyMemories(makeEnv(run), "source text", "2026-12-06", [c0, c1]);
    expect(out).toEqual([c0, c1]);
    expect(run).toHaveBeenCalledTimes(1);

    const [model, params] = run.mock.calls[0] as unknown as [string, { messages: { role: string; content: string }[] }];
    expect(model).toBe("google/gemini-4-hydrogen");
    expect(params.messages[0]).toEqual({ role: "system", content: VERIFY_SYSTEM });
    expect(JSON.parse(params.messages[1]!.content)).toEqual({
      today: "2026-12-06",
      source_text: "source text",
      candidates: [
        { index: 0, ...c0 },
        { index: 1, ...c1 },
      ],
    });
  });

  it("keeps original candidate on pass even if fixed is populated", async () => {
    const orig = cand({ summary: "Original" });
    const ignoredFix = cand({ summary: "Modified" });
    const run = vi.fn(async () => ({
      response: {
        results: [{ index: 0, verdict: "pass", reason: "ok", fixed: ignoredFix }],
      },
    }));

    expect(await verifyMemories(makeEnv(run), "text", "2026-12-06", [orig])).toEqual([orig]);
  });

  it("replaces candidate on fix with non-null fixed and drops when fixed is null", async () => {
    const c0 = cand({ summary: "Typo" });
    const fixed0 = cand({ summary: "Fixed" });
    const c1 = cand({ summary: "Unfixable" });
    const run = vi.fn(async () => ({
      response: {
        results: [
          { index: 0, verdict: "fix", reason: "corrected", fixed: fixed0 },
          { index: 1, verdict: "fix", reason: "missing fixed", fixed: null },
        ],
      },
    }));

    expect(await verifyMemories(makeEnv(run), "text", "2026-12-06", [c0, c1])).toEqual([fixed0]);
  });

  it("drops candidates marked drop or missing a verdict (fail-closed)", async () => {
    const c0 = cand({ summary: "Dropped" });
    const c1 = cand({ summary: "No verdict" });
    const c2 = cand({ summary: "Kept" });
    const run = vi.fn(async () => ({
      response: {
        results: [
          { index: 0, verdict: "drop", reason: "hallucination", fixed: null },
          { index: 2, verdict: "pass", reason: "ok", fixed: null },
        ],
      },
    }));

    expect(await verifyMemories(makeEnv(run), "text", "2026-12-06", [c0, c1, c2])).toEqual([c2]);
  });

  it("handles mixed verdicts out of order, ignores out-of-range indices, and preserves candidate order", async () => {
    const c0 = cand({ summary: "0-pass" });
    const c1 = cand({ summary: "1-drop" });
    const c2 = cand({ summary: "2-fix" });
    const fixed2 = cand({ summary: "2-fixed" });
    const c3 = cand({ summary: "3-fix-null" });
    const c4 = cand({ summary: "4-missing" });
    const c5 = cand({ summary: "5-pass" });

    const run = vi.fn(async () => ({
      response: {
        results: [
          { index: 99, verdict: "pass", reason: "bogus", fixed: null },
          { index: -1, verdict: "fix", reason: "bogus", fixed: cand({ summary: "never" }) },
          { index: 5, verdict: "pass", reason: "ok", fixed: null },
          { index: 3, verdict: "fix", reason: "no fix", fixed: null },
          { index: 2, verdict: "fix", reason: "trimmed", fixed: fixed2 },
          { index: 1, verdict: "drop", reason: "bad", fixed: null },
          { index: 0, verdict: "pass", reason: "ok", fixed: null },
        ],
      },
    }));

    const out = await verifyMemories(makeEnv(run), "text", "2026-12-06", [c0, c1, c2, c3, c4, c5]);
    expect(out).toEqual([c0, fixed2, c5]);
  });

  it("rejects invalid verdict enum values via schema validation", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = vi.fn(async () => ({
      response: {
        results: [{ index: 0, verdict: "keep", reason: "bad enum", fixed: null }],
      },
    }));

    await expect(verifyMemories(makeEnv(run), "text", "2026-12-06", [cand()])).rejects.toThrow(LlmError);
    expect(run).toHaveBeenCalledTimes(2); // primary + fallback
  });
});
