import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { Memory, MemoryStatus, MemoryType } from "../worker/db/schema";
import { parseTokyoDateTime } from "../worker/memory/dates";
import { DECISION_MODEL, type DecisionScoreQuestion } from "../worker/memory/llm";
import { buildDateRangeQuery, dateRangeWeight, rankRows, recall, rrf, searchMessagesText, searchTerms, splitTerms, WEIGHTS } from "../worker/memory/recall";
import { RERANK_CANDIDATE_LIMIT } from "../worker/memory/rerank";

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

function createMessagesTestDb() {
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
    const db = createMessagesTestDb();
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
    const db = createMessagesTestDb();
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
    const db = createMessagesTestDb();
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
    const db = createMessagesTestDb();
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
    const db = createMessagesTestDb();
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

  it("returns only the active memory when deleted and active memories cite the same message", async () => {
    const db = createMessagesTestDb();
    db.addMessage("msg-reused", "去年トヨタの車を買ったしエディタも変えた", 100);
    db.addMemory("mem-deleted", { status: "deleted", sourceMessageIds: ["msg-reused"], updatedAt: 100 });
    db.addMemory("mem-active", { status: "active", sourceMessageIds: ["msg-reused"], updatedAt: 200 });

    expect(await searchMessagesText(db.env, ["エディタ"])).toEqual(["mem-active"]);
    expect(await searchMessagesText(db.env, ["車"])).toEqual(["mem-active"]);
  });

  it("enforces ASCII word boundaries and stopword filtering on short English terms", async () => {
    const db = createMessagesTestDb();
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
    const db = createMessagesTestDb();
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
    const db = createMessagesTestDb();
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
    const db1 = createMessagesTestDb();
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

    const db2 = createMessagesTestDb();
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
    const db = createMessagesTestDb();
    expect(await searchMessagesText(db.env, [])).toEqual([]);
    expect(db.prepare).not.toHaveBeenCalled();
  });
});

describe("date range weighting and query builder", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("scales dateRange weight down as the covered span grows", () => {
    expect(dateRangeWeight([])).toBe(0);
    expect(dateRangeWeight([[0, DAY]])).toBe(WEIGHTS.dateRange.day);
    expect(dateRangeWeight([[0, 2 * DAY]])).toBe(WEIGHTS.dateRange.week);
    expect(dateRangeWeight([[0, 7 * DAY]])).toBe(WEIGHTS.dateRange.week);
    expect(dateRangeWeight([[0, 30 * DAY]])).toBe(WEIGHTS.dateRange.month);
    expect(dateRangeWeight([[0, 35 * DAY]])).toBe(WEIGHTS.dateRange.month);
    expect(dateRangeWeight([[0, 365 * DAY]])).toBe(WEIGHTS.dateRange.broad);
  });

  it("keeps the latest 10 date ranges when exceeding MAX_DATE_RANGES", () => {
    expect(buildDateRangeQuery([])).toBeNull();
    const twelve: [number, number][] = Array.from({ length: 12 }, (_, i) => [i * 10, i * 10 + 5]);
    const q = buildDateRangeQuery(twelve)!;
    // Expect ranges 2..11 (latest 10) plus LIMIT
    expect(q.params).toHaveLength(21);
    expect(q.params[0]).toBe(20);
    expect(q.params[19]).toBe(115);
    expect(q.params[20]).toBe(20);
  });
});

function createRecallTestDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["migrations/0000_memories.sql", "migrations/0001_memories_fts.sql", "migrations/0002_memories_event_at.sql"]) {
    const sql = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      if (stmt.trim()) sqlite.exec(stmt);
    }
  }

  const DB = {
    prepare(query: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          params = args;
          return stmt;
        },
        async all() {
          return { results: sqlite.prepare(query).all(...(params as never[])), success: true, meta: {} };
        },
        async raw() {
          const rows = sqlite.prepare(query).all(...(params as never[])) as Record<string, unknown>[];
          return rows.map((r) => Object.values(r));
        },
        async first() {
          return sqlite.prepare(query).get(...(params as never[])) ?? null;
        },
        async run() {
          const res = sqlite.prepare(query).run(...(params as never[]));
          return { success: true, meta: { changes: Number(res.changes) } };
        },
      };
      return stmt;
    },
  };

  return { sqlite, DB };
}

type SeedMemory = {
  id: string;
  type?: MemoryType;
  topicKey?: string | null;
  summary: string;
  content?: string;
  searchQueries?: string[];
  eventAt?: string | null;
  status?: MemoryStatus;
  updatedAt?: number;
};

function insertMemory(sqlite: DatabaseSync, m: SeedMemory) {
  const eventAtMs = m.eventAt ? parseTokyoDateTime(m.eventAt) : null;
  const updatedAt = m.updatedAt ?? 1000;
  sqlite
    .prepare(
      `INSERT INTO memories (id, type, topic_key, summary, content, search_queries, event_at, status, pinned, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'admin', ?, ?)`,
    )
    .run(
      m.id,
      m.type ?? "event",
      m.topicKey ?? null,
      m.summary,
      m.content ?? m.summary,
      JSON.stringify(m.searchQueries ?? []),
      eventAtMs,
      m.status ?? "active",
      updatedAt,
      updatedAt,
    );
}

type AnalyzePayload = { today: string; date_facts?: string[]; existing_topic_keys: string[]; question: string };
type RerankMemoryEntry = {
  type: MemoryType;
  topic_key?: string;
  summary: string;
  content: string;
  event_at?: string;
  in_date_range?: boolean;
};
type RerankPayload = {
  today: string;
  date_facts?: string[];
  question: string;
  memories: Record<string, RerankMemoryEntry>;
};

function mockEnv(
  DB: unknown,
  opts: {
    analyze?: (payload: AnalyzePayload) => { topic_keys: string[]; terms: string[]; hyde: string } | null;
    rerank?: (payload: RerankPayload, questions: Record<string, DecisionScoreQuestion>) => Record<string, number> | null;
    vectorSearch?: (text: string) => string[];
    embedded?: string[];
  } = {},
) {
  const embedded = opts.embedded ?? [];
  const AI = {
    async run(
      model: string,
      input: {
        messages?: { role: string; content: string }[];
        text?: string[];
        input?: string;
        questions?: Record<string, DecisionScoreQuestion>;
      },
    ) {
      if (model === "@cf/baai/bge-m3") {
        const texts = input.text ?? [];
        const data = texts.map((t) => {
          const idx = embedded.length;
          embedded.push(t);
          return [idx];
        });
        return { data };
      }
      if (model === DECISION_MODEL) {
        if (!opts.rerank) throw new Error("rerank disabled");
        const payload = JSON.parse(input.input ?? "{}") as RerankPayload;
        const questions = input.questions ?? {};
        const scores = opts.rerank(payload, questions);
        if (!scores) throw new Error("rerank failed");
        const answers: Record<string, unknown> = {};
        for (const key of Object.keys(questions)) {
          answers[key] = {
            type: "score",
            score: scores[key] ?? 0,
            probabilities: {},
            legend: {},
            confidence: 0.9,
          };
        }
        return { answers };
      }
      if (!opts.analyze) throw new Error("analyze disabled");
      const userMsg = input.messages?.find((m) => m.role === "user")?.content ?? "{}";
      const out = opts.analyze(JSON.parse(userMsg) as AnalyzePayload);
      if (!out) throw new Error("analyze failed");
      return { response: out };
    },
  };
  const VECTORIZE = {
    async query(vector: number[]) {
      const text = embedded[vector[0] ?? -1] ?? "";
      return { matches: (opts.vectorSearch?.(text) ?? []).map((id) => ({ id, score: 0.9 })) };
    },
  };
  return { DB, AI, VECTORIZE, AI_GATEWAY_ID: "gw" } as unknown as Env;
}

describe("recall with resolved relative dates", () => {
  const REF = "2026-12-05"; // Saturday; 先週 = 2026-11-23〜2026-11-29

  it("retrieves matching active events across the resolved range even without keyword or vector hits", async () => {
    const { sqlite, DB } = createRecallTestDb();
    insertMemory(sqlite, { id: "e_start", summary: "月曜の朝", eventAt: "2026-11-23", updatedAt: 10 });
    insertMemory(sqlite, { id: "e_mid", summary: "高尾山に登った", eventAt: "2026-11-27T14:00", updatedAt: 20 });
    insertMemory(sqlite, { id: "e_end_late", summary: "日曜夜の買い物", eventAt: "2026-11-29T23:30", updatedAt: 30 });
    insertMemory(sqlite, { id: "e_same_day_newer", summary: "月曜の更新済みイベント", eventAt: "2026-11-23", updatedAt: 99 });
    // Out of range, null date, non-active, or non-event rows must not appear
    insertMemory(sqlite, { id: "e_before", summary: "前の日曜", eventAt: "2026-11-22T23:59" });
    insertMemory(sqlite, { id: "e_after", summary: "次の月曜", eventAt: "2026-11-30" });
    insertMemory(sqlite, { id: "e_null", summary: "日付不明イベント", eventAt: null });
    insertMemory(sqlite, { id: "e_pending", summary: "未承認イベント", eventAt: "2026-11-25", status: "pending" });
    insertMemory(sqlite, { id: "e_deleted", summary: "削除済みイベント", eventAt: "2026-11-25", status: "deleted" });
    insertMemory(sqlite, { id: "e_superseded", summary: "旧イベント", eventAt: "2026-11-25", status: "superseded" });
    insertMemory(sqlite, { id: "f_in_range", type: "fact", topicKey: "work.role", summary: "エンジニア", eventAt: "2026-11-25" });
    insertMemory(sqlite, { id: "t_in_range", type: "task", summary: "確定申告", eventAt: "2026-11-25" });
    insertMemory(sqlite, { id: "i_in_range", type: "instruction", topicKey: "pref.tone", summary: "簡潔に", eventAt: "2026-11-25" });

    const res = await recall(mockEnv(DB), "先週なにした？", { referenceDate: REF });
    expect(res.reference_date).toBe(REF);
    expect(res.date_facts).toEqual(["先週 = 2026-11-23〜2026-11-29"]);
    expect(res.results.map((r) => r.id)).toEqual(["e_end_late", "e_mid", "e_same_day_newer", "e_start"]);
  });

  it("combines multiple disjoint relative date ranges in one query", async () => {
    const { sqlite, DB } = createRecallTestDb();
    insertMemory(sqlite, { id: "e_fri", summary: "金曜のランチ", eventAt: "2026-11-27T12:00" });
    insertMemory(sqlite, { id: "e_yesterday", summary: "昨日の映画", eventAt: "2026-12-04T20:00" });
    insertMemory(sqlite, { id: "e_between", summary: "火曜の会議", eventAt: "2026-12-01T10:00" });

    const res = await recall(mockEnv(DB), "昨日と先週の金曜なにした？", { referenceDate: REF });
    expect(res.date_facts).toEqual(["昨日 = 2026-12-04", "先週の金曜 = 2026-11-27"]);
    expect(res.results.map((r) => r.id)).toEqual(["e_yesterday", "e_fri"]);
  });

  it("passes date_facts to analyze only when relative dates are resolved", async () => {
    const { DB } = createRecallTestDb();
    const seenPayloads: AnalyzePayload[] = [];
    const env = mockEnv(DB, {
      analyze: (payload) => {
        seenPayloads.push(payload);
        return { topic_keys: [], terms: [], hyde: "" };
      },
    });

    await recall(env, "先週なにした？", { referenceDate: REF });
    await recall(env, "どのエディタを使ってる？", { referenceDate: REF });

    expect(seenPayloads[0]?.date_facts).toEqual(["先週 = 2026-11-23〜2026-11-29"]);
    expect("date_facts" in seenPayloads[1]!).toBe(false);
  });

  it("combines dateRange and other RRF routes cleanly", async () => {
    const { sqlite, DB } = createRecallTestDb();
    // "先月行ったラーメン屋": event in last month + FTS match should beat both date-only and FTS-only events
    insertMemory(sqlite, { id: "e_last_month_other", summary: "渋谷で買い物", eventAt: "2026-11-20" });
    insertMemory(sqlite, { id: "e_last_month_ramen", summary: "新宿のラーメン屋に行った", eventAt: "2026-11-10" });
    insertMemory(sqlite, { id: "e_oct_ramen", summary: "横浜のラーメン屋に行った", eventAt: "2026-10-15" });
    // "今日使っているエディタは？": fact with key + FTS should beat an unrelated event today
    insertMemory(sqlite, { id: "f_editor", type: "fact", topicKey: "tools.editor", summary: "エディタは Zed を使っている" });
    insertMemory(sqlite, { id: "e_today_unrelated", summary: "近所を散歩した", eventAt: "2026-12-05T10:00" });

    const env = mockEnv(DB, {
      analyze: ({ question }) =>
        question.includes("エディタ")
          ? { topic_keys: ["tools.editor"], terms: ["エディタ"], hyde: "" }
          : { topic_keys: [], terms: ["ラーメン屋"], hyde: "" },
    });

    const ramenRes = await recall(env, "先月行ったラーメン屋", { referenceDate: REF });
    expect(ramenRes.results.map((r) => r.id)).toEqual(["e_last_month_ramen", "e_oct_ramen", "e_last_month_other"]);

    const editorRes = await recall(env, "今日使っているエディタは？", { referenceDate: REF });
    expect(editorRes.results[0]?.id).toBe("f_editor");
  });

  it("does not let broad year-range events crowd out a single-route HyDE/vector hit", async () => {
    const { sqlite, DB } = createRecallTestDb();
    for (let day = 1; day <= 20; day++) {
      insertMemory(sqlite, {
        id: `e_dec_${day}`,
        summary: `12月の雑記 ${day}`,
        eventAt: `2025-12-${String(day).padStart(2, "0")}`,
      });
    }
    // Older event in the same year, outside the top 20 dateRange window, matched only by HyDE vector
    insertMemory(sqlite, { id: "e_birthday", summary: "家族でお祝いした", eventAt: "2025-03-10" });

    const embedded: string[] = [];
    const hydeSentence = "ユーザーは 2025-03-10 の誕生日に家族とお祝いした。";
    const env = mockEnv(DB, {
      embedded,
      analyze: () => ({ topic_keys: [], terms: [], hyde: hydeSentence }),
      vectorSearch: (text) => (text === hydeSentence ? ["e_birthday"] : []),
    });

    const res = await recall(env, "去年の誕生日に何した？", { referenceDate: REF });
    expect(res.date_facts).toEqual(["去年 = 2025-01-01〜2025-12-31"]);
    expect(embedded).toEqual(["去年の誕生日に何した？", hydeSentence]);
    expect(res.results[0]?.id).toBe("e_birthday");
    expect(res.results).toHaveLength(10);
  });

  it("falls back cleanly when the date_range route fails", async () => {
    const { sqlite, DB } = createRecallTestDb();
    insertMemory(sqlite, { id: "e_last_month_ramen", summary: "新宿のラーメン屋に行った", eventAt: "2026-11-10" });

    const failingDb = {
      prepare(query: string) {
        const stmt = DB.prepare(query);
        if (!query.includes("event_at >=")) return stmt;
        return {
          ...stmt,
          bind(...args: unknown[]) {
            stmt.bind(...args);
            return this;
          },
          async all() {
            throw new Error("simulated D1 date_range error");
          },
        };
      },
    };

    const env = mockEnv(failingDb, {
      analyze: () => ({ topic_keys: [], terms: ["ラーメン屋"], hyde: "" }),
    });
    const res = await recall(env, "先月行ったラーメン屋", { referenceDate: REF });
    expect(res.date_facts).toEqual(["先月 = 2026-11-01〜2026-11-30"]);
    expect(res.results.map((r) => r.id)).toEqual(["e_last_month_ramen"]);
  });

  it("does not pull in events when the query has no relative dates", async () => {
    const { sqlite, DB } = createRecallTestDb();
    insertMemory(sqlite, { id: "f_editor", type: "fact", topicKey: "tools.editor", summary: "エディタは Zed" });
    insertMemory(sqlite, { id: "e_recent", summary: "先週ハイキングに行った", eventAt: "2026-11-28" });

    const res = await recall(mockEnv(DB), "どのエディタを使ってる？", { referenceDate: REF });
    expect(res.date_facts).toEqual([]);
    expect(res.results.map((r) => r.id)).toEqual(["f_editor"]);
  });

  it("uses memories_status_type_event_at index with range bounds for date range queries", () => {
    const { sqlite } = createRecallTestDb();
    const single = buildDateRangeQuery([[1, 2]])!;
    const singlePlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${single.sql}`).all(...single.params) as { detail: string }[];
    expect(singlePlan.some((r) => r.detail.includes("memories_status_type_event_at") && r.detail.includes("event_at>?"))).toBe(true);

    const multi = buildDateRangeQuery([
      [1, 2],
      [3, 4],
    ])!;
    const multiPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${multi.sql}`).all(...multi.params) as { detail: string }[];
    expect(multiPlan.some((r) => r.detail.includes("memories_status_type_event_at") && r.detail.includes("event_at>?"))).toBe(true);
  });
});

describe("recall with Cross-Encoder reranking", () => {
  const REF = "2026-12-05";

  function scoreBySummary(payload: RerankPayload, scorer: (entry: RerankMemoryEntry) => number): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, entry] of Object.entries(payload.memories)) {
      out[key] = scorer(entry);
    }
    return out;
  }

  it("reorders candidates by relevance, drops date-only/keyword noise, and returns normalized scores", async () => {
    const { sqlite, DB } = createRecallTestDb();
    insertMemory(sqlite, { id: "e_last_month_other", summary: "渋谷で買い物", eventAt: "2026-11-20" });
    insertMemory(sqlite, { id: "e_last_month_ramen", summary: "新宿のラーメン屋に行った", eventAt: "2026-11-10" });
    insertMemory(sqlite, { id: "e_oct_ramen", summary: "横浜のラーメン屋に行った", eventAt: "2026-10-15" });

    const env = mockEnv(DB, {
      analyze: () => ({ topic_keys: [], terms: ["ラーメン屋"], hyde: "" }),
      rerank: (payload) =>
        scoreBySummary(payload, (m) => {
          if (m.summary.includes("ラーメン屋") && m.in_date_range) return 2.91;
          if (m.summary.includes("ラーメン屋")) return 1.23;
          return 0.1;
        }),
    });

    const res = await recall(env, "先月行ったラーメン屋", { referenceDate: REF });
    expect(res.ranking).toBe("rerank");
    expect(res.results.map((r) => r.id)).toEqual(["e_last_month_ramen", "e_oct_ramen"]);
    expect(res.results.map((r) => r.score)).toEqual([0.97, 0.41]);
  });

  it("returns empty results with ranking='rerank' when reranker succeeds and filters out all candidates as noise", async () => {
    const { sqlite, DB } = createRecallTestDb();
    insertMemory(sqlite, { id: "e_unrelated", summary: "近所を散歩した", eventAt: "2026-12-04" });

    const env = mockEnv(DB, {
      rerank: (payload) => scoreBySummary(payload, () => 0.2),
    });

    const res = await recall(env, "昨日食べたラーメン屋は？", { referenceDate: REF });
    expect(res.ranking).toBe("rerank");
    expect(res.results).toEqual([]);
  });

  it("evaluates up to RERANK_CANDIDATE_LIMIT candidates even when limit is small, and caps at 30", async () => {
    const { sqlite, DB } = createRecallTestDb();
    const ids: string[] = [];
    for (let i = 1; i <= 35; i++) {
      const id = `m_${String(i).padStart(2, "0")}`;
      ids.push(id);
      insertMemory(sqlite, {
        id,
        type: "fact",
        summary: i === 15 ? "お気に入りのコーヒー豆はエチオピア" : `雑記 ${i}`,
        updatedAt: 1000 - i,
      });
    }

    let seenCount = 0;
    const env = mockEnv(DB, {
      vectorSearch: () => ids,
      rerank: (payload) => {
        seenCount = Object.keys(payload.memories).length;
        return scoreBySummary(payload, (m) => (m.summary.includes("エチオピア") ? 3.0 : 0.9));
      },
    });

    const res = await recall(env, "好きなコーヒー豆は？", { referenceDate: REF, limit: 5 });
    expect(res.ranking).toBe("rerank");
    expect(seenCount).toBe(RERANK_CANDIDATE_LIMIT);
    expect(res.results).toHaveLength(5);
    expect(res.results[0]?.id).toBe("m_15");
    expect(res.results[0]?.score).toBe(1);
  });

  it("passes date_facts and accurate in_date_range metadata into the rerank payload", async () => {
    const { sqlite, DB } = createRecallTestDb();
    insertMemory(sqlite, { id: "e_in", summary: "渋谷でランチ", eventAt: "2026-11-27T12:00" });
    insertMemory(sqlite, { id: "e_out", summary: "横浜でランチ", eventAt: "2026-11-30T00:00" });
    insertMemory(sqlite, { id: "f_lunch", type: "fact", topicKey: "food.lunch", summary: "ランチは麺類が多い" });

    let captured: RerankPayload | undefined;
    const env = mockEnv(DB, {
      analyze: () => ({ topic_keys: ["food.lunch"], terms: ["ランチ"], hyde: "" }),
      rerank: (payload) => {
        captured = payload;
        return scoreBySummary(payload, (m) => (m.in_date_range ? 3.0 : 1.5));
      },
    });

    const res = await recall(env, "先週ランチどこ行った？", { referenceDate: REF });
    expect(res.ranking).toBe("rerank");
    expect(captured?.today).toBe(REF);
    expect(captured?.date_facts).toEqual(["先週 = 2026-11-23〜2026-11-29"]);
    const bySummary = Object.fromEntries(Object.values(captured!.memories).map((m) => [m.summary, m]));
    expect(bySummary["渋谷でランチ"]?.in_date_range).toBe(true);
    expect(bySummary["横浜でランチ"]?.in_date_range).toBe(false);
    expect("in_date_range" in bySummary["ランチは麺類が多い"]!).toBe(false);
  });

  it("passes English relative date facts and in_date_range flags into the rerank payload", async () => {
    const { sqlite, DB } = createRecallTestDb();
    insertMemory(sqlite, { id: "e_in", summary: "Hiking at Mt. Takao", eventAt: "2026-11-28" });
    insertMemory(sqlite, { id: "e_out", summary: "Dinner in Ginza", eventAt: "2026-12-02" });

    let captured: RerankPayload | undefined;
    const env = mockEnv(DB, {
      analyze: () => ({ topic_keys: [], terms: ["Dinner"], hyde: "" }),
      rerank: (payload) => {
        captured = payload;
        return scoreBySummary(payload, (m) => (m.in_date_range ? 3.0 : 0.2));
      },
    });

    const res = await recall(env, "what did I do last week?", { referenceDate: REF });
    expect(res.ranking).toBe("rerank");
    expect(res.date_facts).toEqual(["last week = 2026-11-23〜2026-11-29"]);
    expect(captured?.date_facts).toEqual(["last week = 2026-11-23〜2026-11-29"]);
    const bySummary = Object.fromEntries(Object.values(captured!.memories).map((m) => [m.summary, m]));
    expect(bySummary["Hiking at Mt. Takao"]?.in_date_range).toBe(true);
    expect(bySummary["Dinner in Ginza"]?.in_date_range).toBe(false);
    expect(res.results.map((r) => r.id)).toEqual(["e_in"]);
  });

  it("uses all resolved date ranges (beyond SQL's 10-range cap) for in_date_range in rerank", async () => {
    const { sqlite, DB } = createRecallTestDb();
    // 12日前 relative to 2026-12-05 is 2026-11-23 (oldest, truncated from SQL date_range when 12 ranges exist)
    insertMemory(sqlite, { id: "e_oldest", summary: "紅葉を見に行った", eventAt: "2026-11-23" });
    insertMemory(sqlite, { id: "e_newer", summary: "カフェに行った", eventAt: "2026-12-04" });

    let captured: RerankPayload | undefined;
    const env = mockEnv(DB, {
      analyze: () => ({ topic_keys: [], terms: ["紅葉"], hyde: "" }),
      rerank: (payload) => {
        captured = payload;
        return scoreBySummary(payload, (m) => (m.summary.includes("紅葉") ? 3.0 : 1.0));
      },
    });

    const query = "12日前 11日前 10日前 9日前 8日前 7日前 6日前 5日前 4日前 3日前 2日前 1日前 何した？";
    const res = await recall(env, query, { referenceDate: REF });
    expect(res.date_facts).toHaveLength(12);
    const bySummary = Object.fromEntries(Object.values(captured!.memories).map((m) => [m.summary, m]));
    expect(bySummary["紅葉を見に行った"]?.in_date_range).toBe(true);
    expect(bySummary["カフェに行った"]?.in_date_range).toBe(true);
    expect(res.results[0]?.id).toBe("e_oldest");
  });

  it("does not invoke gemini-decision-1 when zero active memories match RRF", async () => {
    const { DB } = createRecallTestDb();
    const rerankSpy = vi.fn(() => ({}));
    const env = mockEnv(DB, { rerank: rerankSpy });

    const res = await recall(env, "存在しない話題", { referenceDate: REF });
    expect(res.ranking).toBe("rrf");
    expect(res.results).toEqual([]);
    expect(rerankSpy).not.toHaveBeenCalled();
  });

  it("falls back to RRF order, ranking='rrf', and warns safely when Decision throws or returns invalid output", async () => {
    const { sqlite, DB } = createRecallTestDb();
    const secretContent = "SECRET_MEMORY_USER_WORKS_AT_ACME";
    const secretQuery = "SECRET_QUERY_WHERE_DOES_USER_WORK";
    insertMemory(sqlite, {
      id: "f_work",
      type: "fact",
      topicKey: "work.employer",
      summary: "Acme 勤務",
      content: secretContent,
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const envThrow = mockEnv(DB, {
        analyze: () => ({ topic_keys: ["work.employer"], terms: [], hyde: "" }),
        rerank: () => null,
      });
      const resThrow = await recall(envThrow, secretQuery, { referenceDate: REF });
      expect(resThrow.ranking).toBe("rrf");
      expect(resThrow.results.map((r) => r.id)).toEqual(["f_work"]);
      expect(resThrow.results[0]?.score).toBeCloseTo(3 / 61, 4);

      const envBadScore = mockEnv(DB, {
        analyze: () => ({ topic_keys: ["work.employer"], terms: [], hyde: "" }),
        rerank: () => ({ m0: 99 }),
      });
      const resBad = await recall(envBadScore, secretQuery, { referenceDate: REF });
      expect(resBad.ranking).toBe("rrf");
      expect(resBad.results.map((r) => r.id)).toEqual(["f_work"]);
      expect(resBad.results[0]?.score).toBeCloseTo(3 / 61, 4);

      const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(warnings.some((w) => w.includes("recall rerank failed"))).toBe(true);
      expect(warnings.some((w) => w.includes("decision model output does not match schema"))).toBe(true);
      for (const w of warnings) {
        expect(w).not.toContain(secretContent);
        expect(w).not.toContain(secretQuery);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });
});
