import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { Memory } from "../worker/db/schema";
import { rankRows, rrf, searchMessagesText, searchTerms, splitTerms } from "../worker/memory/recall";

describe("rrf", () => {
  it("adds weighted reciprocal ranks", () => {
    const scores = rrf([
      { weight: 3, ids: ["a"] },
      { weight: 1, ids: ["b", "a"] },
    ]);
    expect(scores.get("a")).toBeCloseTo(3 / 61 + 1 / 62);
    expect(scores.get("b")).toBeCloseTo(1 / 61);
  });

  it("breaks ties by the most recent update", () => {
    const row = (id: string, updatedAt: number) => ({ id, updatedAt }) as Memory;
    const ranked = rankRows([row("old", 1), row("new", 2)], new Map([["old", 0.5], ["new", 0.5]]));
    expect(ranked.map((r) => r.memory.id)).toEqual(["new", "old"]);
  });
});

describe("search terms", () => {
  it("takes kanji, katakana and Latin runs from the query and skips hiragana", () => {
    expect(searchTerms("普段使っているエディタはVS Code？", null)).toEqual(["普段使", "エディタ", "VS", "Code"]);
  });

  it("puts analysis terms first and removes duplicates", () => {
    expect(searchTerms("エディタは？", { terms: ["editor", "エディタ"] })).toEqual(["editor", "エディタ"]);
  });

  it("sends 3+ character terms to FTS and shorter ones to LIKE", () => {
    expect(splitTerms(["エディタ", "OS", 'a"bc'])).toEqual({ fts: '"エディタ" OR "a""bc"', short: ["OS"] });
    expect(splitTerms(["車"])).toEqual({ fts: null, short: ["車"] });
  });
});

function createTestDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0000_memories.sql", "0001_memories_fts.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  const prepare = vi.fn((sql: string) => {
    const stmt = sqlite.prepare(sql);
    return {
      bind(...args: unknown[]) {
        return {
          all: async <T>() => ({ results: stmt.all(...(args as never[])) as T[] }),
        };
      },
    };
  });
  const env = { DB: { prepare } } as unknown as Env;
  const insertMessage = sqlite.prepare(
    "INSERT INTO messages (id, session_id, role, content, ts) VALUES (?, 'remember:c1', 'user', ?, ?)",
  );
  const insertMemory = sqlite.prepare(
    `INSERT INTO memories (id, type, topic_key, summary, content, search_queries, event_at, status, superseded_by, pinned, source, source_message_ids, embedding_model, created_at, updated_at)
     VALUES (?, 'fact', ?, 's', 'c', '[]', NULL, ?, NULL, 0, 'c1', ?, NULL, ?, ?)`,
  );
  return {
    env,
    prepare,
    addMessage(id: string, content: string, ts = 100) {
      insertMessage.run(id, content, ts);
    },
    addMemory(id: string, opts: { status?: string; sourceMessageIds?: string[] | null; updatedAt?: number; topicKey?: string | null } = {}) {
      const updatedAt = opts.updatedAt ?? 100;
      const sourceIds = opts.sourceMessageIds === undefined ? null : opts.sourceMessageIds === null ? null : JSON.stringify(opts.sourceMessageIds);
      insertMemory.run(id, opts.topicKey ?? null, opts.status ?? "active", sourceIds, updatedAt, updatedAt);
    },
  };
}

describe("searchMessagesText", () => {
  it("finds active memories via 1-2 character terms in source messages", async () => {
    const db = createTestDb();
    db.addMessage("msg-cat", "家で猫を飼っている", 100);
    db.addMessage("msg-car", "通勤は車を使っている", 200);
    db.addMessage("msg-go", "バックエンドはGoで書く", 300);
    db.addMessage("msg-os", "メインのOSはmacOSです", 400);
    db.addMemory("mem-cat", { sourceMessageIds: ["msg-cat"], topicKey: "life.pet" });
    db.addMemory("mem-car", { sourceMessageIds: ["msg-car"], topicKey: "life.commute" });
    db.addMemory("mem-go", { sourceMessageIds: ["msg-go"], topicKey: "skills.lang" });
    db.addMemory("mem-os", { sourceMessageIds: ["msg-os"], topicKey: "tools.os" });

    expect(await searchMessagesText(db.env, ["猫"])).toEqual(["mem-cat"]);
    expect(await searchMessagesText(db.env, ["車"])).toEqual(["mem-car"]);
    expect(await searchMessagesText(db.env, ["go"])).toEqual(["mem-go"]);
    expect(await searchMessagesText(db.env, ["OS"])).toEqual(["mem-os"]);
  });

  it("excludes non-active memories and handles null or empty source_message_ids", async () => {
    const db = createTestDb();
    db.addMessage("msg-1", "猫が好き", 100);
    db.addMemory("mem-active", { status: "active", sourceMessageIds: ["msg-1"], topicKey: "life.pet" });
    db.addMemory("mem-deleted", { status: "deleted", sourceMessageIds: ["msg-1"] });
    db.addMemory("mem-superseded", { status: "superseded", sourceMessageIds: ["msg-1"] });
    db.addMemory("mem-pending", { status: "pending", sourceMessageIds: ["msg-1"] });
    db.addMemory("mem-null", { status: "active", sourceMessageIds: null });
    db.addMemory("mem-empty", { status: "active", sourceMessageIds: [] });

    expect(await searchMessagesText(db.env, ["猫"])).toEqual(["mem-active"]);
  });

  it("ranks messages matching more short terms first, then by message ts and memory updated_at", async () => {
    const db = createTestDb();
    db.addMessage("msg-both", "去年トヨタの車を買った", 100);
    db.addMemory("mem-both", { sourceMessageIds: ["msg-both"], updatedAt: 100 });

    // Add 10 newer single-term hits to ensure the 2-term hit is not crowded out of the message hit limit
    for (let i = 1; i <= 10; i++) {
      const mid = `msg-buy-${i}`;
      db.addMessage(mid, `コーヒーを買った ${i}`, 1000 + i);
      db.addMemory(`mem-buy-${i}`, { sourceMessageIds: [mid], updatedAt: 1000 + i });
    }
    // Same single-term message cited by two memories with different updated_at
    db.addMessage("msg-tie", "本を買った", 5000);
    db.addMemory("mem-tie-old", { sourceMessageIds: ["msg-tie"], updatedAt: 10 });
    db.addMemory("mem-tie-new", { sourceMessageIds: ["msg-tie"], updatedAt: 200 });

    const ids = await searchMessagesText(db.env, ["車", "買"]);
    expect(ids[0]).toBe("mem-both");
    expect(ids.slice(1, 3)).toEqual(["mem-tie-new", "mem-tie-old"]);
    expect(ids).toHaveLength(11);
  });

  it("combines FTS and LIKE results with FTS ranked first and removes duplicate memory IDs", async () => {
    const db = createTestDb();
    db.addMessage("msg-both-routes", "普段のエディタはVS Codeで、OSはmacOSです", 100);
    db.addMessage("msg-fts-only", "開発用エディタとしてZedも使う", 200);
    db.addMessage("msg-short-1", "Linuxは良いOSだ", 300);
    db.addMessage("msg-short-2", "Windowsも別のOSだ", 400);

    db.addMemory("mem-both", { sourceMessageIds: ["msg-both-routes"], updatedAt: 100 });
    db.addMemory("mem-fts", { sourceMessageIds: ["msg-fts-only"], updatedAt: 200 });
    db.addMemory("mem-short", { sourceMessageIds: ["msg-short-1", "msg-short-2"], updatedAt: 300 });

    const ids = await searchMessagesText(db.env, ["エディタ", "OS"]);
    expect(ids).toEqual(["mem-fts", "mem-both", "mem-short"]);
  });

  it("escapes LIKE wildcards in short terms", async () => {
    const db = createTestDb();
    db.addMessage("m-pct-literal", "進捗は5%です", 100);
    db.addMessage("m-pct-other", "進捗は50です", 200);
    db.addMessage("m-under-literal", "変数a_bを使う", 300);
    db.addMessage("m-under-other", "変数axbを使う", 400);
    db.addMessage("m-slash-literal", "パスはa\\bです", 500);
    db.addMessage("m-slash-other", "パスはabです", 600);

    db.addMemory("mem-pct-literal", { sourceMessageIds: ["m-pct-literal"] });
    db.addMemory("mem-pct-other", { sourceMessageIds: ["m-pct-other"] });
    db.addMemory("mem-under-literal", { sourceMessageIds: ["m-under-literal"] });
    db.addMemory("mem-under-other", { sourceMessageIds: ["m-under-other"] });
    db.addMemory("mem-slash-literal", { sourceMessageIds: ["m-slash-literal"] });
    db.addMemory("mem-slash-other", { sourceMessageIds: ["m-slash-other"] });

    expect(await searchMessagesText(db.env, ["5%"])).toEqual(["mem-pct-literal"]);
    expect(await searchMessagesText(db.env, ["a_"])).toEqual(["mem-under-literal"]);
    expect(await searchMessagesText(db.env, ["a\\"])).toEqual(["mem-slash-literal"]);
  });

  it("returns an empty array without querying D1 when terms is empty", async () => {
    const db = createTestDb();
    expect(await searchMessagesText(db.env, [])).toEqual([]);
    expect(db.prepare).not.toHaveBeenCalled();
  });
});
