import { afterEach, describe, expect, it, vi } from "vitest";
import { tokyoToday } from "../worker/memory/dates";
import type { ExtractedMemory } from "../worker/memory/extract";
import { remember } from "../worker/memory/remember";
import { ADMIN_SOURCE, getMemory, storeExtracted } from "../worker/memory/store";
import { createTestD1 } from "./helpers/d1";

function createHarness(opts: {
  extractMemories?: ExtractedMemory[];
  verifyResults?: Array<{ index: number; verdict: "pass" | "fix" | "drop"; reason: string; fixed: ExtractedMemory | null }>;
  upsert?: (vectors: unknown[]) => Promise<unknown>;
  deleteByIds?: (ids: string[]) => Promise<unknown>;
} = {}) {
  const db = createTestD1();
  const pending: Promise<unknown>[] = [];
  const waitUntil = vi.fn((p: Promise<unknown>) => {
    pending.push(p);
  });
  const ctx = { waitUntil } as unknown as Pick<ExecutionContext, "waitUntil">;

  const llmCalls: Array<{ stage: "extract" | "verify"; payload: Record<string, unknown> }> = [];
  const aiRun = vi.fn(async (_model: string, input: unknown) => {
    if (typeof input === "object" && input !== null && "text" in input) {
      const texts = (input as { text: string[] }).text;
      return { data: texts.map((_, i) => [i + 1, 0.25]) };
    }
    const { messages } = input as { messages: { role: string; content: string }[] };
    const payload = JSON.parse(messages[1]!.content) as Record<string, unknown>;
    if ("candidates" in payload) {
      llmCalls.push({ stage: "verify", payload });
      const candidates = payload.candidates as unknown[];
      return {
        response: {
          results:
            opts.verifyResults ??
            candidates.map((_, index) => ({ index, verdict: "pass" as const, reason: "ok", fixed: null })),
        },
      };
    }
    llmCalls.push({ stage: "extract", payload });
    return { response: { memories: opts.extractMemories ?? [] } };
  });

  const upsert = vi.fn(opts.upsert ?? (async () => ({})));
  const deleteByIds = vi.fn(opts.deleteByIds ?? (async () => ({})));
  const env = {
    DB: db,
    AI: { run: aiRun },
    AI_GATEWAY_ID: "gw-test",
    VECTORIZE: { upsert, deleteByIds },
  } as unknown as Env;

  return {
    env,
    ctx,
    waitUntil,
    aiRun,
    llmCalls,
    upsert,
    deleteByIds,
    drain: () => Promise.all(pending.splice(0)),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("remember", () => {
  it("saves trimmed message, passes existing topic keys, compacts before & after verify, and indexes active/superseded rows", async () => {
    const oldFact: ExtractedMemory = {
      type: "fact",
      topic_key: "tools.editor",
      summary: "VS Code",
      content: "VS Code を使っていた",
      search_queries: ["エディタ"],
      event_at: null,
    };
    const h = createHarness({
      extractMemories: [
        // Dropped by pre-verify compact because summary is blank
        { type: "fact", topic_key: "bad.empty", summary: "  \n ", content: "", search_queries: [], event_at: null },
        // Candidate index 0 passed to verify
        {
          type: "fact",
          topic_key: "tools.editor",
          summary: "Zed",
          content: "Zed を使っている",
          search_queries: ["エディタ"],
          event_at: null,
        },
        // Candidate index 1 passed to verify (event with bogus key & valid date)
        {
          type: "event",
          topic_key: "ignored.key",
          summary: "登壇",
          content: "カンファレンスに登壇した",
          search_queries: [],
          event_at: "2026-12-01",
        },
        // Candidate index 2 passed to verify (instruction for MCP -> pending)
        {
          type: "instruction",
          topic_key: "pref.tone",
          summary: "簡潔に答える",
          content: "簡潔に答える",
          search_queries: [],
          event_at: null,
        },
      ],
      verifyResults: [
        {
          index: 0,
          verdict: "fix",
          reason: "cleaned",
          // Verify returns multi-line summary + uppercase topic_key + duplicate queries + stray event_at on fact:
          // post-verify compact must normalize all of them
          fixed: {
            type: "fact",
            topic_key: "TOOLS.Editor",
            summary: "エディタは\nZed",
            content: "普段は Zed を使っている",
            search_queries: ["エディタ", "エディタ", "  Zed  "],
            event_at: "2026-12-01",
          },
        },
        {
          index: 1,
          verdict: "fix",
          reason: "bad date dropped",
          fixed: {
            type: "event",
            topic_key: "life.should_drop",
            summary: "登壇した",
            content: "カンファレンスに登壇した",
            search_queries: [],
            event_at: "2026-02-31", // invalid calendar date -> compacted to null
          },
        },
        { index: 2, verdict: "pass", reason: "ok", fixed: null },
      ],
    });

    const existing = (await storeExtracted(h.env, [oldFact], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;

    const res = await remember(h.env, h.ctx, "  普段は Zed を使っていて、簡潔に答えてほしい。  ", "claude");

    // Trimmed message saved under remember:<source>
    const msgRow = await h.env.DB.prepare("SELECT session_id, role, content FROM messages").first<{
      session_id: string;
      role: string;
      content: string;
    }>();
    expect(msgRow).toEqual({
      session_id: "remember:claude",
      role: "user",
      content: "普段は Zed を使っていて、簡潔に答えてほしい。",
    });

    // Extract saw today + existing active topic keys, and verify only received the 3 compacted candidates
    expect(h.llmCalls[0]).toEqual({
      stage: "extract",
      payload: {
        today: tokyoToday(),
        existing_topic_keys: ["tools.editor"],
        text: "普段は Zed を使っていて、簡潔に答えてほしい。",
      },
    });
    expect(h.llmCalls[1]?.stage).toBe("verify");
    expect((h.llmCalls[1]?.payload.candidates as unknown[]).length).toBe(3);

    // Saved results: 2 active (fact + event) and 1 pending (instruction)
    expect(res.already_remembered).toBeUndefined();
    expect(res.changes).toEqual(["tools.editor: VS Code → エディタは Zed"]);
    expect(res.saved).toHaveLength(3);

    const savedFact = res.saved.find((m) => m.type === "fact")!;
    expect(savedFact).toMatchObject({
      topic_key: "tools.editor",
      summary: "エディタは Zed",
      content: "普段は Zed を使っている",
      search_queries: ["エディタ", "Zed"],
      event_at: null,
      status: "active",
    });
    const savedEvent = res.saved.find((m) => m.type === "event")!;
    expect(savedEvent).toMatchObject({
      topic_key: null,
      event_at: null,
      status: "active",
    });
    const savedInstr = res.saved.find((m) => m.type === "instruction")!;
    expect(savedInstr.status).toBe("pending");

    // Background indexing indexes ONLY active rows and unindexes superseded rows
    expect(h.waitUntil).toHaveBeenCalledTimes(1);
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(1);
    const upsertedIds = (h.upsert.mock.calls[0]?.[0] as Array<{ id: string }>).map((v) => v.id);
    expect(new Set(upsertedIds)).toEqual(new Set([savedFact.id, savedEvent.id]));
    expect(upsertedIds).not.toContain(savedInstr.id);
    expect(h.deleteByIds).toHaveBeenCalledWith([existing.id]);
    expect((await getMemory(h.env, savedFact.id))?.embeddingModel).toBeTruthy();
    expect((await getMemory(h.env, savedInstr.id))?.embeddingModel).toBeNull();
  });

  it("returns already_remembered: true on duplicate content (ignoring outer whitespace) without calling AI", async () => {
    const h = createHarness({
      extractMemories: [
        { type: "fact", topic_key: "tools.editor", summary: "Zed", content: "Zed", search_queries: [], event_at: null },
      ],
    });

    const first = await remember(h.env, h.ctx, "Zed を使っている", "claude");
    expect(first.saved).toHaveLength(1);
    await h.drain();
    const callsAfterFirst = h.aiRun.mock.calls.length;

    const second = await remember(h.env, h.ctx, "  \nZed を使っている\t ", "claude");
    expect(second).toEqual({ saved: [], changes: [], already_remembered: true });
    expect(h.aiRun.mock.calls.length).toBe(callsAfterFirst);
    expect(h.waitUntil).toHaveBeenCalledTimes(1);
  });

  it("does not schedule waitUntil or mark message processed when extraction yields nothing", async () => {
    const h = createHarness({ extractMemories: [] });

    const first = await remember(h.env, h.ctx, "今日はいい天気だね", "claude");
    expect(first).toEqual({ saved: [], changes: [] });
    expect(h.waitUntil).not.toHaveBeenCalled();

    // Retrying later is NOT treated as already_remembered because no memory cited the message
    const second = await remember(h.env, h.ctx, "今日はいい天気だね", "claude");
    expect(second).toEqual({ saved: [], changes: [] });
    expect(h.llmCalls.filter((c) => c.stage === "extract")).toHaveLength(2);
  });

  it("does not schedule waitUntil when only pending memories are saved", async () => {
    const h = createHarness({
      extractMemories: [
        { type: "instruction", topic_key: "pref.lang", summary: "日本語", content: "日本語", search_queries: [], event_at: null },
      ],
    });

    const res = await remember(h.env, h.ctx, "日本語で話して", "claude");
    expect(res.saved).toHaveLength(1);
    expect(res.saved[0]!.status).toBe("pending");
    expect(h.waitUntil).not.toHaveBeenCalled();
  });

  it("catches background indexing errors and logs only the error name", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = createHarness({
      extractMemories: [
        { type: "fact", topic_key: "tools.editor", summary: "Zed", content: "Zed", search_queries: [], event_at: null },
      ],
      upsert: async () => {
        throw new TypeError("PRIVATE_DATA_MUST_NOT_APPEAR");
      },
    });

    const res = await remember(h.env, h.ctx, "Zed を使っている", "claude");
    expect(res.saved).toHaveLength(1);
    await expect(h.drain()).resolves.toBeDefined();
    expect(errSpy).toHaveBeenCalledWith("indexing after remember failed", "TypeError");
  });
});
