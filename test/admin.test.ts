import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminApi } from "../worker/admin";
import type { AppEnv } from "../worker/app";
import { parseTokyoDateTime } from "../worker/memory/dates";
import { EMBEDDING_MODEL } from "../worker/memory/embed";
import type { ExtractedMemory } from "../worker/memory/extract";
import { MAX_REMEMBER_CHARS } from "../worker/memory/remember";
import { ADMIN_SOURCE, getMemory, storeExtracted, type MemoryView } from "../worker/memory/store";
import { createTestD1 } from "./helpers/d1";

function mockAdvancingClock(start = Date.UTC(2026, 11, 1, 0, 0, 0), stepMs = 1_000) {
  let now = start;
  return vi.spyOn(Date, "now").mockImplementation(() => {
    now += stepMs;
    return now;
  });
}

function createHarness(opts: {
  aiRun?: (model: string, input: unknown) => Promise<unknown>;
  upsert?: (vectors: unknown[]) => Promise<unknown>;
  deleteByIds?: (ids: string[]) => Promise<unknown>;
  oauth?: Partial<{
    listUserGrants: (userId: string, opts: unknown) => Promise<{ items: unknown[] }>;
    lookupClient: (clientId: string) => Promise<{ clientName?: string } | null>;
    revokeGrant: (id: string, userId: string) => Promise<void>;
  }>;
} = {}) {
  const db = createTestD1();
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  const aiRun = vi.fn(
    opts.aiRun ??
      (async (_model: string, input: unknown) => {
        if (typeof input === "object" && input !== null && "text" in input) {
          const texts = (input as { text: string[] }).text;
          return { data: texts.map((_, idx) => [idx + 1, 0.5]) };
        }
        return {};
      }),
  );
  const upsert = vi.fn(opts.upsert ?? (async () => ({})));
  const deleteByIds = vi.fn(opts.deleteByIds ?? (async () => ({})));
  const oauth = {
    listUserGrants: vi.fn(opts.oauth?.listUserGrants ?? (async () => ({ items: [] }))),
    lookupClient: vi.fn(opts.oauth?.lookupClient ?? (async () => null)),
    revokeGrant: vi.fn(opts.oauth?.revokeGrant ?? (async () => {})),
  };

  const env = {
    DB: db,
    AI: { run: aiRun },
    AI_GATEWAY_ID: "gw-test",
    VECTORIZE: { upsert, deleteByIds },
    OAUTH_PROVIDER: oauth,
  } as unknown as Env;

  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("userId", "12345");
    await next();
  });
  app.route("/", adminApi);

  const req = (path: string, init?: RequestInit, overrideEnv?: Env) => app.request(path, init, overrideEnv ?? env, ctx);
  const json = (path: string, method: string, body: unknown, overrideEnv?: Env) =>
    req(
      path,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      overrideEnv,
    );
  const drain = () => Promise.all(pending.splice(0));

  return { app, db, env, ctx, aiRun, upsert, deleteByIds, oauth, req, json, drain };
}

const sampleExtracted = (over: Partial<ExtractedMemory> = {}): ExtractedMemory => ({
  type: "fact",
  topic_key: "tools.editor",
  summary: "Zed",
  content: "Zed を使っている",
  search_queries: ["エディタは？"],
  event_at: null,
  ...over,
});

afterEach(() => {
  vi.restoreAllMocks();
});

const invalidDates = [
  "2026-02-31",
  "2026-02-29",
  "2026-99-99",
  "2026-12-05 25:00",
  "2026-12-05T12:60",
  // Strict admin UI format rejects seconds/timezone even though parseTokyoDateTime accepts them for LLM extraction
  "2026-12-05T09:30:00",
  "2026-12-05T09:30+09:00",
];

describe("adminApi event_at validation", () => {
  it.each(invalidDates)("rejects invalid event_at on POST /memories: %s", async (event_at) => {
    const h = createHarness();
    const res = await h.json("/memories", "POST", { type: "event", summary: "test event", event_at });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues?: { event_at?: string[] } };
    expect(body.error).toBe("invalid_request");
    expect(body.issues?.event_at?.length).toBeGreaterThan(0);
  });

  it.each([
    ["2024-02-29", "2024-02-29"],
    [" 2026-12-05 ", "2026-12-05"],
    ["2026-12-05T09:30", "2026-12-05 09:30"],
    ["2026-12-05 09:30", "2026-12-05 09:30"],
    [null, null],
  ] as const)("accepts and trims valid event_at on POST /memories: %s", async (event_at, expectedView) => {
    const h = createHarness();
    const res = await h.json("/memories", "POST", { type: "event", summary: "test event", event_at });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { saved: MemoryView[] };
    expect(body.saved[0]?.event_at).toBe(expectedView);
    const stored = await getMemory(h.env, body.saved[0]!.id);
    expect(stored?.eventAt).toBe(expectedView ? parseTokyoDateTime(expectedView) : null);
    await h.drain();
  });

  it.each(invalidDates)("rejects invalid event_at on PATCH /memories/:id: %s", async (event_at) => {
    const h = createHarness();
    const res = await h.json("/memories/m1", "PATCH", { event_at });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues?: { event_at?: string[] } };
    expect(body.error).toBe("invalid_request");
    expect(body.issues?.event_at?.length).toBeGreaterThan(0);
  });

  it.each(["2024-02-29", " 2026-12-05 ", "2026-12-05T09:30", "2026-12-05 09:30", null])(
    "accepts valid event_at on PATCH /memories/missing before store lookup: %s",
    async (event_at) => {
      const h = createHarness();
      const res = await h.json("/memories/missing", "PATCH", { event_at });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    },
  );
});

describe("adminApi GET /memories and GET /memories/:id", () => {
  it("lists newest first, supports type/status filters and cursor pagination, and rejects invalid queries", async () => {
    const h = createHarness();
    mockAdvancingClock();

    const m1 = (await storeExtracted(h.env, [sampleExtracted({ topic_key: "a.one", summary: "F1" })], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;
    const m2 = (await storeExtracted(h.env, [sampleExtracted({ type: "event", topic_key: null, summary: "E1" })], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;
    const m3 = (await storeExtracted(h.env, [sampleExtracted({ type: "instruction", topic_key: "pref.a", summary: "I1" })], { source: "mcp", sourceMessageIds: ["m1"] })).saved[0]!;

    const allRes = await h.req("/memories?limit=2");
    expect(allRes.status).toBe(200);
    const page1 = (await allRes.json()) as { items: MemoryView[]; cursor: string | null };
    expect(page1.items.map((m) => m.id)).toEqual([m3.id, m2.id]);
    expect(page1.cursor).toBe(m2.id);

    const page2 = (await (await h.req(`/memories?limit=2&cursor=${page1.cursor}`)).json()) as {
      items: MemoryView[];
      cursor: string | null;
    };
    expect(page2.items.map((m) => m.id)).toEqual([m1.id]);
    expect(page2.cursor).toBeNull();

    const filtered = (await (await h.req("/memories?type=instruction&status=pending")).json()) as {
      items: MemoryView[];
      cursor: string | null;
    };
    expect(filtered.items.map((m) => m.id)).toEqual([m3.id]);

    for (const badQuery of ["type=bogus", "status=bogus", "limit=0", "limit=101", "limit=abc", "limit=1.5"]) {
      const badRes = await h.req(`/memories?${badQuery}`);
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toEqual({ error: "invalid_request" });
    }
  });

  it("returns memory with oldest-first version history, or 404 when missing", async () => {
    const h = createHarness();
    mockAdvancingClock();

    expect((await h.req("/memories/missing")).status).toBe(404);

    const v1 = (await storeExtracted(h.env, [sampleExtracted({ summary: "VS Code" })], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;
    const v2 = (await storeExtracted(h.env, [sampleExtracted({ summary: "Zed" })], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;

    const res = await h.req(`/memories/${v1.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { memory: MemoryView; history: MemoryView[] };
    expect(body.memory.id).toBe(v1.id);
    expect(body.history.map((m) => m.id)).toEqual([v1.id, v2.id]);
  });
});

describe("adminApi POST /memories", () => {
  it("normalizes inputs, activates instructions immediately, supersedes old versions, and syncs Vectorize", async () => {
    const h = createHarness();

    const firstRes = await h.json("/memories", "POST", {
      type: "fact",
      topic_key: "  TOOLS.Editor  ",
      summary: "エディタは\nZed",
      search_queries: ["エディタ", "エディタ", "  tool  "],
    });
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as { saved: MemoryView[]; changes: string[] };
    expect(firstBody.saved[0]).toMatchObject({
      type: "fact",
      topic_key: "tools.editor",
      summary: "エディタは Zed",
      content: "エディタは Zed",
      status: "active",
      search_queries: ["エディタ", "tool"],
    });
    expect(firstBody.changes).toEqual([]);
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(1);
    expect((await getMemory(h.env, firstBody.saved[0]!.id))?.embeddingModel).toBe(EMBEDDING_MODEL);

    // Instruction from admin is active immediately and supersedes previous active fact
    const secondRes = await h.json("/memories", "POST", {
      type: "instruction",
      topic_key: "tools.editor",
      summary: "Zed の設定で答える",
      content: "Zed のプラグイン構成で説明する",
      event_at: "2026-12-01", // dropped on non-event
    });
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as { saved: MemoryView[]; changes: string[] };
    expect(secondBody.saved[0]).toMatchObject({
      type: "instruction",
      status: "active",
      event_at: null,
    });
    expect(secondBody.changes).toEqual(["tools.editor: エディタは Zed → Zed の設定で答える"]);
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(2);
    expect(h.deleteByIds).toHaveBeenCalledWith([firstBody.saved[0]!.id]);

    // Task drops topic_key and skips Vectorize upsert
    const taskRes = await h.json("/memories", "POST", {
      type: "task",
      topic_key: "work.todo",
      summary: "テストを書く",
    });
    expect(taskRes.status).toBe(200);
    expect(((await taskRes.json()) as { saved: MemoryView[] }).saved[0]!.topic_key).toBeNull();
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(2);
  });

  it("validates payloads and returns structured issues", async () => {
    const h = createHarness();

    const malformed = await h.req("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad",
    });
    expect(malformed.status).toBe(400);

    const invalidCases: Record<string, unknown>[] = [
      { type: "unknown", summary: "x" },
      { type: "fact", topic_key: "Bad Key", summary: "x" },
      { type: "fact", summary: "   " },
      { type: "fact", summary: "a".repeat(501) },
      { type: "fact", summary: "ok", content: "b".repeat(5001) },
      { type: "fact", summary: "ok", search_queries: ["1", "2", "3", "4", "5", "6"] },
    ];
    for (const payload of invalidCases) {
      const res = await h.json("/memories", "POST", payload);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; issues?: Record<string, unknown> };
      expect(body.error).toBe("invalid_request");
      expect(body.issues).toBeDefined();
    }
  });

  it("maps batch unique constraint violations to 409 conflict and propagates unexpected DB errors", async () => {
    const h = createHarness();
    const conflictDb = Object.assign(Object.create(h.db), {
      batch: async () => {
        throw new Error("UNIQUE constraint failed: memories.topic_key");
      },
    }) as D1Database;

    const conflictRes = await h.json(
      "/memories",
      "POST",
      { type: "fact", topic_key: "tools.editor", summary: "Zed" },
      { ...h.env, DB: conflictDb },
    );
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({ error: "conflict", message: "Another active memory uses this topic key" });

    vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenDb = Object.assign(Object.create(h.db), {
      batch: async () => {
        throw new Error("disk full");
      },
    }) as D1Database;
    const errRes = await h.json(
      "/memories",
      "POST",
      { type: "fact", topic_key: "tools.editor", summary: "Zed" },
      { ...h.env, DB: brokenDb },
    );
    expect(errRes.status).toBe(500);
  });
});

describe("adminApi POST /remember", () => {
  it("runs remember pipeline as admin, activates instructions immediately, and deduplicates repeats", async () => {
    const h = createHarness({
      aiRun: async (_model, input) => {
        if (typeof input === "object" && input !== null && "text" in input) {
          return { data: [[0.1, 0.2]] };
        }
        const { messages } = input as { messages: { role: string; content: string }[] };
        const payload = JSON.parse(messages[1]!.content);
        if ("candidates" in payload) {
          return { response: { results: [{ index: 0, verdict: "pass", reason: "ok", fixed: null }] } };
        }
        return {
          response: {
            memories: [sampleExtracted({ type: "instruction", topic_key: "pref.lang", summary: "日本語で答える", content: "日本語で答える" })],
          },
        };
      },
    });

    const res1 = await h.json("/remember", "POST", { content: "日本語で答えてください" });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { saved: MemoryView[]; changes: string[]; already_remembered?: boolean };
    expect(body1.saved).toHaveLength(1);
    expect(body1.saved[0]!.source).toBe(ADMIN_SOURCE);
    expect(body1.saved[0]!.status).toBe("active");
    await h.drain();
    expect(h.aiRun).toHaveBeenCalledTimes(3); // extract + verify + embed

    const res2 = await h.json("/remember", "POST", { content: "  日本語で答えてください  " });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ saved: [], changes: [], already_remembered: true });
    expect(h.aiRun).toHaveBeenCalledTimes(3); // no extra AI calls

    for (const bad of [{}, { content: "   " }, { content: "x".repeat(MAX_REMEMBER_CHARS + 1) }]) {
      expect((await h.json("/remember", "POST", bad)).status).toBe(400);
    }
  });

  it("allows re-remembering the same text after deleting the memory via DELETE /memories/:id", async () => {
    const h = createHarness({
      aiRun: async (_model, input) => {
        if (typeof input === "object" && input !== null && "text" in input) {
          return { data: [[0.1, 0.2]] };
        }
        const { messages } = input as { messages: { role: string; content: string }[] };
        const payload = JSON.parse(messages[1]!.content);
        if ("candidates" in payload) {
          return { response: { results: [{ index: 0, verdict: "pass", reason: "ok", fixed: null }] } };
        }
        return {
          response: {
            memories: [sampleExtracted({ type: "fact", topic_key: "tools.editor", summary: "Zed", content: "Zed を使っている" })],
          },
        };
      },
    });

    const res1 = await h.json("/remember", "POST", { content: "エディタは Zed を使っている" });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { saved: MemoryView[]; already_remembered?: boolean };
    expect(body1.saved).toHaveLength(1);
    const m1 = body1.saved[0]!;
    expect(m1.status).toBe("active");
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(1);

    const delRes = await h.req(`/memories/${m1.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true });
    await h.drain();
    expect(h.deleteByIds).toHaveBeenCalledWith([m1.id]);

    const res2 = await h.json("/remember", "POST", { content: "エディタは Zed を使っている" });
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { saved: MemoryView[]; already_remembered?: boolean };
    expect(body2.already_remembered).toBeUndefined();
    expect(body2.saved).toHaveLength(1);
    const m2 = body2.saved[0]!;
    expect(m2.id).not.toBe(m1.id);
    expect(m2.status).toBe("active");
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(2);
    expect((h.upsert.mock.calls[1]?.[0] as Array<{ id: string }>).map((v) => v.id)).toEqual([m2.id]);
  });
});

describe("adminApi PATCH /memories/:id", () => {
  it("updates editable fields, respects keyed/event type guards, and selectively syncs Vectorize", async () => {
    const h = createHarness();
    const fact = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "fact", topic_key: "tools.editor", summary: "VS Code", content: "VS Code" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [] },
      )
    ).saved[0]!;
    const event = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "event", topic_key: null, summary: "登壇", content: "登壇", event_at: "2026-12-01" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [] },
      )
    ).saved[0]!;
    const pendingInstr = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "instruction", topic_key: "pref.tone", summary: "敬語", content: "敬語" })],
        { source: "mcp", sourceMessageIds: ["m1"] },
      )
    ).saved[0]!;

    // Metadata-only update (summary, pinned, topic_key) does NOT call Vectorize
    const metaRes = await h.json(`/memories/${fact.id}`, "PATCH", {
      summary: "Zed",
      topic_key: "tools.primary_editor",
      pinned: true,
      event_at: "2026-12-05", // ignored on fact
    });
    expect(metaRes.status).toBe(200);
    const metaBody = (await metaRes.json()) as { memory: MemoryView };
    expect(metaBody.memory).toMatchObject({
      summary: "Zed",
      topic_key: "tools.primary_editor",
      pinned: true,
      event_at: null,
    });
    await h.drain();
    expect(h.upsert).not.toHaveBeenCalled();

    // Content or search_queries update on active row triggers syncIndex
    const contentRes = await h.json(`/memories/${fact.id}`, "PATCH", {
      content: "普段は Zed を使っている",
      search_queries: ["どのエディタ？"],
    });
    expect(contentRes.status).toBe(200);
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(1);

    // Event allows updating and clearing event_at, but ignores topic_key
    const eventRes = await h.json(`/memories/${event.id}`, "PATCH", {
      topic_key: "life.talk",
      event_at: "2026-12-05 15:00",
    });
    expect(eventRes.status).toBe(200);
    expect(((await eventRes.json()) as { memory: MemoryView }).memory).toMatchObject({
      topic_key: null,
      event_at: "2026-12-05 15:00",
    });

    const clearEventRes = await h.json(`/memories/${event.id}`, "PATCH", { event_at: null });
    expect(clearEventRes.status).toBe(200);
    expect(((await clearEventRes.json()) as { memory: MemoryView }).memory.event_at).toBeNull();

    // Pending row content change does NOT index into Vectorize
    const pendRes = await h.json(`/memories/${pendingInstr.id}`, "PATCH", { content: "丁寧な敬語で答える" });
    expect(pendRes.status).toBe(200);
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(1);
  });

  it("returns 409 on active topic_key collision, 404 when missing, and 400 on invalid fields", async () => {
    const h = createHarness();
    const f1 = (await storeExtracted(h.env, [sampleExtracted({ topic_key: "tools.a", summary: "A" })], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;
    await storeExtracted(h.env, [sampleExtracted({ topic_key: "tools.b", summary: "B" })], { source: ADMIN_SOURCE, sourceMessageIds: [] });

    const conflict = await h.json(`/memories/${f1.id}`, "PATCH", { topic_key: "tools.b" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "conflict", message: "Another active memory uses this topic key" });

    expect((await h.json("/memories/missing", "PATCH", { summary: "x" })).status).toBe(404);

    for (const bad of [{ topic_key: "Invalid" }, { summary: "  " }, { content: "" }, { pinned: "yes" }]) {
      expect((await h.json(`/memories/${f1.id}`, "PATCH", bad)).status).toBe(400);
    }
    const malformed = await h.req(`/memories/${f1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: "not-json",
    });
    expect(malformed.status).toBe(400);
  });
});

describe("adminApi approve, reject, delete, profile, reindex, grants, and syncIndex errors", () => {
  it("approves pending memories, supersedes siblings, syncs Vectorize, and handles errors/conflicts", async () => {
    const h = createHarness();
    const active = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "instruction", topic_key: "pref.style", summary: "箇条書き" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [] },
      )
    ).saved[0]!;
    const pending = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "instruction", topic_key: "pref.style", summary: "結論から" })],
        { source: "mcp", sourceMessageIds: ["m1"] },
      )
    ).saved[0]!;

    const res = await h.req(`/memories/${pending.id}/approve`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { memory: MemoryView; superseded: string[] };
    expect(body.memory.status).toBe("active");
    expect(body.superseded).toEqual([active.id]);
    await h.drain();
    expect(h.upsert).toHaveBeenCalledTimes(1);
    expect(h.deleteByIds).toHaveBeenCalledWith([active.id]);

    // Non-pending states -> 409 not_pending
    expect((await h.req("/memories/missing/approve", { method: "POST" })).status).toBe(409);
    const alreadyActive = await h.req(`/memories/${pending.id}/approve`, { method: "POST" });
    expect(alreadyActive.status).toBe(409);
    expect(await alreadyActive.json()).toEqual({ error: "not_pending" });
    expect((await h.req(`/memories/${active.id}/approve`, { method: "POST" })).status).toBe(409); // superseded

    // Race condition during batch -> 409 conflict
    const pending2 = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "instruction", topic_key: "pref.other", summary: "X" })],
        { source: "mcp", sourceMessageIds: ["m2"] },
      )
    ).saved[0]!;
    const conflictDb = Object.assign(Object.create(h.db), {
      batch: async () => {
        throw new Error("UNIQUE constraint failed: memories.topic_key");
      },
    }) as D1Database;
    const conflictRes = await h.req(`/memories/${pending2.id}/approve`, { method: "POST" }, { ...h.env, DB: conflictDb });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({ error: "conflict" });
  });

  it("rejects pending memories without affecting active rows or Vectorize, and soft-deletes memories", async () => {
    const h = createHarness();
    const active = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "instruction", topic_key: "pref.style", summary: "箇条書き" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [] },
      )
    ).saved[0]!;
    const pending = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "instruction", topic_key: "pref.style", summary: "短く" })],
        { source: "mcp", sourceMessageIds: ["m1"] },
      )
    ).saved[0]!;

    const rej = await h.req(`/memories/${pending.id}/reject`, { method: "POST" });
    expect(rej.status).toBe(200);
    expect(await rej.json()).toEqual({ ok: true });
    expect((await getMemory(h.env, pending.id))?.status).toBe("deleted");
    expect((await getMemory(h.env, active.id))?.status).toBe("active");
    await h.drain();
    expect(h.deleteByIds).not.toHaveBeenCalled();

    const notPending = await h.req(`/memories/${active.id}/reject`, { method: "POST" });
    expect(notPending.status).toBe(409);
    expect(await notPending.json()).toEqual({ error: "not_pending" });
    expect((await h.req("/memories/missing/reject", { method: "POST" })).status).toBe(409);

    const del = await h.req(`/memories/${active.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true });
    await h.drain();
    expect(h.deleteByIds).toHaveBeenCalledWith([active.id]);

    expect((await h.req(`/memories/${active.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await h.req("/memories/missing", { method: "DELETE" })).status).toBe(404);
    expect(h.deleteByIds).toHaveBeenCalledTimes(1);
  });

  it("returns profile markdown and reindexes active non-task memories", async () => {
    const h = createHarness();
    const instr = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "instruction", topic_key: "pref.lang", summary: "日本語で答える", content: "日本語で答える" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [] },
      )
    ).saved[0]!;
    const fact = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "fact", topic_key: "work.role", summary: "Engineer", content: "Engineer" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [] },
      )
    ).saved[0]!;
    const event = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "event", topic_key: null, summary: "旅行", content: "旅行" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [] },
      )
    ).saved[0]!;
    const task = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "task", topic_key: null, summary: "タスク", content: "タスク" })],
        { source: ADMIN_SOURCE, sourceMessageIds: [] },
      )
    ).saved[0]!;
    const pending = (
      await storeExtracted(
        h.env,
        [sampleExtracted({ type: "instruction", topic_key: "pref.pending", summary: "保留中", content: "保留中" })],
        { source: "mcp", sourceMessageIds: ["m1"] },
      )
    ).saved[0]!;

    const profileRes = await h.req("/profile");
    expect(profileRes.status).toBe(200);
    const profile = (await profileRes.json()) as { markdown: string; today: string };
    expect(profile.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(profile.markdown).toContain("日本語で答える");
    expect(profile.markdown).toContain("Engineer");
    expect(profile.markdown).not.toContain("保留中");
    expect(profile.markdown).not.toContain("旅行");
    expect(profile.markdown).not.toContain("タスク");

    const reindexRes = await h.req("/reindex", { method: "POST" });
    expect(reindexRes.status).toBe(200);
    expect(await reindexRes.json()).toEqual({ count: 3 }); // instr + fact + event (excludes task and pending)
    expect((await getMemory(h.env, instr.id))?.embeddingModel).toBe(EMBEDDING_MODEL);
    expect((await getMemory(h.env, fact.id))?.embeddingModel).toBe(EMBEDDING_MODEL);
    expect((await getMemory(h.env, event.id))?.embeddingModel).toBe(EMBEDDING_MODEL);
    expect((await getMemory(h.env, task.id))?.embeddingModel).toBeNull();
    expect((await getMemory(h.env, pending.id))?.embeddingModel).toBeNull();
  });

  it("lists and revokes OAuth grants while handling lookupClient failures gracefully", async () => {
    const h = createHarness({
      oauth: {
        listUserGrants: async () => ({
          items: [
            { id: "g-old", clientId: "c1", scope: ["memory:read"], createdAt: 100 },
            { id: "g-new", clientId: "c2", scope: ["memory:read", "memory:write"], createdAt: 300 },
            { id: "g-err", clientId: "c3", scope: ["memory:read"], createdAt: 200 },
          ],
        }),
        lookupClient: async (clientId) => {
          if (clientId === "c1") return { clientName: "Claude" };
          if (clientId === "c2") return null;
          throw new Error("kv error");
        },
      },
    });

    const listRes = await h.req("/grants");
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      items: [
        { id: "g-new", clientId: "c2", clientName: null, scope: ["memory:read", "memory:write"], createdAt: 300 },
        { id: "g-err", clientId: "c3", clientName: null, scope: ["memory:read"], createdAt: 200 },
        { id: "g-old", clientId: "c1", clientName: "Claude", scope: ["memory:read"], createdAt: 100 },
      ],
    });
    expect(h.oauth.listUserGrants).toHaveBeenCalledWith("12345", { limit: 100 });

    const delRes = await h.req("/grants/g-old", { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true });
    expect(h.oauth.revokeGrant).toHaveBeenCalledWith("g-old", "12345");
  });

  it("catches and logs syncIndex errors safely without unhandled rejections", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = createHarness({
      upsert: async () => {
        throw new RangeError("secret personal payload must not be logged");
      },
    });

    const res = await h.json("/memories", "POST", { type: "fact", topic_key: "tools.editor", summary: "Zed" });
    expect(res.status).toBe(200);
    await expect(h.drain()).resolves.toBeDefined();
    expect(errSpy).toHaveBeenCalledWith("vector index sync failed", "RangeError");
  });
});
