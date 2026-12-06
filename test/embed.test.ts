import { describe, expect, it, vi } from "vitest";
import {
  EMBEDDING_MODEL,
  embeddingText,
  embedTexts,
  indexMemories,
  reindexAll,
  unindexMemories,
} from "../worker/memory/embed";
import type { ExtractedMemory } from "../worker/memory/extract";
import { ADMIN_SOURCE, forgetMemory, getMemories, storeExtracted } from "../worker/memory/store";
import { createTestD1 } from "./helpers/d1";

function createHarness(aiRunImpl?: (model: string, input: { text: string[]; truncate_inputs: boolean }) => Promise<unknown>) {
  const db = createTestD1();
  const aiRun = vi.fn(
    aiRunImpl ??
      (async (_model: string, input: { text: string[]; truncate_inputs: boolean }) => ({
        data: input.text.map((_, i) => [i, 0.5]),
      })),
  );
  const upsert = vi.fn<(_vectors: unknown[]) => Promise<unknown>>(async () => ({}));
  const deleteByIds = vi.fn<(_ids: string[]) => Promise<unknown>>(async () => ({}));
  const env = {
    DB: db,
    AI: { run: aiRun },
    VECTORIZE: { upsert, deleteByIds },
  } as unknown as Env;
  return { env, aiRun, upsert, deleteByIds };
}

const mem = (over: Partial<ExtractedMemory> = {}): ExtractedMemory => ({
  type: "fact",
  topic_key: null,
  summary: "S",
  content: "C",
  search_queries: [],
  event_at: null,
  ...over,
});

describe("embeddingText", () => {
  it("puts searchQueries before content separated by newlines", () => {
    expect(embeddingText({ content: "Zed を使っている", searchQueries: ["エディタは？", "IDE"] })).toBe(
      "エディタは？\nIDE\nZed を使っている",
    );
    expect(embeddingText({ content: "Zed を使っている", searchQueries: [] })).toBe("Zed を使っている");
  });
});

describe("embedTexts", () => {
  it("calls EMBEDDING_MODEL with truncate_inputs: true and returns vectors", async () => {
    const h = createHarness();
    const out = await embedTexts(h.env, ["hello", "world"]);
    expect(out).toEqual([
      [0, 0.5],
      [1, 0.5],
    ]);
    expect(h.aiRun).toHaveBeenCalledWith(EMBEDDING_MODEL, { text: ["hello", "world"], truncate_inputs: true });
  });

  it("throws when embedding data is missing or length mismatches", async () => {
    const missing = createHarness(async () => ({}));
    await expect(embedTexts(missing.env, ["a"])).rejects.toThrow("embedding model returned no vectors");

    const mismatch = createHarness(async () => ({ data: [[0.1]] }));
    await expect(embedTexts(mismatch.env, ["a", "b"])).rejects.toThrow("embedding model returned no vectors");
  });
});

describe("indexMemories", () => {
  it("skips tasks completely when no non-task items are present", async () => {
    const h = createHarness();
    const { saved } = await storeExtracted(h.env, [mem({ type: "task", summary: "T", content: "Task" })], {
      source: ADMIN_SOURCE,
      sourceMessageIds: [],
    });

    await indexMemories(h.env, saved);
    expect(h.aiRun).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("chunks >50 non-task memories into batches of 50, upserts vectors, and updates embeddingModel in D1", async () => {
    const h = createHarness();
    const items = [
      ...Array.from({ length: 55 }, (_, i) =>
        mem({ type: "event", summary: `E${i}`, content: `Event ${i}`, search_queries: [`Q${i}`] }),
      ),
      mem({ type: "task", summary: "Skip task", content: "Skip task" }),
    ];
    const { saved } = await storeExtracted(h.env, items, { source: ADMIN_SOURCE, sourceMessageIds: [] });

    await indexMemories(h.env, saved);

    expect(h.aiRun).toHaveBeenCalledTimes(2);
    expect((h.aiRun.mock.calls[0]?.[1] as { text: string[] }).text).toHaveLength(50);
    expect((h.aiRun.mock.calls[1]?.[1] as { text: string[] }).text).toHaveLength(5);

    expect(h.upsert).toHaveBeenCalledTimes(2);
    const batch1 = h.upsert.mock.calls[0]?.[0] as Array<{ id: string; values: number[]; metadata: unknown }>;
    const batch2 = h.upsert.mock.calls[1]?.[0] as Array<{ id: string; values: number[]; metadata: unknown }>;
    expect(batch1).toHaveLength(50);
    expect(batch2).toHaveLength(5);
    expect(batch1[0]).toEqual({
      id: saved[0]!.id,
      values: [0, 0.5],
      metadata: { type: "event", status: "active" },
    });

    const rows = await getMemories(h.env, saved.map((m) => m.id));
    for (const row of rows) {
      if (row.type === "task") expect(row.embeddingModel).toBeNull();
      else expect(row.embeddingModel).toBe(EMBEDDING_MODEL);
    }
  });
});

describe("unindexMemories", () => {
  it("is a no-op on empty arrays and chunks >50 IDs into batches of 50", async () => {
    const h = createHarness();
    await unindexMemories(h.env, []);
    expect(h.deleteByIds).not.toHaveBeenCalled();

    const ids = Array.from({ length: 55 }, (_, i) => `id-${i}`);
    await unindexMemories(h.env, ids);
    expect(h.deleteByIds).toHaveBeenCalledTimes(2);
    expect(h.deleteByIds.mock.calls[0]?.[0]).toEqual(ids.slice(0, 50));
    expect(h.deleteByIds.mock.calls[1]?.[0]).toEqual(ids.slice(50, 55));
  });
});

describe("reindexAll", () => {
  it("re-embeds only active non-task memories, updates embeddingModel, and returns count", async () => {
    const h = createHarness();
    const { saved } = await storeExtracted(
      h.env,
      [
        mem({ type: "fact", topic_key: "work.a", summary: "F1", content: "F1" }),
        mem({ type: "event", summary: "E1", content: "E1" }),
        mem({ type: "instruction", topic_key: "pref.a", summary: "I1", content: "I1" }),
        mem({ type: "task", summary: "T1", content: "T1" }),
        mem({ type: "fact", topic_key: "work.del", summary: "Del", content: "Del" }),
      ],
      { source: ADMIN_SOURCE, sourceMessageIds: [] },
    );
    // Supersede work.a, delete work.del, and leave one pending MCP instruction
    const newer = (
      await storeExtracted(h.env, [mem({ type: "fact", topic_key: "work.a", summary: "F2", content: "F2" })], {
        source: ADMIN_SOURCE,
        sourceMessageIds: [],
      })
    ).saved[0]!;
    const toDelete = saved.find((m) => m.topicKey === "work.del")!;
    await forgetMemory(h.env, toDelete.id);
    const pending = (
      await storeExtracted(h.env, [mem({ type: "instruction", topic_key: "pref.pending", summary: "P", content: "P" })], {
        source: "mcp",
        sourceMessageIds: ["m1"],
      })
    ).saved[0]!;

    const count = await reindexAll(h.env);
    expect(count).toBe(3); // E1, I1, F2 (excludes F1 superseded, T1 task, Del deleted, P pending)

    const allRows = await getMemories(h.env, [...saved.map((m) => m.id), newer.id, pending.id]);
    const e1 = saved.find((m) => m.summary === "E1")!;
    const i1 = saved.find((m) => m.summary === "I1")!;
    const activeNonTask = new Set([e1.id, i1.id, newer.id]);
    for (const row of allRows) {
      if (activeNonTask.has(row.id)) expect(row.embeddingModel).toBe(EMBEDDING_MODEL);
      else expect(row.embeddingModel).toBeNull();
    }
  });
});
