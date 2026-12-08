import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminApi, TOOL_RUNNER_CLIENT } from "../worker/admin";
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

describe("adminApi DELETE /memories/:id", () => {
  it("allows remembering the same text again through the tool runner after DELETE /memories/:id", async () => {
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

    const rememberViaTool = async () => {
      const res = await h.json("/tools/remember", "POST", { arguments: { content: "エディタは Zed を使っている" } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { content: { text: string }[] };
      return JSON.parse(body.content[0]!.text) as { saved: MemoryView[]; already_remembered?: boolean };
    };

    const body1 = await rememberViaTool();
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

    const body2 = await rememberViaTool();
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

    const m = (await storeExtracted(h.env, [sampleExtracted()], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;
    const res = await h.json(`/memories/${m.id}`, "PATCH", { content: "Zed をメインで使っている" });
    expect(res.status).toBe(200);
    await expect(h.drain()).resolves.toBeDefined();
    expect(errSpy).toHaveBeenCalledWith("vector index sync failed", "RangeError");
  });
});

describe("adminApi MCP tool runner", () => {
  type ToolResponse = { content: { type: string; text: string }[]; isError?: boolean };
  const textOf = (body: ToolResponse) => body.content.map((c) => c.text).join("");

  it("lists every MCP tool with its JSON Schema, write flag and destructive hint", async () => {
    const h = createHarness();
    const res = await h.req("/tools");
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as {
      items: { name: string; write: boolean; destructive: boolean; input: { properties: Record<string, { type?: string; enum?: string[] }>; required?: string[] } | null }[];
    };
    expect(items.map((t) => t.name).sort()).toEqual(["forget", "get_context", "list", "recall", "remember", "whoami"]);
    const byName = Object.fromEntries(items.map((t) => [t.name, t]));
    expect(byName.get_context!.input).toBeNull();
    expect(byName.recall!.input?.required).toEqual(["query"]);
    expect(byName.recall!.input?.properties.limit?.type).toBe("integer");
    expect(byName.list!.input?.properties.type?.enum).toEqual(["fact", "event", "instruction", "task"]);
    expect(byName.remember).toMatchObject({ write: true, destructive: false });
    expect(byName.forget).toMatchObject({ write: true, destructive: true });
  });

  it("runs read tools as the admin UI client with every scope", async () => {
    const h = createHarness();
    const m = (await storeExtracted(h.env, [sampleExtracted({ summary: "F1" })], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;

    const whoami = (await (await h.json("/tools/whoami", "POST", {})).json()) as ToolResponse;
    expect(JSON.parse(textOf(whoami))).toEqual({ clientId: TOOL_RUNNER_CLIENT, scopes: ["memory:read", "memory:write"] });

    const list = (await (await h.json("/tools/list", "POST", { arguments: { limit: 5 } })).json()) as ToolResponse;
    expect(list.isError).toBeUndefined();
    expect((JSON.parse(textOf(list)) as { items: { id: string }[] }).items.map((i) => i.id)).toEqual([m.id]);
  });

  it("returns tool errors in the result and rejects invalid arguments or unknown tools", async () => {
    const h = createHarness();

    const missing = (await (await h.json("/tools/forget", "POST", { arguments: { id: "nope" } })).json()) as ToolResponse;
    expect(missing).toEqual({ content: [{ type: "text", text: "No memory with id nope" }], isError: true });

    const bad = await h.json("/tools/recall", "POST", { arguments: { query: "", limit: 99 } });
    expect(bad.status).toBe(400);
    const body = (await bad.json()) as { error: string; message: string };
    expect(body.error).toBe("invalid_arguments");
    expect(body.message).toContain("query");
    expect(body.message).toContain("limit");

    expect((await h.json("/tools/list", "POST", { arguments: { type: "bogus" } })).status).toBe(400);
    expect((await h.json("/tools/list", "POST", { arguments: "x" })).status).toBe(400);
    expect((await h.json("/tools/nope", "POST", {})).status).toBe(404);
  });

  it("forgets a memory and saves remembered preferences as pending, like any MCP client", async () => {
    const h = createHarness({
      aiRun: async (_model, input) => {
        if (typeof input === "object" && input !== null && "text" in input) return { data: [[0.1, 0.2]] };
        const { messages } = input as { messages: { role: string; content: string }[] };
        const payload = JSON.parse(messages[1]!.content);
        if ("candidates" in payload) return { response: { results: [{ index: 0, verdict: "pass", reason: "ok", fixed: null }] } };
        return { response: { memories: [sampleExtracted({ type: "instruction", topic_key: "pref.lang", summary: "英語で答える", content: "英語で答える" })] } };
      },
    });

    const remembered = (await (await h.json("/tools/remember", "POST", { arguments: { content: "英語で答えて" } })).json()) as ToolResponse;
    const saved = JSON.parse(textOf(remembered)) as { saved: MemoryView[]; note?: string };
    expect(saved.saved[0]).toMatchObject({ source: TOOL_RUNNER_CLIENT, status: "pending" });
    expect(saved.note).toContain("pending");
    await h.drain();

    const forgot = (await (await h.json("/tools/forget", "POST", { arguments: { id: saved.saved[0]!.id } })).json()) as ToolResponse;
    expect(textOf(forgot)).toBe(`Forgot ${saved.saved[0]!.id}`);
    expect((await getMemory(h.env, saved.saved[0]!.id))?.status).toBe("deleted");
    await h.drain();
    expect(h.deleteByIds).toHaveBeenCalledWith([saved.saved[0]!.id]);
  });
});
