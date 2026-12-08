import { toJsonSchema } from "@valibot/to-json-schema";
import { Hono, type Context } from "hono";
import * as v from "valibot";
import type { AppEnv } from "./app";
import { MEMORY_STATUSES, MEMORY_TYPES } from "./db/schema";
import { buildProfile } from "./memory/context";
import { tokyoToday, parseTokyoDateTime } from "./memory/dates";
import { indexMemories, reindexAll, unindexMemories } from "./memory/embed";
import { normalizeSummary, TOPIC_KEY_RE } from "./memory/extract";
import {
  approveMemory,
  forgetMemory,
  getHistory,
  getMemory,
  isUniqueViolation,
  listMemories,
  toView,
  updateMemory,
  type MemoryPatch,
} from "./memory/store";
import { READ_SCOPE, TOOLS, WRITE_SCOPE } from "./tools";

// Mounted under /api behind the session check in app.ts
export const adminApi = new Hono<AppEnv>();

async function body<S extends v.GenericSchema>(c: Context<AppEnv>, schema: S): Promise<v.InferOutput<S> | Response> {
  const json = await c.req.json().catch(() => undefined);
  const result = v.safeParse(schema, json);
  if (!result.success) return c.json({ error: "invalid_request", issues: v.flatten(result.issues).nested }, 400);
  return result.output;
}

const TopicKey = v.nullable(v.pipe(v.string(), v.trim(), v.toLowerCase(), v.regex(TOPIC_KEY_RE, "topic_key must look like category.subject")));
// Enforces the strict admin UI format (YYYY-MM-DD or YYYY-MM-DD HH:mm) while delegating
// calendar/time existence checks to parseTokyoDateTime (which also accepts seconds/offsets from LLM extraction).
const EventAt = v.nullable(
  v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2})?$/, "use YYYY-MM-DD or YYYY-MM-DD HH:mm"),
    v.check((s) => parseTokyoDateTime(s) !== null, "invalid calendar date or time"),
  ),
);
const Text = (max: number) => v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));
const Summary = v.pipe(v.string(), v.transform(normalizeSummary), v.minLength(1), v.maxLength(500));
const Queries = v.pipe(v.array(Text(200)), v.maxLength(5));

const ListQuery = v.object({
  type: v.optional(v.picklist(MEMORY_TYPES)),
  status: v.optional(v.picklist(MEMORY_STATUSES)),
  cursor: v.optional(v.string()),
  limit: v.optional(v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(1), v.maxValue(100))),
});

adminApi.get("/memories", async (c) => {
  const q = v.safeParse(ListQuery, c.req.query());
  if (!q.success) return c.json({ error: "invalid_request" }, 400);
  const page = await listMemories(c.env, q.output);
  return c.json({ items: page.items.map(toView), cursor: page.cursor });
});

adminApi.get("/memories/:id", async (c) => {
  const memory = await getMemory(c.env, c.req.param("id"));
  if (!memory) return c.json({ error: "not_found" }, 404);
  const history = await getHistory(c.env, memory.id);
  return c.json({ memory: toView(memory), history: history.map(toView) });
});

adminApi.patch("/memories/:id", async (c) => {
  const input = await body(
    c,
    v.object({
      summary: v.optional(Summary),
      content: v.optional(Text(5000)),
      topic_key: v.optional(TopicKey),
      search_queries: v.optional(Queries),
      event_at: v.optional(EventAt),
      pinned: v.optional(v.boolean()),
    }),
  );
  if (input instanceof Response) return input;

  const existing = await getMemory(c.env, c.req.param("id"));
  if (!existing) return c.json({ error: "not_found" }, 404);
  const keyed = existing.type === "fact" || existing.type === "instruction";

  const patch: MemoryPatch = {};
  if (input.summary !== undefined) patch.summary = input.summary;
  if (input.content !== undefined) patch.content = input.content;
  if (input.topic_key !== undefined && keyed) patch.topicKey = input.topic_key;
  if (input.search_queries !== undefined) patch.searchQueries = input.search_queries;
  if (input.event_at !== undefined && existing.type === "event") patch.eventAt = parseTokyoDateTime(input.event_at);
  if (input.pinned !== undefined) patch.pinned = input.pinned;

  try {
    const updated = await updateMemory(c.env, existing.id, patch);
    if (!updated) return c.json({ error: "not_found" }, 404);
    const textChanged = patch.content !== undefined || patch.searchQueries !== undefined;
    if (updated.status === "active" && textChanged) c.executionCtx.waitUntil(syncIndex(c.env, [updated], []));
    return c.json({ memory: toView(updated) });
  } catch (e) {
    if (isUniqueViolation(e)) return c.json({ error: "conflict", message: "Another active memory uses this topic key" }, 409);
    throw e;
  }
});

adminApi.post("/memories/:id/approve", async (c) => {
  try {
    const result = await approveMemory(c.env, c.req.param("id"));
    if (!result) return c.json({ error: "not_pending" }, 409);
    c.executionCtx.waitUntil(syncIndex(c.env, [result.memory], result.supersededIds));
    return c.json({ memory: toView(result.memory), superseded: result.supersededIds });
  } catch (e) {
    if (isUniqueViolation(e)) return c.json({ error: "conflict" }, 409);
    throw e;
  }
});

adminApi.post("/memories/:id/reject", async (c) => {
  const memory = await getMemory(c.env, c.req.param("id"));
  if (!memory || memory.status !== "pending") return c.json({ error: "not_pending" }, 409);
  await forgetMemory(c.env, memory.id);
  return c.json({ ok: true });
});

adminApi.delete("/memories/:id", async (c) => {
  const id = c.req.param("id");
  if (!(await forgetMemory(c.env, id))) return c.json({ error: "not_found" }, 404);
  c.executionCtx.waitUntil(syncIndex(c.env, [], [id]));
  return c.json({ ok: true });
});

adminApi.get("/profile", async (c) => c.json({ markdown: await buildProfile(c.env), today: tokyoToday() }));

adminApi.post("/reindex", async (c) => c.json({ count: await reindexAll(c.env) }));

// --- MCP tools, run as the admin UI's own client ---

// Not the "admin" source: memories saved through the tool runner behave as from any MCP client (preferences wait for approval)
export const TOOL_RUNNER_CLIENT = "admin-ui";

adminApi.get("/tools", (c) =>
  c.json({
    items: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      write: t.write,
      destructive: t.annotations?.destructiveHint === true,
      input: t.input ? toJsonSchema(t.input) : null,
    })),
  }),
);

adminApi.post("/tools/:name", async (c) => {
  const tool = TOOLS.find((t) => t.name === c.req.param("name"));
  if (!tool) return c.json({ error: "not_found" }, 404);
  const input = await body(c, v.object({ arguments: v.optional(v.record(v.string(), v.unknown()), {}) }));
  if (input instanceof Response) return input;
  let args: unknown = {};
  if (tool.input) {
    const parsed = v.safeParse(tool.input, input.arguments);
    if (!parsed.success) {
      return c.json({ error: "invalid_arguments", message: parsed.issues.map((i) => `${v.getDotPath(i) ?? "arguments"}: ${i.message}`).join("\n") }, 400);
    }
    args = parsed.output;
  }
  const scopes = [READ_SCOPE, WRITE_SCOPE];
  return c.json(await tool.call(args, { env: c.env, ctx: c.executionCtx, clientId: TOOL_RUNNER_CLIENT, scopes }));
});

// --- MCP connections (OAuth grants) ---

adminApi.get("/grants", async (c) => {
  const oauth = c.env.OAUTH_PROVIDER;
  const { items } = await oauth.listUserGrants(c.get("userId"), { limit: 100 });
  const grants = await Promise.all(
    items.map(async (g) => {
      const client = await oauth.lookupClient(g.clientId).catch(() => null);
      return {
        id: g.id,
        clientId: g.clientId,
        clientName: client?.clientName ?? null,
        scope: g.scope,
        createdAt: g.createdAt,
      };
    }),
  );
  return c.json({ items: grants.sort((a, b) => b.createdAt - a.createdAt) });
});

adminApi.delete("/grants/:id", async (c) => {
  await c.env.OAUTH_PROVIDER.revokeGrant(c.req.param("id"), c.get("userId"));
  return c.json({ ok: true });
});

type Indexable = Parameters<typeof indexMemories>[1][number] & { status: string };

async function syncIndex(env: Env, upserts: Indexable[], deletes: string[]): Promise<void> {
  try {
    await indexMemories(env, upserts.filter((m) => m.status === "active"));
    await unindexMemories(env, deletes);
  } catch (e) {
    console.error("vector index sync failed", e instanceof Error ? e.name : "unknown");
  }
}
