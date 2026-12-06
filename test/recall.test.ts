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

  it("drops 1-2 character English stopwords while keeping uppercase IT/US acronyms", () => {
    expect(searchTerms("What is my OS?", null)).toEqual(["What", "OS"]);
    expect(searchTerms("IT企業でI like it", null)).toEqual(["IT", "企業", "like"]);
    expect(splitTerms(["is", "my", "OS"])).toEqual({ fts: null, short: ["OS"] });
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
      const sourceIds = opts.sourceMessageIds != null ? JSON.stringify(opts.sourceMessageIds) : null;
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
    expect(ids).toHaveLength(13);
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
    expect(ids).toHaveLength(3);
    expect(ids.slice(0, 2).sort()).toEqual(["mem-both", "mem-fts"]);
    expect(ids[2]).toBe("mem-short");
  });

  it("does not let newer uncited or non-active messages crowd out older active hits", async () => {
    const db = createTestDb();
    db.addMessage("msg-old", "車を買ったしエディタも変えた", 10);
    db.addMemory("mem-old", { sourceMessageIds: ["msg-old"], updatedAt: 10 });

    for (let i = 1; i <= 12; i++) {
      const mid = `msg-noise-${i}`;
      db.addMessage(mid, `車とエディタの話 ${i}`, 100 + i);
      if (i <= 4) db.addMemory(`mem-del-${i}`, { status: "deleted", sourceMessageIds: [mid], updatedAt: 100 + i });
      else if (i <= 8) db.addMemory(`mem-sup-${i}`, { status: "superseded", sourceMessageIds: [mid], updatedAt: 100 + i });
      else if (i <= 10) db.addMemory(`mem-pend-${i}`, { status: "pending", sourceMessageIds: [mid], updatedAt: 100 + i });
      // i = 11..12: uncited by any memory
    }

    expect(await searchMessagesText(db.env, ["車"])).toEqual(["mem-old"]);
    expect(await searchMessagesText(db.env, ["エディタ"])).toEqual(["mem-old"]);
  });

  it("enforces ASCII word boundaries and stopword filtering on short English terms", async () => {
    const db = createTestDb();
    db.addMessage("m-noise-1", "Good morning, this is my mostly casual note", 100);
    db.addMessage("m-noise-2", "3 years ago", 200);
    db.addMessage("m-noise-3", "Google Cloud", 300);
    db.addMessage("m-go-ja-1", "バックエンドはGoで書く", 400);
    db.addMessage("m-go-ja-2", "Go言語", 500);
    db.addMessage("m-go-en", "I use Go.", 600);
    db.addMessage("m-os", "メインのOSはLinux", 700);

    db.addMemory("mem-noise-1", { sourceMessageIds: ["m-noise-1"] });
    db.addMemory("mem-noise-2", { sourceMessageIds: ["m-noise-2"] });
    db.addMemory("mem-noise-3", { sourceMessageIds: ["m-noise-3"] });
    db.addMemory("mem-go-ja-1", { sourceMessageIds: ["m-go-ja-1"] });
    db.addMemory("mem-go-ja-2", { sourceMessageIds: ["m-go-ja-2"] });
    db.addMemory("mem-go-en", { sourceMessageIds: ["m-go-en"] });
    db.addMemory("mem-os", { sourceMessageIds: ["m-os"] });

    expect(await searchMessagesText(db.env, ["go"])).toEqual(["mem-go-en", "mem-go-ja-2", "mem-go-ja-1"]);
    expect(await searchMessagesText(db.env, ["is", "my", "OS"])).toEqual(["mem-os"]);
    expect(await searchMessagesText(db.env, ["is", "my"])).toEqual([]);
    expect(db.prepare).toHaveBeenCalledTimes(2);
  });

  it("escapes LIKE and GLOB wildcards in short terms", async () => {
    const db = createTestDb();
    db.addMessage("m-pct-literal", "進捗は5%です", 100);
    db.addMessage("m-pct-other", "進捗は50です", 200);
    db.addMessage("m-like-under-literal", "番号5_1を使う", 250);
    db.addMessage("m-like-under-other", "番号5x1を使う", 260);
    db.addMessage("m-like-slash-literal", "値5\\1です", 270);
    db.addMessage("m-like-slash-other", "値51です", 280);
    db.addMessage("m-under-literal", "変数a_bを使う", 300);
    db.addMessage("m-under-other", "変数axbを使う", 400);
    db.addMessage("m-slash-literal", "パスはa\\bです", 500);
    db.addMessage("m-slash-other", "パスはabです", 600);
    db.addMessage("m-star-literal", "演算a*bを使う", 700);
    db.addMessage("m-star-other", "演算axbを使う", 800);
    db.addMessage("m-qmark-literal", "記号a?bを使う", 900);
    db.addMessage("m-qmark-other", "記号axbを使う", 1000);
    db.addMessage("m-bracket-literal", "配列a[0]を使う", 1100);
    db.addMessage("m-bracket-other", "配列ax0を使う", 1200);

    db.addMemory("mem-pct-literal", { sourceMessageIds: ["m-pct-literal"] });
    db.addMemory("mem-pct-other", { sourceMessageIds: ["m-pct-other"] });
    db.addMemory("mem-like-under-literal", { sourceMessageIds: ["m-like-under-literal"] });
    db.addMemory("mem-like-under-other", { sourceMessageIds: ["m-like-under-other"] });
    db.addMemory("mem-like-slash-literal", { sourceMessageIds: ["m-like-slash-literal"] });
    db.addMemory("mem-like-slash-other", { sourceMessageIds: ["m-like-slash-other"] });
    db.addMemory("mem-under-literal", { sourceMessageIds: ["m-under-literal"] });
    db.addMemory("mem-under-other", { sourceMessageIds: ["m-under-other"] });
    db.addMemory("mem-slash-literal", { sourceMessageIds: ["m-slash-literal"] });
    db.addMemory("mem-slash-other", { sourceMessageIds: ["m-slash-other"] });
    db.addMemory("mem-star-literal", { sourceMessageIds: ["m-star-literal"] });
    db.addMemory("mem-star-other", { sourceMessageIds: ["m-star-other"] });
    db.addMemory("mem-qmark-literal", { sourceMessageIds: ["m-qmark-literal"] });
    db.addMemory("mem-qmark-other", { sourceMessageIds: ["m-qmark-other"] });
    db.addMemory("mem-bracket-literal", { sourceMessageIds: ["m-bracket-literal"] });
    db.addMemory("mem-bracket-other", { sourceMessageIds: ["m-bracket-other"] });

    expect(await searchMessagesText(db.env, ["5%"])).toEqual(["mem-pct-literal"]);
    expect(await searchMessagesText(db.env, ["5_"])).toEqual(["mem-like-under-literal"]);
    expect(await searchMessagesText(db.env, ["5\\"])).toEqual(["mem-like-slash-literal"]);
    expect(await searchMessagesText(db.env, ["a_"])).toEqual(["mem-under-literal"]);
    expect(await searchMessagesText(db.env, ["a\\"])).toEqual(["mem-slash-literal"]);
    expect(await searchMessagesText(db.env, ["a*"])).toEqual(["mem-star-literal"]);
    expect(await searchMessagesText(db.env, ["a?"])).toEqual(["mem-qmark-literal"]);
    expect(await searchMessagesText(db.env, ["a["])).toEqual(["mem-bracket-literal"]);
  });

  it("keeps surviving results on partial query failure and throws if all sub-queries fail", async () => {
    const db = createTestDb();
    db.addMessage("m-fts", "普段のエディタはZed", 100);
    db.addMessage("m-short", "電車で通勤", 200);
    db.addMemory("mem-fts", { sourceMessageIds: ["m-fts"] });
    db.addMemory("mem-short", { sourceMessageIds: ["m-short"] });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failWhere = (predicate: (sql: string) => boolean) =>
        ({
          DB: {
            prepare(sql: string) {
              const stmt = db.env.DB.prepare(sql);
              return {
                bind(...args: unknown[]) {
                  const bound = stmt.bind(...args);
                  return {
                    all: async <T>() => {
                      if (predicate(sql)) throw new Error("D1 timeout");
                      return bound.all<T>();
                    },
                  };
                },
              };
            },
          },
        }) as unknown as Env;

      expect(await searchMessagesText(failWhere((sql) => sql.includes("messages_fts")), ["エディタ", "車"])).toEqual(["mem-short"]);
      expect(await searchMessagesText(failWhere((sql) => sql.includes("scored AS MATERIALIZED")), ["エディタ", "車"])).toEqual(["mem-fts"]);
      await expect(searchMessagesText(failWhere(() => true), ["エディタ", "車"])).rejects.toThrow("D1 timeout");
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("deduplicates multi-citation memories before LIMIT and caps combined FTS + short results to 20", async () => {
    const db1 = createTestDb();
    const multiMsgIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const mid = `m-multi-${i}`;
      multiMsgIds.push(mid);
      db1.addMessage(mid, `車 ${i}`, 1000 + i);
    }
    db1.addMemory("mem-multi", { sourceMessageIds: multiMsgIds, updatedAt: 1000 });
    for (let i = 1; i <= 20; i++) {
      const mid = `m-single-${i}`;
      db1.addMessage(mid, `車 ${i}`, 100 + i);
      db1.addMemory(`mem-single-${String(i).padStart(2, "0")}`, { sourceMessageIds: [mid], updatedAt: 100 + i });
    }
    const deduped = await searchMessagesText(db1.env, ["車"]);
    expect(deduped).toHaveLength(20);
    expect(deduped[0]).toBe("mem-multi");
    expect(new Set(deduped).size).toBe(20);

    const db2 = createTestDb();
    for (let i = 1; i <= 10; i++) {
      const ftsMid = `m-fts-${i}`;
      db2.addMessage(ftsMid, `エディタ ${i}`, 500 + i);
      db2.addMemory(`mem-fts-${String(i).padStart(2, "0")}`, { sourceMessageIds: [ftsMid], updatedAt: 500 + i });
    }
    for (let i = 11; i <= 15; i++) {
      db2.addMemory(`mem-fts-${i}`, { sourceMessageIds: ["m-fts-1"], updatedAt: 500 + i });
    }
    for (let i = 1; i <= 15; i++) {
      const shortMid = `m-short-${i}`;
      db2.addMessage(shortMid, `車 ${i}`, 100 + i);
      db2.addMemory(`mem-short-${String(i).padStart(2, "0")}`, { sourceMessageIds: [shortMid], updatedAt: 100 + i });
    }
    const capped = await searchMessagesText(db2.env, ["エディタ", "車"]);
    expect(capped).toHaveLength(20);
    expect(capped.slice(0, 15).every((id) => id.startsWith("mem-fts-"))).toBe(true);
    expect(capped.slice(15).every((id) => id.startsWith("mem-short-"))).toBe(true);
  });

  it("returns an empty array without querying D1 when terms is empty", async () => {
    const db = createTestDb();
    expect(await searchMessagesText(db.env, [])).toEqual([]);
    expect(db.prepare).not.toHaveBeenCalled();
  });
});
