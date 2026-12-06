import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const MEMORY_TYPES = ["fact", "event", "instruction", "task"] as const;
export const MEMORY_STATUSES = ["active", "pending", "superseded", "deleted"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

// Original text passed to `remember` (the source of each memory)
export const messages = sqliteTable("messages", {
  id: text("id").primaryKey(), // first 128 bits of sha256(session_id|role|content), hex
  sessionId: text("session_id").notNull(), // e.g. "remember:<client_id>"
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  content: text("content").notNull(),
  ts: integer("ts").notNull(), // UTC epoch ms
});

export const memories = sqliteTable(
  "memories",
  {
    id: text("id").primaryKey(), // ULID
    type: text("type", { enum: MEMORY_TYPES }).notNull(),
    topicKey: text("topic_key"), // "category.subject.attribute"; fact and instruction only
    summary: text("summary").notNull(),
    content: text("content").notNull(),
    searchQueries: text("search_queries", { mode: "json" }).$type<string[]>().notNull(),
    eventAt: integer("event_at"), // UTC epoch ms; event only
    status: text("status", { enum: MEMORY_STATUSES }).notNull(),
    supersededBy: text("superseded_by"), // forward pointer to the newer version
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    source: text("source").notNull(), // MCP client ID or "admin"
    sourceMessageIds: text("source_message_ids", { mode: "json" }).$type<string[]>(),
    embeddingModel: text("embedding_model"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("memories_active_key")
      .on(t.topicKey)
      .where(sql`status = 'active' AND type IN ('fact', 'instruction')`),
    index("memories_status_type").on(t.status, t.type),
    index("memories_status_type_event_at").on(t.status, t.type, t.eventAt),
  ],
);

export type Memory = typeof memories.$inferSelect;
export type NewMemory = typeof memories.$inferInsert;
