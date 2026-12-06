import { describe, expect, it } from "vitest";
import type { ExtractedMemory } from "../worker/memory/extract";
import { ADMIN_SOURCE, approveMemory, getMemory, storeExtracted } from "../worker/memory/store";
import { createTestD1 } from "./helpers/d1";

const mem = (over: Partial<ExtractedMemory>): ExtractedMemory => ({
  type: "fact",
  topic_key: "tools.editor",
  summary: "Zed",
  content: "ユーザーは Zed を使っている。",
  search_queries: ["エディタは？"],
  event_at: null,
  ...over,
});

const envWithDb = () => ({ DB: createTestD1() }) as Env;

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
});
