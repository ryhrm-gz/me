import { and, desc, eq, inArray, isNotNull, like, lt, sql, type SQL } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { memories, messages, type Memory, type MemoryStatus, type MemoryType, type NewMemory } from "../db/schema";
import { sha256Hex, ulid } from "../util";
import { formatTokyo, parseTokyoDateTime } from "./dates";
import type { ExtractedMemory } from "./extract";

export const db = (env: Env): DrizzleD1Database => drizzle(env.DB);

const KEYED_TYPES: MemoryType[] = ["fact", "instruction"];
const LIVE_STATUSES: MemoryStatus[] = ["active", "pending"];
export const ADMIN_SOURCE = "admin";

/** What an MCP client or the admin UI sees. Times are Tokyo dates for readability. */
export type MemoryView = {
  id: string;
  type: MemoryType;
  topic_key: string | null;
  summary: string;
  content: string;
  event_at: string | null;
  status: MemoryStatus;
  pinned: boolean;
  source: string;
  superseded_by: string | null;
  search_queries: string[];
  created_at: string;
  updated_at: string;
};

export function toView(m: Memory): MemoryView {
  return {
    id: m.id,
    type: m.type,
    topic_key: m.topicKey,
    summary: m.summary,
    content: m.content,
    event_at: m.eventAt == null ? null : formatTokyo(m.eventAt),
    status: m.status,
    pinned: m.pinned,
    source: m.source,
    superseded_by: m.supersededBy,
    search_queries: m.searchQueries,
    created_at: formatTokyo(m.createdAt),
    updated_at: formatTokyo(m.updatedAt),
  };
}

// --- Source messages ---

export async function messageId(sessionId: string, role: string, content: string): Promise<string> {
  return sha256Hex(`${sessionId}|${role}|${content}`, 16);
}

/**
 * Stores the original text (INSERT OR IGNORE). `processed` is true when at least one active or
 * pending memory still cites it. Deduplication is message-level by design: if a single message
 * produced multiple memories and one remains active/pending, repeating that exact text is still
 * treated as processed so unkeyed memories (such as events) are not duplicated.
 */
export async function saveMessage(env: Env, sessionId: string, content: string): Promise<{ id: string; processed: boolean }> {
  const id = await messageId(sessionId, "user", content);
  const result = await db(env)
    .insert(messages)
    .values({ id, sessionId, role: "user", content, ts: Date.now() })
    .onConflictDoNothing()
    .run();
  if (result.meta.changes > 0) return { id, processed: false };
  const cited = await db(env)
    .select({ id: memories.id })
    .from(memories)
    .where(and(inArray(memories.status, LIVE_STATUSES), like(memories.sourceMessageIds, `%"${id}"%`)))
    .limit(1);
  return { id, processed: cited.length > 0 };
}

// --- Reads ---

export async function activeTopicKeys(env: Env): Promise<string[]> {
  const rows = await db(env)
    .selectDistinct({ key: memories.topicKey })
    .from(memories)
    .where(and(eq(memories.status, "active"), isNotNull(memories.topicKey)))
    .orderBy(memories.topicKey);
  return rows.map((r) => r.key!).filter(Boolean);
}

export async function getMemory(env: Env, id: string): Promise<Memory | undefined> {
  const [row] = await db(env).select().from(memories).where(eq(memories.id, id));
  return row;
}

export async function getMemories(env: Env, ids: string[]): Promise<Memory[]> {
  if (ids.length === 0) return [];
  const out: Memory[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    out.push(...(await db(env).select().from(memories).where(inArray(memories.id, ids.slice(i, i + 50)))));
  }
  return out;
}

export type ListOptions = { type?: MemoryType; status?: MemoryStatus; cursor?: string; limit?: number };

/** Newest first. `cursor` is the last id of the previous page. */
export async function listMemories(env: Env, o: ListOptions): Promise<{ items: Memory[]; cursor: string | null }> {
  const limit = Math.min(Math.max(o.limit ?? 20, 1), 100);
  const where: SQL[] = [];
  if (o.type) where.push(eq(memories.type, o.type));
  if (o.status) where.push(eq(memories.status, o.status));
  if (o.cursor) where.push(lt(memories.id, o.cursor));
  const rows = await db(env)
    .select()
    .from(memories)
    .where(and(...where))
    .orderBy(desc(memories.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  return { items, cursor: rows.length > limit ? items[items.length - 1]!.id : null };
}

/** All versions linked to `id` through superseded_by, oldest first. */
export async function getHistory(env: Env, id: string): Promise<Memory[]> {
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE
       back(id, depth) AS (SELECT ?1, 0 UNION SELECT m.id, back.depth + 1 FROM memories m JOIN back ON m.superseded_by = back.id WHERE back.depth < 100),
       fwd(id, next, depth) AS (SELECT id, superseded_by, 0 FROM memories WHERE id = ?1 UNION SELECT m.id, m.superseded_by, fwd.depth + 1 FROM memories m JOIN fwd ON m.id = fwd.next WHERE fwd.depth < 100)
     SELECT id FROM back UNION SELECT id FROM fwd`,
  )
    .bind(id)
    .all<{ id: string }>();
  const rows = await getMemories(env, results.map((r) => r.id));
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

// --- Writes ---

export type StoreResult = {
  saved: Memory[];
  changes: string[]; // e.g. "tools.editor: エディタは VS Code → エディタは Zed"
  supersededIds: string[];
};

type StoreOptions = { source: string; sourceMessageIds: string[] };

/**
 * Saves extracted memories in one D1 batch. For a topic key that already has an active row,
 * the old row is marked superseded and points at the new one. Instructions from MCP clients,
 * as well as MCP updates that would replace an active instruction, are stored as pending
 * until approved in the admin UI.
 */
export async function storeExtracted(env: Env, items: ExtractedMemory[], o: StoreOptions): Promise<StoreResult> {
  const now = Date.now();
  const fromAdmin = o.source === ADMIN_SOURCE;

  // Within one call, a later statement about the same key wins
  const byKey = new Map<string, ExtractedMemory>();
  const unkeyed: ExtractedMemory[] = [];
  for (const item of items) {
    if (item.topic_key) byKey.set(item.topic_key, item);
    else unkeyed.push(item);
  }
  const deduped = [...unkeyed, ...byKey.values()];

  const keys = [...byKey.keys()];
  const current = keys.length
    ? await db(env)
        .select()
        .from(memories)
        .where(and(eq(memories.status, "active"), inArray(memories.topicKey, keys), inArray(memories.type, KEYED_TYPES)))
    : [];
  const currentByKey = new Map(current.map((m) => [m.topicKey!, m]));

  const statements: BatchItem<"sqlite">[] = [];
  const saved: Memory[] = [];
  const changes: string[] = [];
  const supersededIds: string[] = [];

  for (const item of deduped) {
    const old = item.topic_key ? currentByKey.get(item.topic_key) : undefined;
    if (old && old.type === item.type && old.summary === item.summary && old.content === item.content) continue; // nothing new

    const needsApproval = !fromAdmin && (item.type === "instruction" || old?.type === "instruction");
    const status: MemoryStatus = needsApproval ? "pending" : "active";
    const row: NewMemory & Memory = {
      id: ulid(now),
      type: item.type,
      topicKey: item.topic_key,
      summary: item.summary,
      content: item.content,
      searchQueries: item.search_queries,
      eventAt: parseTokyoDateTime(item.event_at),
      status,
      supersededBy: null,
      pinned: old?.pinned ?? false,
      source: o.source,
      sourceMessageIds: o.sourceMessageIds,
      embeddingModel: null,
      createdAt: now,
      updatedAt: now,
    };

    if (old && status === "active") {
      // Must run before the insert: the partial unique index allows one active row per key
      statements.push(
        db(env).update(memories).set({ status: "superseded", supersededBy: row.id, updatedAt: now }).where(eq(memories.id, old.id)),
      );
      supersededIds.push(old.id);
      changes.push(`${item.topic_key}: ${old.summary} → ${item.summary}`);
    } else if (old) {
      changes.push(`${item.topic_key}: ${old.summary} → ${item.summary} (pending approval)`);
    }
    statements.push(db(env).insert(memories).values(row));
    saved.push(row);
  }

  if (statements.length > 0) await db(env).batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return { saved, changes, supersededIds };
}

/** Activates a pending memory, superseding the active row with the same key. */
export async function approveMemory(env: Env, id: string): Promise<{ memory: Memory; supersededIds: string[] } | null> {
  const m = await getMemory(env, id);
  if (!m || m.status !== "pending") return null;
  const now = Date.now();
  const statements: BatchItem<"sqlite">[] = [];
  const supersededIds: string[] = [];
  if (m.topicKey && KEYED_TYPES.includes(m.type)) {
    const old = await db(env)
      .select({ id: memories.id })
      .from(memories)
      .where(and(eq(memories.status, "active"), eq(memories.topicKey, m.topicKey), inArray(memories.type, KEYED_TYPES)));
    for (const o of old) {
      statements.push(db(env).update(memories).set({ status: "superseded", supersededBy: m.id, updatedAt: now }).where(eq(memories.id, o.id)));
      supersededIds.push(o.id);
    }
  }
  statements.push(db(env).update(memories).set({ status: "active", updatedAt: now }).where(eq(memories.id, m.id)));
  await db(env).batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return { memory: { ...m, status: "active", updatedAt: now }, supersededIds };
}

/** Soft delete. Rows are never physically deleted. Returns false if there was nothing to delete. */
export async function forgetMemory(env: Env, id: string): Promise<boolean> {
  const result = await db(env)
    .update(memories)
    .set({ status: "deleted", updatedAt: Date.now() })
    .where(and(eq(memories.id, id), sql`${memories.status} != 'deleted'`))
    .run();
  return result.meta.changes > 0;
}

export type MemoryPatch = Partial<Pick<Memory, "summary" | "content" | "topicKey" | "searchQueries" | "eventAt" | "pinned">>;

export async function updateMemory(env: Env, id: string, patch: MemoryPatch): Promise<Memory | null> {
  const [row] = await db(env)
    .update(memories)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(memories.id, id))
    .returning();
  return row ?? null;
}

/** Adds a memory exactly as given (no LLM) with the admin source, superseding the active row with the same key. */
export async function createMemoryDirect(env: Env, item: ExtractedMemory): Promise<StoreResult> {
  return storeExtracted(env, [item], { source: ADMIN_SOURCE, sourceMessageIds: [] });
}

export function isUniqueViolation(e: unknown): boolean {
  return e instanceof Error && /UNIQUE constraint failed/i.test(`${e.message} ${(e.cause as Error | undefined)?.message ?? ""}`);
}
