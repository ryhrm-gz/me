import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Memory, MemoryStatus, MemoryType } from "../worker/db/schema";
import { parseTokyoDateTime } from "../worker/memory/dates";
import { buildDateRangeQuery, dateRangeWeight, rankRows, recall, rrf, searchTerms, splitTerms, WEIGHTS } from "../worker/memory/recall";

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

function createTestDb() {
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

function mockEnv(
  DB: unknown,
  opts: {
    analyze?: (payload: AnalyzePayload) => { topic_keys: string[]; terms: string[]; hyde: string } | null;
    vectorSearch?: (text: string) => string[];
    embedded?: string[];
  } = {},
) {
  const embedded = opts.embedded ?? [];
  const AI = {
    async run(model: string, input: { messages?: { role: string; content: string }[]; text?: string[] }) {
      if (model === "@cf/baai/bge-m3") {
        const texts = input.text ?? [];
        const data = texts.map((t) => {
          const idx = embedded.length;
          embedded.push(t);
          return [idx];
        });
        return { data };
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
    const { sqlite, DB } = createTestDb();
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
    const { sqlite, DB } = createTestDb();
    insertMemory(sqlite, { id: "e_fri", summary: "金曜のランチ", eventAt: "2026-11-27T12:00" });
    insertMemory(sqlite, { id: "e_yesterday", summary: "昨日の映画", eventAt: "2026-12-04T20:00" });
    insertMemory(sqlite, { id: "e_between", summary: "火曜の会議", eventAt: "2026-12-01T10:00" });

    const res = await recall(mockEnv(DB), "昨日と先週の金曜なにした？", { referenceDate: REF });
    expect(res.date_facts).toEqual(["昨日 = 2026-12-04", "先週の金曜 = 2026-11-27"]);
    expect(res.results.map((r) => r.id)).toEqual(["e_yesterday", "e_fri"]);
  });

  it("passes date_facts to analyze only when relative dates are resolved", async () => {
    const { DB } = createTestDb();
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
    const { sqlite, DB } = createTestDb();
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
    const { sqlite, DB } = createTestDb();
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
    const { sqlite, DB } = createTestDb();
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
    const { sqlite, DB } = createTestDb();
    insertMemory(sqlite, { id: "f_editor", type: "fact", topicKey: "tools.editor", summary: "エディタは Zed" });
    insertMemory(sqlite, { id: "e_recent", summary: "先週ハイキングに行った", eventAt: "2026-11-28" });

    const res = await recall(mockEnv(DB), "どのエディタを使ってる？", { referenceDate: REF });
    expect(res.date_facts).toEqual([]);
    expect(res.results.map((r) => r.id)).toEqual(["f_editor"]);
  });

  it("uses memories_status_type_event_at index with range bounds for date range queries", () => {
    const { sqlite } = createTestDb();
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
