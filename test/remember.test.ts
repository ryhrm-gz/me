import { afterEach, describe, expect, it, vi } from "vitest";
import { tokyoToday } from "../worker/memory/dates";
import type { ExtractedMemory } from "../worker/memory/extract";
import { remember } from "../worker/memory/remember";
import { ADMIN_SOURCE, forgetMemory, getMemory, storeExtracted } from "../worker/memory/store";
import { createTestD1 } from "./helpers/d1";

function createHarness(opts: {
  extractMemories?: ExtractedMemory[] | ((payload: Record<string, unknown>) => ExtractedMemory[]);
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
    const memories = typeof opts.extractMemories === "function" ? opts.extractMemories(payload) : (opts.extractMemories ?? []);
    return { response: { memories } };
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

  it("allows re-remembering the exact same text after its active memory is deleted, then deduplicates again", async () => {
    const h = createHarness({
      extractMemories: [
        { type: "fact", topic_key: "tools.editor", summary: "Zed", content: "Zed を使っている", search_queries: ["エディタ"], event_at: null },
      ],
    });

    const first = await remember(h.env, h.ctx, "Zed を使っている", "claude");
    expect(first.saved).toHaveLength(1);
    const m1 = first.saved[0]!;
    expect(m1.status).toBe("active");
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(1);

    expect(await forgetMemory(h.env, m1.id)).toBe(true);

    const second = await remember(h.env, h.ctx, "  Zed を使っている\n", "claude");
    expect(second.already_remembered).toBeUndefined();
    expect(second.saved).toHaveLength(1);
    const m2 = second.saved[0]!;
    expect(m2.id).not.toBe(m1.id);
    expect(m2.status).toBe("active");
    expect(h.llmCalls.filter((c) => c.stage === "extract")).toHaveLength(2);
    expect(h.llmCalls.filter((c) => c.stage === "verify")).toHaveLength(2);

    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(2);
    expect((h.upsert.mock.calls[1]?.[0] as Array<{ id: string }>).map((v) => v.id)).toEqual([m2.id]);
    expect((await getMemory(h.env, m2.id))?.embeddingModel).toBeTruthy();

    // Still deduplicated while m2 is active
    const callsBeforeThird = h.aiRun.mock.calls.length;
    const third = await remember(h.env, h.ctx, "Zed を使っている", "claude");
    expect(third).toEqual({ saved: [], changes: [], already_remembered: true });
    expect(h.aiRun.mock.calls.length).toBe(callsBeforeThird);
  });

  it("deduplicates while a pending instruction exists, then allows re-remembering after deletion", async () => {
    const h = createHarness({
      extractMemories: [
        { type: "instruction", topic_key: "pref.lang", summary: "日本語", content: "日本語で話す", search_queries: [], event_at: null },
      ],
    });

    const first = await remember(h.env, h.ctx, "日本語で話して", "claude");
    expect(first.saved).toHaveLength(1);
    const p1 = first.saved[0]!;
    expect(p1.status).toBe("pending");
    const callsAfterFirst = h.aiRun.mock.calls.length;

    const dupWhilePending = await remember(h.env, h.ctx, "日本語で話して", "claude");
    expect(dupWhilePending).toEqual({ saved: [], changes: [], already_remembered: true });
    expect(h.aiRun.mock.calls.length).toBe(callsAfterFirst);

    expect(await forgetMemory(h.env, p1.id)).toBe(true);

    const afterDelete = await remember(h.env, h.ctx, "日本語で話して", "claude");
    expect(afterDelete.already_remembered).toBeUndefined();
    expect(afterDelete.saved).toHaveLength(1);
    const p2 = afterDelete.saved[0]!;
    expect(p2.id).not.toBe(p1.id);
    expect(p2.status).toBe("pending");
  });

  it("allows re-remembering original text once its memory has been superseded", async () => {
    const h = createHarness({
      extractMemories: (payload) => {
        const text = String(payload.text);
        const editor = text.includes("VS Code") ? "VS Code" : "Zed";
        return [
          {
            type: "fact",
            topic_key: "tools.editor",
            summary: editor,
            content: `${editor} を使っている`,
            search_queries: ["エディタ"],
            event_at: null,
          },
        ];
      },
    });

    const first = await remember(h.env, h.ctx, "VS Code を使っている", "claude");
    const m1 = first.saved[0]!;
    await h.drain();

    const second = await remember(h.env, h.ctx, "Zed を使っている", "claude");
    const m2 = second.saved[0]!;
    expect(second.changes).toEqual(["tools.editor: VS Code → Zed"]);
    await h.drain();
    expect((await getMemory(h.env, m1.id))?.status).toBe("superseded");

    const third = await remember(h.env, h.ctx, "VS Code を使っている", "claude");
    expect(third.already_remembered).toBeUndefined();
    expect(third.saved).toHaveLength(1);
    const m3 = third.saved[0]!;
    expect(m3.id).not.toBe(m1.id);
    expect(m3.status).toBe("active");
    expect(third.changes).toEqual(["tools.editor: Zed → VS Code"]);

    await h.drain();
    expect((await getMemory(h.env, m2.id))?.status).toBe("superseded");
    expect((h.upsert.mock.calls.at(-1)?.[0] as Array<{ id: string }>).map((v) => v.id)).toEqual([m3.id]);
    expect(h.deleteByIds.mock.calls.at(-1)?.[0]).toEqual([m2.id]);
  });

  it("keeps already_remembered until all memories citing the message are deleted", async () => {
    const h = createHarness({
      extractMemories: [
        { type: "fact", topic_key: "life.city", summary: "東京", content: "東京に住んでいる", search_queries: ["居住地"], event_at: null },
        { type: "event", topic_key: null, summary: "登壇", content: "カンファレンスに登壇した", search_queries: ["登壇"], event_at: "2026-12-01" },
      ],
    });

    const first = await remember(h.env, h.ctx, "東京に住んでいて、12月1日に登壇した", "claude");
    expect(first.saved).toHaveLength(2);
    await h.drain();
    const callsAfterFirst = h.aiRun.mock.calls.length;

    // Delete only one of the two memories -> still already_remembered
    expect(await forgetMemory(h.env, first.saved[0]!.id)).toBe(true);
    const afterPartialDelete = await remember(h.env, h.ctx, "東京に住んでいて、12月1日に登壇した", "claude");
    expect(afterPartialDelete).toEqual({ saved: [], changes: [], already_remembered: true });
    expect(h.aiRun.mock.calls.length).toBe(callsAfterFirst);

    // Delete the second memory too -> can remember again
    expect(await forgetMemory(h.env, first.saved[1]!.id)).toBe(true);
    const afterFullDelete = await remember(h.env, h.ctx, "東京に住んでいて、12月1日に登壇した", "claude");
    expect(afterFullDelete.already_remembered).toBeUndefined();
    expect(afterFullDelete.saved).toHaveLength(2);
    const oldIds = new Set(first.saved.map((m) => m.id));
    for (const m of afterFullDelete.saved) expect(oldIds.has(m.id)).toBe(false);
  });
});
