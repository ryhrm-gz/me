import { describe, expect, it } from "vitest";
import { describeDateFact, formatTokyo, mergeDateRanges, parseTokyoDateTime, resolveRelativeDates, tokyoDateRangeMs, tokyoToday } from "../worker/memory/dates";

const REF = "2026-12-05"; // Saturday
const facts = (q: string) => resolveRelativeDates(q, REF).map(describeDateFact);

describe("resolveRelativeDates", () => {
  it("resolves days", () => {
    expect(facts("昨日なにした？")).toEqual(["昨日 = 2026-12-04"]);
    expect(facts("一昨日とおととい")).toEqual(["一昨日 = 2026-12-03", "おととい = 2026-12-03"]);
    expect(facts("明日と明後日")).toEqual(["明日 = 2026-12-06", "明後日 = 2026-12-07"]);
  });

  it("resolves weeks starting on Monday", () => {
    expect(facts("先週どこ行った？")).toEqual(["先週 = 2026-11-23〜2026-11-29"]);
    expect(facts("先々週")).toEqual(["先々週 = 2026-11-16〜2026-11-22"]);
    expect(facts("再来週")).toEqual(["再来週 = 2026-12-14〜2026-12-20"]);
    expect(facts("今週")).toEqual(["今週 = 2026-11-30〜2026-12-06"]);
  });

  it("resolves a weekday within a relative week", () => {
    expect(facts("先週の金曜に会った")).toEqual(["先週の金曜 = 2026-11-27"]);
    expect(facts("来週水曜日")).toEqual(["来週水曜日 = 2026-12-09"]);
  });

  it("resolves N units ago, with digits and kanji", () => {
    expect(facts("3日前")).toEqual(["3日前 = 2026-12-02"]);
    expect(facts("３日前")).toEqual(["3日前 = 2026-12-02"]);
    expect(facts("十日前")).toEqual(["十日前 = 2026-11-25"]);
    expect(facts("2週間前")).toEqual(["2週間前 = 2026-11-16〜2026-11-22"]);
    expect(facts("3ヶ月前")).toEqual(["3ヶ月前 = 2026-09-01〜2026-09-30"]);
    expect(facts("1年前")).toEqual(["1年前 = 2025-01-01〜2025-12-31"]);
  });

  it("resolves months and years", () => {
    expect(facts("先月")).toEqual(["先月 = 2026-11-01〜2026-11-30"]);
    expect(facts("去年の夏")).toEqual(["去年 = 2025-01-01〜2025-12-31"]);
    expect(facts("一昨年")).toEqual(["一昨年 = 2024-01-01〜2024-12-31"]);
  });

  it("handles English", () => {
    expect(facts("what did I do last week?")).toEqual(["last week = 2026-11-23〜2026-11-29"]);
    expect(facts("3 days ago")).toEqual(["3 days ago = 2026-12-02"]);
  });

  it("returns nothing when there is no date", () => {
    expect(facts("どのエディタを使ってる？")).toEqual([]);
  });
});

describe("Tokyo time conversion", () => {
  it("parses and formats in Asia/Tokyo", () => {
    const ms = parseTokyoDateTime("2026-12-05")!;
    expect(new Date(ms).toISOString()).toBe("2026-12-04T15:00:00.000Z");
    expect(formatTokyo(ms)).toBe("2026-12-05");
    expect(formatTokyo(parseTokyoDateTime("2026-12-05T09:30")!)).toBe("2026-12-05 09:30");
    expect(parseTokyoDateTime("not a date")).toBeNull();
  });

  it("uses the Tokyo date for today", () => {
    expect(tokyoToday(Date.parse("2026-12-04T15:30:00Z"))).toBe("2026-12-05");
  });
});

describe("date range helpers", () => {
  it("converts a single day and multi-day range to half-open Tokyo epoch ms", () => {
    expect(tokyoDateRangeMs({ start: "2026-12-04", end: "2026-12-04" })).toEqual([
      parseTokyoDateTime("2026-12-04")!,
      parseTokyoDateTime("2026-12-05")!,
    ]);
    expect(tokyoDateRangeMs({ start: "2026-11-23", end: "2026-11-29" })).toEqual([
      parseTokyoDateTime("2026-11-23")!,
      parseTokyoDateTime("2026-11-30")!,
    ]);
  });

  it("returns null for invalid or reversed date ranges", () => {
    expect(tokyoDateRangeMs({ start: "invalid", end: "2026-12-04" })).toBeNull();
    expect(tokyoDateRangeMs({ start: "2026-12-05", end: "2026-12-04" })).toBeNull();
  });

  it("deduplicates identical ranges, merges adjacent or overlapping ones, and sorts disjoint ranges", () => {
    expect(mergeDateRanges(resolveRelativeDates("一昨日とおととい", REF))).toEqual([
      [parseTokyoDateTime("2026-12-03")!, parseTokyoDateTime("2026-12-04")!],
    ]);
    expect(mergeDateRanges(resolveRelativeDates("昨日と今日", REF))).toEqual([
      [parseTokyoDateTime("2026-12-04")!, parseTokyoDateTime("2026-12-06")!],
    ]);
    expect(mergeDateRanges(resolveRelativeDates("先週と先週の金曜", REF))).toEqual([
      [parseTokyoDateTime("2026-11-23")!, parseTokyoDateTime("2026-11-30")!],
    ]);
    expect(mergeDateRanges(resolveRelativeDates("昨日と先週の金曜", REF))).toEqual([
      [parseTokyoDateTime("2026-11-27")!, parseTokyoDateTime("2026-11-28")!],
      [parseTokyoDateTime("2026-12-04")!, parseTokyoDateTime("2026-12-05")!],
    ]);
  });
});
