import { describe, expect, it } from "vitest";
import { describeDateFact, formatTokyo, isDateString, mergeDateRanges, parseTokyoDateTime, resolveRelativeDates, tokyoDateRangeMs, tokyoToday } from "../worker/memory/dates";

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

  it.each([
    "べんきょう",
    "かんきょう",
    "とうきょう",
    "えいきょう",
    "じょうきょう",
    "きょうみ",
    "きょういく",
    "きょうつう",
    "きょうりょく",
    "きょうだい",
    "きょうか",
    "きょうかい",
    "きょうと",
    "きょうと旅行",
    "きょうとの天気",
    "しんきのう",
    "きのうてき",
    "きのうせい",
    "きのうする",
    "アプリのきのう",
    "ああした",
    "あしたば",
    "本をあさっていた",
    "にきょう",
    "、にきょう",
  ])("does not false-match hiragana word: %s", (q) => {
    expect(facts(q)).toEqual([]);
  });

  it("matches hiragana relative words in natural sentence contexts", () => {
    expect(facts("きょう何した？")).toEqual(["きょう = 2026-12-05"]);
    expect(facts("きょうの予定")).toEqual(["きょう = 2026-12-05"]);
    expect(facts("きょうは雨")).toEqual(["きょう = 2026-12-05"]);
    expect(facts("きょうから休み")).toEqual(["きょう = 2026-12-05"]);
    expect(facts("きのうどこ行った？")).toEqual(["きのう = 2026-12-04"]);
    expect(facts("きのうときょう")).toEqual(["きのう = 2026-12-04", "きょう = 2026-12-05"]);
    expect(facts("きのうやおととい")).toEqual(["きのう = 2026-12-04", "おととい = 2026-12-03"]);
    expect(facts("きのうと先週")).toEqual(["きのう = 2026-12-04", "先週 = 2026-11-23〜2026-11-29"]);
    expect(facts("きのうと先週末")).toEqual(["きのう = 2026-12-04", "先週末 = 2026-11-28〜2026-11-29"]);
    expect(facts("きょうと来月")).toEqual(["きょう = 2026-12-05", "来月 = 2027-01-01〜2027-01-31"]);
    expect(facts("きょうとあした")).toEqual(["きょう = 2026-12-05", "あした = 2026-12-06"]);
    expect(facts("きょうと明日")).toEqual(["きょう = 2026-12-05", "明日 = 2026-12-06"]);
    expect(facts("私はきのう東京に行った")).toEqual(["きのう = 2026-12-04"]);
    expect(facts("あしたは休み")).toEqual(["あした = 2026-12-06"]);
    expect(facts("あさっての予定")).toEqual(["あさって = 2026-12-07"]);
    expect(facts("おととしの夏")).toEqual(["おととし = 2024-01-01〜2024-12-31"]);
    expect(facts("きょう、とうきょうでべんきょうした")).toEqual(["きょう = 2026-12-05"]);
  });

  it.each([
    "photoday",
    "todayish",
    "blast week",
    "last weekly",
    "blast monday",
    "myyesterday",
    "foo_today",
    "1.5 days ago",
    "1,000 years ago",
    "v3 days ago",
    "3 days agone",
    "0 days ago",
    "300 years ago",
  ])("enforces English word boundaries (rejects %s)", (q) => {
    expect(facts(q)).toEqual([]);
  });

  it("matches English relative words with valid boundaries", () => {
    expect(facts("yesterday's meeting")).toEqual(["yesterday = 2026-12-04"]);
    expect(facts("todayの予定")).toEqual(["today = 2026-12-05"]);
    expect(facts("last friday")).toEqual(["last friday = 2026-11-27"]);
    expect(facts("last week")).toEqual(["last week = 2026-11-23〜2026-11-29"]);
  });

  it("resolves weekend expressions while preserving weekday matches", () => {
    expect(facts("先週末")).toEqual(["先週末 = 2026-11-28〜2026-11-29"]);
    expect(facts("今週末")).toEqual(["今週末 = 2026-12-05〜2026-12-06"]);
    expect(facts("来週末")).toEqual(["来週末 = 2026-12-12〜2026-12-13"]);
    expect(facts("先々週末")).toEqual(["先々週末 = 2026-11-21〜2026-11-22"]);
    expect(facts("再来週末")).toEqual(["再来週末 = 2026-12-19〜2026-12-20"]);
    expect(facts("先週の週末")).toEqual(["先週の週末 = 2026-11-28〜2026-11-29"]);
    expect(facts("今週の土日")).toEqual(["今週の土日 = 2026-12-05〜2026-12-06"]);
    expect(facts("last weekend")).toEqual(["last weekend = 2026-11-28〜2026-11-29"]);
    expect(facts("this weekend")).toEqual(["this weekend = 2026-12-05〜2026-12-06"]);
    expect(facts("next weekend")).toEqual(["next weekend = 2026-12-12〜2026-12-13"]);
    expect(facts("先週の土曜日")).toEqual(["先週の土曜日 = 2026-11-28"]);
  });

  it.each([
    "数十日前",
    "数十年前",
    "数十ヶ月前",
    "数十週間前",
    "百十日前",
    "二百五日前",
    "何十日前",
    "幾十年前",
    "1.5日前",
    "1,000年前",
    "10日前後",
    "2週間前後",
    "1年前後",
    "0日前",
    "〇日前",
    "〇十日前",
    "一十日前",
    "十〇日前",
    "二十〇日前",
    "9999999999日前",
    "今年度",
    "来年度",
    "2024年前半",
    "2000年前半に",
    "2024年後半",
    "2024年前",
    "2024年後",
    "1990年前",
    "5月前半に旅行",
    "5月前に提出",
    "2026年3月前に",
    "12月3日前に提出",
    "v1日前",
    "第3日前",
    "3\n日前",
  ])("ignores non-relative quantifier or date-substring pattern: %s", (q) => {
    expect(facts(q)).toEqual([]);
  });

  it("still resolves valid quantifier expressions", () => {
    expect(facts("数日前")).toEqual(["数日前 = 2026-12-02"]);
    expect(facts("二十五日前")).toEqual(["二十五日前 = 2026-11-10"]);
    expect(facts("約3日前")).toEqual(["3日前 = 2026-12-02"]);
  });

  it("returns nothing when referenceDate is invalid", () => {
    expect(resolveRelativeDates("昨日", "2026-02-31")).toEqual([]);
    expect(resolveRelativeDates("昨日", "2026-02-29")).toEqual([]);
    expect(resolveRelativeDates("昨日", "not-a-date")).toEqual([]);
  });
});

describe("Tokyo time conversion", () => {
  it("parses and formats in Asia/Tokyo", () => {
    const ms = parseTokyoDateTime("2026-12-05")!;
    expect(new Date(ms).toISOString()).toBe("2026-12-04T15:00:00.000Z");
    expect(formatTokyo(ms)).toBe("2026-12-05");
    expect(formatTokyo(parseTokyoDateTime("2026-12-05T09:30")!)).toBe("2026-12-05 09:30");
    expect(formatTokyo(parseTokyoDateTime("2026-12-05 09:30")!)).toBe("2026-12-05 09:30");
    expect(formatTokyo(parseTokyoDateTime("2024-02-29")!)).toBe("2024-02-29");
    expect(formatTokyo(parseTokyoDateTime("2000-02-29")!)).toBe("2000-02-29");
    expect(parseTokyoDateTime("not a date")).toBeNull();
  });

  it("accepts ISO seconds, fractional seconds, and explicit timezone offsets", () => {
    expect(new Date(parseTokyoDateTime("2026-12-05T09:30:15")!).toISOString()).toBe("2026-12-05T00:30:15.000Z");
    expect(new Date(parseTokyoDateTime("2026-12-05 09:30:15.250")!).toISOString()).toBe("2026-12-05T00:30:15.250Z");
    expect(new Date(parseTokyoDateTime("2026-12-05T09:30:00+09:00")!).toISOString()).toBe("2026-12-05T00:30:00.000Z");
    expect(new Date(parseTokyoDateTime("2026-12-05T09:30:00-05:00")!).toISOString()).toBe("2026-12-05T14:30:00.000Z");
    expect(new Date(parseTokyoDateTime("2026-12-05T09:30:00.5Z")!).toISOString()).toBe("2026-12-05T09:30:00.500Z");
  });

  it.each([
    "2026-02-29",
    "2026-02-31",
    "2026-04-31",
    "2026-99-99",
    "1900-02-29",
    // Years < 1000 are rejected explicitly so Date.UTC's 0..99 -> 1900+y quirk cannot apply
    "0050-01-01",
    "2026-12-05T24:00",
    "2026-12-05T12:60",
    "2026-12-05T09:30:60",
    "2026-12-05T09:30+24:00",
    "2026-12-05T09:30+09:60",
    "2026-02-31T09:30:00+09:00",
    "2026-12-05Z",
    "2026-12-05foo",
    "2026-12-05T9:30",
  ])("rejects invalid date/time string: %s", (s) => {
    expect(parseTokyoDateTime(s)).toBeNull();
  });

  it("validates strict calendar dates in isDateString", () => {
    expect(isDateString("2026-12-05")).toBe(true);
    expect(isDateString("2024-02-29")).toBe(true);
    expect(isDateString("2000-02-29")).toBe(true);
  });

  it.each(["2026-02-29", "2026-02-31", "2026-04-31", "2026-99-99", "1900-02-29", "0050-01-01", "2026-12-05T09:30"])(
    "rejects non-date or invalid string in isDateString: %s",
    (s) => {
      expect(isDateString(s)).toBe(false);
    },
  );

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
