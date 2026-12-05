import { and, eq, inArray, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { memories, type Memory } from "../db/schema";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3"; // 1024 dimensions, multilingual
const BATCH_SIZE = 50;

type Embeddable = Pick<Memory, "id" | "type" | "content" | "searchQueries">;

/** Search queries go first so that question-shaped recall queries land near the memory. */
export function embeddingText(m: Pick<Memory, "content" | "searchQueries">): string {
  return [...m.searchQueries, m.content].join("\n");
}

/** Embeds up to BATCH_SIZE texts in one call. */
export async function embedTexts(env: Env, texts: string[]): Promise<number[][]> {
  const out = await env.AI.run(EMBEDDING_MODEL, { text: texts, truncate_inputs: true });
  const data = "data" in out ? out.data : undefined;
  if (!data || data.length !== texts.length) throw new Error("embedding model returned no vectors");
  return data;
}

/** Embeds active memories into Vectorize (tasks are not vectorized) and records the model used. */
export async function indexMemories(env: Env, items: Embeddable[]): Promise<void> {
  const targets = items.filter((m) => m.type !== "task");
  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    const chunk = targets.slice(i, i + BATCH_SIZE);
    const vectors = await embedTexts(env, chunk.map(embeddingText));
    await env.VECTORIZE.upsert(
      chunk.map((m, j) => ({ id: m.id, values: vectors[j]!, metadata: { type: m.type, status: "active" } })),
    );
    await drizzle(env.DB)
      .update(memories)
      .set({ embeddingModel: EMBEDDING_MODEL })
      .where(inArray(memories.id, chunk.map((m) => m.id)));
  }
}

export async function unindexMemories(env: Env, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += BATCH_SIZE) await env.VECTORIZE.deleteByIds(ids.slice(i, i + BATCH_SIZE));
}

/** Re-embeds every active memory, e.g. after changing the embedding model. Returns the count. */
export async function reindexAll(env: Env): Promise<number> {
  const rows = await drizzle(env.DB)
    .select({ id: memories.id, type: memories.type, content: memories.content, searchQueries: memories.searchQueries })
    .from(memories)
    .where(and(eq(memories.status, "active"), ne(memories.type, "task")));
  await indexMemories(env, rows);
  return rows.length;
}
