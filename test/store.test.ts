import { afterEach, describe, expect, it, vi } from "vitest";
import type { Memory } from "../worker/db/schema";
import { parseTokyoDateTime } from "../worker/memory/dates";
import type { ExtractedMemory } from "../worker/memory/extract";
import {
  ADMIN_SOURCE,
  activeTopicKeys,
  approveMemory,
  createMemoryDirect,
  forgetMemory,
  getHistory,
  getMemories,
  getMemory,
  isUniqueViolation,
  listMemories,
  messageId,
  saveMessage,
  storeExtracted,
  toView,
  updateMemory,
} from "../worker/memory/store";
import { createTestD1 } from "./helpers/d1";

const mem = (over: Partial<ExtractedMemory> = {}): ExtractedMemory => ({
  type: "fact",
  topic_key: "tools.editor",
  summary: "Zed",
  content: "ユーザーは Zed を使っている。",
  search_queries: ["エディタは？"],
  event_at: null,
  ...over,
});

const envWithDb = () => ({ DB: createTestD1() }) as Env;

function mockAdvancingClock(start = Date.UTC(2026, 11, 1, 0, 0, 0), stepMs = 1_000) {
  let now = start;
  return vi.spyOn(Date, "now").mockImplementation(() => {
    now += stepMs;
    return now;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("toView", () => {
  it("maps database columns and formats timestamps in Asia/Tokyo", () => {
    const midnightJst = parseTokyoDateTime("2026-12-05")!;
    const eveningJst = parseTokyoDateTime("2026-12-05 18:45")!;
    const createdAt = parseTokyoDateTime("2026-12-01 09:05")!;
    const updatedAt = parseTokyoDateTime("2026-12-02")!;

    const base: Memory = {
      id: "01TEST",
      type: "event",
      topicKey: null,
      summary: "登壇した",
      content: "カンファレンスで登壇した",
      searchQueries: ["登壇いつ？"],
      eventAt: midnightJst,
      status: "active",
      supersededBy: "01NEXT",
      pinned: true,
      source: "claude",
      sourceMessageIds: ["msg1"],
      embeddingModel: "@cf/baai/bge-m3",
      createdAt,
      updatedAt,
    };

    expect(toView(base)).toEqual({
      id: "01TEST",
      type: "event",
      topic_key: null,
      summary: "登壇した",
      content: "カンファレンスで登壇した",
      event_at: "2026-12-05",
      status: "active",
      pinned: true,
      source: "claude",
      superseded_by: "01NEXT",
      search_queries: ["登壇いつ？"],
      created_at: "2026-12-01 09:05",
      updated_at: "2026-12-02",
    });

    expect(toView({ ...base, eventAt: eveningJst }).event_at).toBe("2026-12-05 18:45");
    expect(toView({ ...base, eventAt: null }).event_at).toBeNull();
  });
});

describe("messageId & saveMessage", () => {
  it("computes a deterministic 32-char hex id that depends on sessionId, role, and content", async () => {
    const id1 = await messageId("remember:c1", "user", "hello");
    const id2 = await messageId("remember:c1", "user", "hello");
    const diffSession = await messageId("remember:c2", "user", "hello");
    const diffRole = await messageId("remember:c1", "assistant", "hello");
    const diffContent = await messageId("remember:c1", "user", "world");

    expect(id1).toMatch(/^[0-9a-f]{32}$/);
    expect(id1).toBe(id2);
    expect(new Set([id1, diffSession, diffRole, diffContent]).size).toBe(4);
  });

  it("tracks whether a saved message has already been cited by a memory", async () => {
    const env = envWithDb();
    const first = await saveMessage(env, "remember:c1", "Zed を使っている");
    expect(first.processed).toBe(false);

    // Repeating before any memory cites the message still reports processed: false without inserting duplicates
    const retryBeforeSave = await saveMessage(env, "remember:c1", "Zed を使っている");
    expect(retryBeforeSave).toEqual({ id: first.id, processed: false });
    const countRow = await env.DB.prepare("SELECT COUNT(*) as cnt FROM messages").first<{ cnt: number }>();
    expect(countRow?.cnt).toBe(1);

    // Once a memory cites the message ID, saveMessage reports processed: true
    await storeExtracted(env, [mem()], { source: "c1", sourceMessageIds: [first.id] });
    const afterSave = await saveMessage(env, "remember:c1", "Zed を使っている");
    expect(afterSave).toEqual({ id: first.id, processed: true });

    // Same content under a different session produces a separate unprocessed message
    const otherSession = await saveMessage(env, "remember:c2", "Zed を使っている");
    expect(otherSession.id).not.toBe(first.id);
    expect(otherSession.processed).toBe(false);
  });

  it("treats pending citing memories as processed, and clears processed when deleted", async () => {
    const env = envWithDb();

    // Active citing memory -> processed: true, then deleted -> processed: false, then re-saved -> processed: true
    const msgActive = await saveMessage(env, "remember:c1", "Zed を使っている");
    const activeMem = (await storeExtracted(env, [mem()], { source: "c1", sourceMessageIds: [msgActive.id] })).saved[0]!;
    expect(await saveMessage(env, "remember:c1", "Zed を使っている")).toEqual({ id: msgActive.id, processed: true });

    expect(await forgetMemory(env, activeMem.id)).toBe(true);
    expect(await saveMessage(env, "remember:c1", "Zed を使っている")).toEqual({ id: msgActive.id, processed: false });

    await storeExtracted(env, [mem()], { source: "c1", sourceMessageIds: [msgActive.id] });
    expect(await saveMessage(env, "remember:c1", "Zed を使っている")).toEqual({ id: msgActive.id, processed: true });

    // Pending citing memory -> processed: true, then rejected/deleted -> processed: false
    const msgPending = await saveMessage(env, "remember:c1", "箇条書きで答えて");
    const pendingInstr = (
      await storeExtracted(
        env,
        [mem({ type: "instruction", topic_key: "pref.format", summary: "箇条書き", content: "箇条書き" })],
        { source: "c1", sourceMessageIds: [msgPending.id] },
      )
    ).saved[0]!;
    expect(pendingInstr.status).toBe("pending");
    expect(await saveMessage(env, "remember:c1", "箇条書きで答えて")).toEqual({ id: msgPending.id, processed: true });

    expect(await forgetMemory(env, pendingInstr.id)).toBe(true);
    expect(await saveMessage(env, "remember:c1", "箇条書きで答えて")).toEqual({ id: msgPending.id, processed: false });
  });

  it("marks a message unprocessed once its citing memory is superseded", async () => {
    const env = envWithDb();
    const msg1 = await saveMessage(env, "remember:c1", "VS Code を使っている");
    const m1 = (
      await storeExtracted(env, [mem({ topic_key: "tools.editor", summary: "VS Code", content: "VS Code" })], {
        source: "c1",
        sourceMessageIds: [msg1.id],
      })
    ).saved[0]!;
    expect(await saveMessage(env, "remember:c1", "VS Code を使っている")).toEqual({ id: msg1.id, processed: true });

    const msg2 = await saveMessage(env, "remember:c1", "Zed を使っている");
    const update = await storeExtracted(env, [mem({ topic_key: "tools.editor", summary: "Zed", content: "Zed" })], {
      source: "c1",
      sourceMessageIds: [msg2.id],
    });
    expect(update.supersededIds).toEqual([m1.id]);

    expect(await saveMessage(env, "remember:c1", "VS Code を使っている")).toEqual({ id: msg1.id, processed: false });
    expect(await saveMessage(env, "remember:c1", "Zed を使っている")).toEqual({ id: msg2.id, processed: true });
  });

  it("keeps processed: true while at least one citing memory remains active or pending", async () => {
    const env = envWithDb();
    const msg = await saveMessage(env, "remember:c1", "Zed を使い始め、簡潔に答えてほしい");
    const stored = await storeExtracted(
      env,
      [
        mem({ topic_key: "tools.editor", summary: "Zed", content: "Zed を使い始めた" }),
        mem({ type: "instruction", topic_key: "pref.tone", summary: "簡潔に", content: "簡潔に" }),
      ],
      { source: "c1", sourceMessageIds: [msg.id] },
    );
    const activeFact = stored.saved.find((m) => m.type === "fact")!;
    const pendingInstr = stored.saved.find((m) => m.type === "instruction")!;
    expect(activeFact.status).toBe("active");
    expect(pendingInstr.status).toBe("pending");

    // Intentional message-level deduplication: superseding activeFact still leaves pendingInstr citing msg,
    // so processed stays true to avoid duplicating live/unkeyed memories
    const newerMsg = await saveMessage(env, "remember:c1", "Neovim を使うことにした");
    await storeExtracted(env, [mem({ topic_key: "tools.editor", summary: "Neovim", content: "Neovim" })], {
      source: "c1",
      sourceMessageIds: [newerMsg.id],
    });
    expect((await getMemory(env, activeFact.id))?.status).toBe("superseded");
    expect(await saveMessage(env, "remember:c1", "Zed を使い始め、簡潔に答えてほしい")).toEqual({ id: msg.id, processed: true });

    // Deleting pendingInstr leaves no active/pending citing memory -> processed: false
    expect(await forgetMemory(env, pendingInstr.id)).toBe(true);
    expect(await saveMessage(env, "remember:c1", "Zed を使い始め、簡潔に答えてほしい")).toEqual({ id: msg.id, processed: false });

    // Also check two memories where deleting one leaves the other active -> true until both deleted
    const msg2 = await saveMessage(env, "remember:c1", "東京で登壇した");
    const pair = await storeExtracted(
      env,
      [
        mem({ type: "fact", topic_key: "life.city", summary: "東京", content: "東京在住" }),
        mem({ type: "event", topic_key: null, summary: "登壇", content: "登壇した" }),
      ],
      { source: "c1", sourceMessageIds: [msg2.id] },
    );
    expect(await forgetMemory(env, pair.saved[0]!.id)).toBe(true);
    expect(await saveMessage(env, "remember:c1", "東京で登壇した")).toEqual({ id: msg2.id, processed: true });

    expect(await forgetMemory(env, pair.saved[1]!.id)).toBe(true);
    expect(await saveMessage(env, "remember:c1", "東京で登壇した")).toEqual({ id: msg2.id, processed: false });
  });

  it("keeps approved instruction message processed and marks superseded instruction message unprocessed", async () => {
    const env = envWithDb();
    const msg1 = await saveMessage(env, "remember:c1", "敬語で答えて");
    const first = (
      await storeExtracted(
        env,
        [mem({ type: "instruction", topic_key: "pref.tone", summary: "敬語", content: "敬語で答える" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [msg1.id] },
      )
    ).saved[0]!;
    expect(first.status).toBe("active");

    const msg2 = await saveMessage(env, "remember:c1", "カジュアルに答えて");
    const pending = (
      await storeExtracted(
        env,
        [mem({ type: "instruction", topic_key: "pref.tone", summary: "カジュアル", content: "カジュアルに答える" })],
        { source: "c1", sourceMessageIds: [msg2.id] },
      )
    ).saved[0]!;
    expect(pending.status).toBe("pending");

    expect(await saveMessage(env, "remember:c1", "敬語で答えて")).toEqual({ id: msg1.id, processed: true });
    expect(await saveMessage(env, "remember:c1", "カジュアルに答えて")).toEqual({ id: msg2.id, processed: true });

    const approved = await approveMemory(env, pending.id);
    expect(approved?.memory.status).toBe("active");
    expect(approved?.supersededIds).toEqual([first.id]);

    expect(await saveMessage(env, "remember:c1", "カジュアルに答えて")).toEqual({ id: msg2.id, processed: true });
    expect(await saveMessage(env, "remember:c1", "敬語で答えて")).toEqual({ id: msg1.id, processed: false });
  });
});

describe("activeTopicKeys", () => {
  it("returns sorted distinct topic keys for active rows only", async () => {
    const env = envWithDb();
    await storeExtracted(
      env,
      [
        mem({ topic_key: "work.role", summary: "Engineer", content: "Engineer" }),
        mem({ topic_key: "hobby.music", summary: "Piano", content: "Piano" }),
        mem({ type: "instruction", topic_key: "pref.lang", summary: "日本語", content: "日本語" }),
        mem({ type: "event", topic_key: null, summary: "旅行", content: "旅行" }),
      ],
      { source: "mcp-client", sourceMessageIds: ["m1"] },
    );
    // Supersede hobby.music and delete work.role
    const updated = await storeExtracted(
      env,
      [mem({ topic_key: "hobby.music", summary: "Guitar", content: "Guitar" })],
      { source: "mcp-client", sourceMessageIds: ["m2"] },
    );
    expect(updated.supersededIds).toHaveLength(1);
    const workList = await listMemories(env, { type: "fact", status: "active" });
    const workRole = workList.items.find((m) => m.topicKey === "work.role")!;
    await forgetMemory(env, workRole.id);

    // Add an active key earlier alphabetically and check sorting + exclusion of pending/deleted/superseded/null
    await storeExtracted(env, [mem({ topic_key: "family.pet", summary: "Cat", content: "Cat" })], {
      source: ADMIN_SOURCE,
      sourceMessageIds: [],
    });

    expect(await activeTopicKeys(env)).toEqual(["family.pet", "hobby.music"]);
  });
});

describe("getMemory & getMemories", () => {
  it("handles missing IDs, empty lists, and batches >50 IDs", async () => {
    const env = envWithDb();
    expect(await getMemory(env, "non-existent")).toBeUndefined();
    expect(await getMemories(env, [])).toEqual([]);

    mockAdvancingClock();
    const items = Array.from({ length: 55 }, (_, i) =>
      mem({ type: "event", topic_key: null, summary: `event-${i}`, content: `event-${i}` }),
    );
    const { saved } = await storeExtracted(env, items, { source: ADMIN_SOURCE, sourceMessageIds: [] });
    const ids = saved.map((m) => m.id);

    const fetched = await getMemories(env, ids);
    expect(fetched).toHaveLength(55);
    expect(new Set(fetched.map((m) => m.id))).toEqual(new Set(ids));
  });
});

describe("listMemories", () => {
  it("returns newest first, filters by type/status, paginates with cursors, and clamps limit", async () => {
    const env = envWithDb();
    mockAdvancingClock();

    const m1 = (await createMemoryDirect(env, mem({ topic_key: "a.one", summary: "1", content: "1" }))).saved[0]!;
    const m2 = (await createMemoryDirect(env, mem({ type: "event", topic_key: null, summary: "2", content: "2" }))).saved[0]!;
    const m3 = (await storeExtracted(env, [mem({ type: "instruction", topic_key: "pref.a", summary: "3", content: "3" })], {
      source: "mcp-client",
      sourceMessageIds: [],
    })).saved[0]!;
    const m4 = (await createMemoryDirect(env, mem({ topic_key: "a.four", summary: "4", content: "4" }))).saved[0]!;
    const m5 = (await createMemoryDirect(env, mem({ type: "task", topic_key: null, summary: "5", content: "5" }))).saved[0]!;

    // Cursor pagination over all 5 items with limit 2 -> [m5, m4], [m3, m2], [m1]
    const p1 = await listMemories(env, { limit: 2 });
    expect(p1.items.map((m) => m.id)).toEqual([m5.id, m4.id]);
    expect(p1.cursor).toBe(m4.id);

    const p2 = await listMemories(env, { limit: 2, cursor: p1.cursor! });
    expect(p2.items.map((m) => m.id)).toEqual([m3.id, m2.id]);
    expect(p2.cursor).toBe(m2.id);

    const p3 = await listMemories(env, { limit: 2, cursor: p2.cursor! });
    expect(p3.items.map((m) => m.id)).toEqual([m1.id]);
    expect(p3.cursor).toBeNull();

    // Exact page boundary: 4 active items with limit 2 -> second page has cursor: null
    const activeP1 = await listMemories(env, { status: "active", limit: 2 });
    expect(activeP1.items.map((m) => m.id)).toEqual([m5.id, m4.id]);
    const activeP2 = await listMemories(env, { status: "active", limit: 2, cursor: activeP1.cursor! });
    expect(activeP2.items.map((m) => m.id)).toEqual([m2.id, m1.id]);
    expect(activeP2.cursor).toBeNull();

    // Filters by type and status combined
    const pendingInstr = await listMemories(env, { type: "instruction", status: "pending" });
    expect(pendingInstr.items.map((m) => m.id)).toEqual([m3.id]);
    const activeFacts = await listMemories(env, { type: "fact", status: "active" });
    expect(activeFacts.items.map((m) => m.id)).toEqual([m4.id, m1.id]);

    // Clamps limit: <= 0 -> 1, > 100 -> 100
    expect((await listMemories(env, { limit: 0 })).items).toHaveLength(1);
    expect((await listMemories(env, { limit: -5 })).items).toHaveLength(1);
    expect((await listMemories(env, { limit: 200 })).items).toHaveLength(5);
  });
});

describe("getHistory", () => {
  it("returns [] for missing ID, [m] for standalone, and full oldest-first chain from any node", async () => {
    const env = envWithDb();
    mockAdvancingClock();

    expect(await getHistory(env, "missing")).toEqual([]);

    const standalone = (await createMemoryDirect(env, mem({ topic_key: "life.city", summary: "Tokyo", content: "Tokyo" }))).saved[0]!;
    expect((await getHistory(env, standalone.id)).map((m) => m.id)).toEqual([standalone.id]);

    const v1 = (await createMemoryDirect(env, mem({ summary: "Vim", content: "Vim" }))).saved[0]!;
    const v2 = (await createMemoryDirect(env, mem({ summary: "VS Code", content: "VS Code" }))).saved[0]!;
    const v3 = (await createMemoryDirect(env, mem({ summary: "Zed", content: "Zed" }))).saved[0]!;

    // Pending update is not linked via superseded_by until approved
    const pending = (
      await storeExtracted(env, [mem({ type: "instruction", summary: "Use Emacs", content: "Use Emacs" })], {
        source: "mcp-client",
        sourceMessageIds: ["m-pend"],
      })
    ).saved[0]!;
    expect((await getHistory(env, v1.id)).map((m) => m.id)).toEqual([v1.id, v2.id, v3.id]);
    expect((await getHistory(env, v2.id)).map((m) => m.id)).toEqual([v1.id, v2.id, v3.id]);
    expect((await getHistory(env, v3.id)).map((m) => m.id)).toEqual([v1.id, v2.id, v3.id]);
    expect((await getHistory(env, pending.id)).map((m) => m.id)).toEqual([pending.id]);

    // Once approved, the pending row becomes v4 at the tail of the chain
    await approveMemory(env, pending.id);
    expect((await getHistory(env, v2.id)).map((m) => m.id)).toEqual([v1.id, v2.id, v3.id, pending.id]);
  });
});

describe("storeExtracted", () => {
  it("forces MCP fact into pending approval when it shares a key with an active instruction", async () => {
    const env = envWithDb();
    const initial = await storeExtracted(
      env,
      [mem({ type: "instruction", topic_key: "pref.answer_language", summary: "日本語で答える", content: "日本語で答える" })],
      { source: ADMIN_SOURCE, sourceMessageIds: [] },
    );
    const instructionId = initial.saved[0]!.id;
    expect(initial.saved[0]!.status).toBe("active");

    const mcpUpdate = await storeExtracted(
      env,
      [mem({ type: "fact", topic_key: "pref.answer_language", summary: "英語のドキュメントを読む", content: "英語のドキュメントを読む" })],
      { source: "mcp-client", sourceMessageIds: ["m1"] },
    );
    expect(mcpUpdate.saved).toHaveLength(1);
    expect(mcpUpdate.saved[0]!.status).toBe("pending");
    expect(mcpUpdate.supersededIds).toEqual([]);
    expect(mcpUpdate.changes[0]).toContain("(pending approval)");

    const stillActive = await getMemory(env, instructionId);
    expect(stillActive?.status).toBe("active");
    expect(stillActive?.supersededBy).toBeNull();

    const approved = await approveMemory(env, mcpUpdate.saved[0]!.id);
    expect(approved?.memory.status).toBe("active");
    expect(approved?.supersededIds).toEqual([instructionId]);

    const superseded = await getMemory(env, instructionId);
    expect(superseded?.status).toBe("superseded");
    expect(superseded?.supersededBy).toBe(mcpUpdate.saved[0]!.id);
  });

  it("still allows MCP fact to supersede an active fact immediately", async () => {
    const env = envWithDb();
    const first = await storeExtracted(env, [mem({ summary: "VS Code", content: "VS Code" })], {
      source: "mcp-client",
      sourceMessageIds: ["m1"],
    });
    const second = await storeExtracted(env, [mem({ summary: "Zed", content: "Zed" })], {
      source: "mcp-client",
      sourceMessageIds: ["m2"],
    });

    expect(second.saved[0]!.status).toBe("active");
    expect(second.supersededIds).toEqual([first.saved[0]!.id]);
    expect((await getMemory(env, first.saved[0]!.id))?.status).toBe("superseded");
  });

  it("allows admin fact to supersede an active instruction immediately", async () => {
    const env = envWithDb();
    const first = await storeExtracted(
      env,
      [mem({ type: "instruction", topic_key: "pref.style", summary: "箇条書き", content: "箇条書き" })],
      { source: ADMIN_SOURCE, sourceMessageIds: [] },
    );
    const second = await storeExtracted(
      env,
      [mem({ type: "fact", topic_key: "pref.style", summary: "メモ", content: "メモ" })],
      { source: ADMIN_SOURCE, sourceMessageIds: [] },
    );

    expect(second.saved[0]!.status).toBe("active");
    expect(second.supersededIds).toEqual([first.saved[0]!.id]);
    expect((await getMemory(env, first.saved[0]!.id))?.status).toBe("superseded");
  });

  it("does not skip an update when type changes even if summary and content match", async () => {
    const env = envWithDb();
    const first = await storeExtracted(
      env,
      [mem({ type: "fact", topic_key: "pref.tone", summary: "簡潔に", content: "簡潔に" })],
      { source: ADMIN_SOURCE, sourceMessageIds: [] },
    );
    const second = await storeExtracted(
      env,
      [mem({ type: "instruction", topic_key: "pref.tone", summary: "簡潔に", content: "簡潔に" })],
      { source: "mcp-client", sourceMessageIds: ["m1"] },
    );

    expect(second.saved).toHaveLength(1);
    expect(second.saved[0]!.type).toBe("instruction");
    expect(second.saved[0]!.status).toBe("pending");
    expect((await getMemory(env, first.saved[0]!.id))?.status).toBe("active");
  });

  it("returns empty result when given no items", async () => {
    const env = envWithDb();
    expect(await storeExtracted(env, [], { source: ADMIN_SOURCE, sourceMessageIds: [] })).toEqual({
      saved: [],
      changes: [],
      supersededIds: [],
    });
  });

  it("deduplicates same topic_key within one batch while keeping all unkeyed items", async () => {
    const env = envWithDb();
    const res = await storeExtracted(
      env,
      [
        mem({ topic_key: "tools.editor", summary: "VS Code", content: "VS Code" }),
        mem({ topic_key: "tools.editor", summary: "Zed", content: "Zed" }),
        mem({ type: "event", topic_key: null, summary: "E1", content: "E1", event_at: "2026-12-01" }),
        mem({ type: "event", topic_key: null, summary: "E2", content: "E2", event_at: "2026-12-02 14:30" }),
      ],
      { source: "claude", sourceMessageIds: ["m1", "m2"] },
    );
    expect(res.saved).toHaveLength(3);
    expect(res.changes).toEqual([]);
    const keyed = res.saved.find((m) => m.topicKey === "tools.editor")!;
    expect(keyed.summary).toBe("Zed");
    expect(keyed.source).toBe("claude");
    expect(keyed.sourceMessageIds).toEqual(["m1", "m2"]);
    expect(res.saved.find((m) => m.summary === "E1")?.eventAt).toBe(parseTokyoDateTime("2026-12-01"));
    expect(res.saved.find((m) => m.summary === "E2")?.eventAt).toBe(parseTokyoDateTime("2026-12-02 14:30"));
  });

  it("skips identical active rows and updates when either summary or content differs", async () => {
    const env = envWithDb();
    const first = await storeExtracted(
      env,
      [mem({ topic_key: "tools.editor", summary: "Zed", content: "Zed を使用" })],
      { source: "mcp-client", sourceMessageIds: ["m1"] },
    );

    const noop = await storeExtracted(
      env,
      [mem({ topic_key: "tools.editor", summary: "Zed", content: "Zed を使用" })],
      { source: "mcp-client", sourceMessageIds: ["m2"] },
    );
    expect(noop).toEqual({ saved: [], changes: [], supersededIds: [] });

    // Only content differs
    const contentDiff = await storeExtracted(
      env,
      [mem({ topic_key: "tools.editor", summary: "Zed", content: "毎日 Zed を使用" })],
      { source: "mcp-client", sourceMessageIds: ["m3"] },
    );
    expect(contentDiff.saved).toHaveLength(1);
    expect(contentDiff.supersededIds).toEqual([first.saved[0]!.id]);
    expect(contentDiff.changes).toEqual(["tools.editor: Zed → Zed"]);

    // Only summary differs
    const summaryDiff = await storeExtracted(
      env,
      [mem({ topic_key: "tools.editor", summary: "エディタは Zed", content: "毎日 Zed を使用" })],
      { source: "mcp-client", sourceMessageIds: ["m4"] },
    );
    expect(summaryDiff.saved).toHaveLength(1);
    expect(summaryDiff.supersededIds).toEqual([contentDiff.saved[0]!.id]);
    expect(summaryDiff.changes).toEqual(["tools.editor: Zed → エディタは Zed"]);
  });

  it("inherits pinned status across immediate and pending replacements and formats brand-new instructions", async () => {
    const env = envWithDb();

    // Brand-new MCP instruction -> pending, no changes string (no previous row)
    const brandNewInstr = await storeExtracted(
      env,
      [mem({ type: "instruction", topic_key: "pref.tone", summary: "敬語", content: "敬語" })],
      { source: "mcp-client", sourceMessageIds: ["m0"] },
    );
    expect(brandNewInstr.saved[0]!.status).toBe("pending");
    expect(brandNewInstr.changes).toEqual([]);
    expect(brandNewInstr.supersededIds).toEqual([]);

    // Pinned fact replaced immediately inherits pinned: true
    const fact1 = (await createMemoryDirect(env, mem({ topic_key: "tools.os", summary: "Linux", content: "Linux" }))).saved[0]!;
    await updateMemory(env, fact1.id, { pinned: true });

    const fact2 = await storeExtracted(env, [mem({ topic_key: "tools.os", summary: "macOS", content: "macOS" })], {
      source: "mcp-client",
      sourceMessageIds: ["m1"],
    });
    expect(fact2.saved[0]!.pinned).toBe(true);

    // Pinned fact replaced by pending instruction also inherits pinned: true
    const pendInstr = await storeExtracted(
      env,
      [mem({ type: "instruction", topic_key: "tools.os", summary: "macOS前提で答える", content: "macOS前提で答える" })],
      { source: "mcp-client", sourceMessageIds: ["m2"] },
    );
    expect(pendInstr.saved[0]!.status).toBe("pending");
    expect(pendInstr.saved[0]!.pinned).toBe(true);
    expect(pendInstr.changes).toEqual(["tools.os: macOS → macOS前提で答える (pending approval)"]);
  });
});

describe("approveMemory", () => {
  it("returns null for missing or non-pending rows", async () => {
    const env = envWithDb();
    expect(await approveMemory(env, "missing")).toBeNull();

    const active = (await createMemoryDirect(env, mem({ summary: "A", content: "A" }))).saved[0]!;
    expect(await approveMemory(env, active.id)).toBeNull();

    const newer = (await createMemoryDirect(env, mem({ summary: "B", content: "B" }))).saved[0]!;
    expect(await approveMemory(env, active.id)).toBeNull(); // superseded

    await forgetMemory(env, newer.id);
    expect(await approveMemory(env, newer.id)).toBeNull(); // deleted
  });

  it("activates standalone and unkeyed pending instructions without superseding others, and chains sequential approvals", async () => {
    const env = envWithDb();
    mockAdvancingClock();

    // Unkeyed active instruction should remain active when another unkeyed instruction is approved
    const unkeyed1 = (
      await storeExtracted(env, [mem({ type: "instruction", topic_key: null, summary: "結論から", content: "結論から" })], {
        source: "mcp-client",
        sourceMessageIds: ["m1"],
      })
    ).saved[0]!;
    const unkeyed2 = (
      await storeExtracted(env, [mem({ type: "instruction", topic_key: null, summary: "例を添える", content: "例を添える" })], {
        source: "mcp-client",
        sourceMessageIds: ["m2"],
      })
    ).saved[0]!;
    const res1 = await approveMemory(env, unkeyed1.id);
    expect(res1?.supersededIds).toEqual([]);
    const res2 = await approveMemory(env, unkeyed2.id);
    expect(res2?.supersededIds).toEqual([]);
    expect((await getMemory(env, unkeyed1.id))?.status).toBe("active");

    // Sequential pending approvals on the same key supersede in order and form a 3-version chain
    const p1 = (
      await storeExtracted(env, [mem({ type: "instruction", topic_key: "pref.format", summary: "V1", content: "V1" })], {
        source: "mcp-client",
        sourceMessageIds: ["m3"],
      })
    ).saved[0]!;
    const p2 = (
      await storeExtracted(env, [mem({ type: "instruction", topic_key: "pref.format", summary: "V2", content: "V2" })], {
        source: "mcp-client",
        sourceMessageIds: ["m4"],
      })
    ).saved[0]!;
    const p3 = (
      await storeExtracted(env, [mem({ type: "instruction", topic_key: "pref.format", summary: "V3", content: "V3" })], {
        source: "mcp-client",
        sourceMessageIds: ["m5"],
      })
    ).saved[0]!;

    expect((await approveMemory(env, p1.id))?.supersededIds).toEqual([]);
    expect((await approveMemory(env, p2.id))?.supersededIds).toEqual([p1.id]);
    expect((await approveMemory(env, p3.id))?.supersededIds).toEqual([p2.id]);
    expect((await getHistory(env, p1.id)).map((m) => m.id)).toEqual([p1.id, p2.id, p3.id]);
  });
});

describe("forgetMemory", () => {
  it("soft-deletes active/pending rows, rejects repeats or missing IDs, and frees the topic_key index", async () => {
    const env = envWithDb();
    expect(await forgetMemory(env, "missing")).toBe(false);

    const active = (await createMemoryDirect(env, mem({ topic_key: "work.role", summary: "Eng", content: "Eng" }))).saved[0]!;
    expect(await forgetMemory(env, active.id)).toBe(true);
    expect((await getMemory(env, active.id))?.status).toBe("deleted");
    expect(await forgetMemory(env, active.id)).toBe(false);

    // Partial unique index should now allow another active row with work.role
    const replacement = await createMemoryDirect(env, mem({ topic_key: "work.role", summary: "Lead", content: "Lead" }));
    expect(replacement.saved[0]!.status).toBe("active");
    expect(replacement.supersededIds).toEqual([]);

    const pending = (
      await storeExtracted(env, [mem({ type: "instruction", topic_key: "pref.x", summary: "X", content: "X" })], {
        source: "mcp-client",
        sourceMessageIds: [],
      })
    ).saved[0]!;
    expect(await forgetMemory(env, pending.id)).toBe(true);
    expect((await getMemory(env, pending.id))?.status).toBe("deleted");
  });
});

describe("updateMemory & createMemoryDirect", () => {
  it("updates fields, returns null when missing, and rejects colliding active topic_key", async () => {
    const env = envWithDb();
    expect(await updateMemory(env, "missing", { summary: "x" })).toBeNull();

    mockAdvancingClock();
    const m1 = (await createMemoryDirect(env, mem({ type: "event", topic_key: null, summary: "S1", content: "C1" }))).saved[0]!;
    const eventAt = parseTokyoDateTime("2026-12-10 10:00")!;
    const updated = await updateMemory(env, m1.id, {
      summary: "S2",
      content: "C2",
      searchQueries: ["q1", "q2"],
      eventAt,
      pinned: true,
    });
    expect(updated).toMatchObject({
      id: m1.id,
      summary: "S2",
      content: "C2",
      searchQueries: ["q1", "q2"],
      eventAt,
      pinned: true,
    });
    expect(updated!.updatedAt).toBeGreaterThan(m1.updatedAt);

    // Colliding topicKey on active keyed rows throws SQLite unique violation
    const f1 = (await createMemoryDirect(env, mem({ topic_key: "tools.a", summary: "A", content: "A" }))).saved[0]!;
    await createMemoryDirect(env, mem({ topic_key: "tools.b", summary: "B", content: "B" }));
    await expect(updateMemory(env, f1.id, { topicKey: "tools.b" })).rejects.toSatisfy(isUniqueViolation);
  });

  it("createMemoryDirect activates admin instructions immediately and supersedes prior active rows", async () => {
    const env = envWithDb();
    const f1 = await createMemoryDirect(env, mem({ type: "instruction", topic_key: "pref.x", summary: "Old", content: "Old" }));
    expect(f1.saved[0]!.source).toBe(ADMIN_SOURCE);
    expect(f1.saved[0]!.sourceMessageIds).toEqual([]);
    expect(f1.saved[0]!.status).toBe("active");

    const f2 = await createMemoryDirect(env, mem({ type: "instruction", topic_key: "pref.x", summary: "New", content: "New" }));
    expect(f2.saved[0]!.status).toBe("active");
    expect(f2.supersededIds).toEqual([f1.saved[0]!.id]);
    expect((await getMemory(env, f1.saved[0]!.id))?.status).toBe("superseded");
  });
});

describe("isUniqueViolation", () => {
  it("detects SQLite unique constraint errors directly or via cause and rejects other values", () => {
    expect(isUniqueViolation(new Error("UNIQUE constraint failed: memories.topic_key"))).toBe(true);
    expect(isUniqueViolation(new Error("unique constraint failed"))).toBe(true);
    expect(
      isUniqueViolation(new Error("Failed query", { cause: new Error("UNIQUE constraint failed: memories.topic_key") })),
    ).toBe(true);

    expect(isUniqueViolation(new Error("database is locked"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isUniqueViolation("UNIQUE constraint failed")).toBe(false);
    expect(isUniqueViolation({ message: "UNIQUE constraint failed" })).toBe(false);
  });
});
