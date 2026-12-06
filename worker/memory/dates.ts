// Date handling. Stored times are UTC epoch ms; calendar dates are Asia/Tokyo (UTC+9, no DST).
// Relative expressions are resolved in code, not by the LLM.

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A calendar date, held as a UTC Date at midnight so that UTC getters return the Tokyo date. */
type CalDate = Date;

export type DateFact = { expression: string; start: string; end: string };

export function tokyoToday(now = Date.now()): string {
  return formatDate(new Date(now + JST_OFFSET_MS));
}

export function formatDate(d: CalDate): string {
  return d.toISOString().slice(0, 10);
}

/** Formats epoch ms as a Tokyo date, with the time when it is not midnight. */
export function formatTokyo(ms: number): string {
  const iso = new Date(ms + JST_OFFSET_MS).toISOString();
  const time = iso.slice(11, 16);
  return time === "00:00" ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${time}`;
}

/**
 * Parses "YYYY-MM-DD" or ISO-like datetime strings (optional seconds, fractional seconds, and Z/±HH:MM offset;
 * defaults to Asia/Tokyo when no offset is given) into UTC epoch ms, or null.
 */
export function parseTokyoDateTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?(Z|z|([+-])(\d{2}):?(\d{2}))?)?$/.exec(
      value.trim(),
    );
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] ?? "0");
  const minute = Number(m[5] ?? "0");
  const second = Number(m[6] ?? "0");
  const ms = m[7] ? Number(m[7].padEnd(3, "0")) : 0;
  if (
    year < 1000 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  let offsetMs = JST_OFFSET_MS;
  if (m[8]) {
    if (m[8] === "Z" || m[8] === "z") {
      offsetMs = 0;
    } else {
      const tzHour = Number(m[10]);
      const tzMinute = Number(m[11]);
      if (tzHour > 23 || tzMinute > 59) return null;
      offsetMs = (m[9] === "-" ? -1 : 1) * (tzHour * 60 + tzMinute) * 60 * 1000;
    }
  }

  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (Number.isNaN(utc)) return null;
  const dt = new Date(utc);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return utc - offsetMs;
}

export function isDateString(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && parseTokyoDateTime(value) !== null;
}

function isValidCalDate(d: CalDate): boolean {
  return !Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 1000 && d.getUTCFullYear() <= 9999;
}

function calDate(ymd: string): CalDate {
  return new Date(`${ymd}T00:00:00Z`);
}

function addDays(d: CalDate, n: number): CalDate {
  return new Date(d.getTime() + n * DAY_MS);
}

function weekStart(d: CalDate): CalDate {
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  return addDays(d, -dow);
}

function weekRange(d: CalDate, offset: number): [CalDate, CalDate] {
  const start = addDays(weekStart(d), offset * 7);
  return [start, addDays(start, 6)];
}

function weekendRange(d: CalDate, offset: number): [CalDate, CalDate] {
  const sat = addDays(weekStart(d), offset * 7 + 5);
  return [sat, addDays(sat, 1)];
}

function monthRange(d: CalDate, offset: number): [CalDate, CalDate] {
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset + 1, 0));
  return [start, end];
}

function yearRange(d: CalDate, offset: number): [CalDate, CalDate] {
  const y = d.getUTCFullYear() + offset;
  // Use setUTCFullYear so years 0..99 do not roll into 1900..1999 like Date.UTC does.
  const start = new Date(0);
  start.setUTCFullYear(y, 0, 1);
  const end = new Date(0);
  end.setUTCFullYear(y, 11, 31);
  return [start, end];
}

const KANJI_DIGITS: Record<string, number> = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function parseNumber(s: string): number {
  if (/^\d+$/.test(s)) return Number(s);
  if (s === "数") return 3; // "数日前" ≈ a few
  // Kanji numerals up to 99: 三, 十, 十二, 二十, 二十五
  const tenIdx = s.indexOf("十");
  if (tenIdx === -1) return KANJI_DIGITS[s] ?? NaN;
  const tens = tenIdx === 0 ? 1 : (KANJI_DIGITS[s.slice(0, tenIdx)] ?? NaN);
  const ones = tenIdx === s.length - 1 ? 0 : (KANJI_DIGITS[s.slice(tenIdx + 1)] ?? NaN);
  if (tenIdx > 0 && !(tens >= 2)) return NaN;
  if (tenIdx < s.length - 1 && ones === 0) return NaN;
  return tens * 10 + ones;
}

const WEEKDAYS = "月火水木金土日";
const EN_WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const NUM = "(\\d+|[〇一二三四五六七八九十]+|数)";
const NUM_BOUNDARY = "(?<![0-9.〇一二三四五六七八九十百千万億数何幾年月第A-Za-z_])(?<!\\d,)";
const DIR = "(前(?![後半])|後(?!半))";
const MAX_OFFSET = { day: 73_000, week: 10_400, month: 2_400, year: 200 } as const;

const JA_RELATIVE_WEEK: Record<string, number> = { 先々週: -2, 先週: -1, 今週: 0, 来週: 1, 再来週: 2 };
const EN_RELATIVE_WEEK: Record<string, number> = { "last week": -1, "this week": 0, "next week": 1 };
const JA_RELATIVE_MONTH: Record<string, number> = { 先々月: -2, 先月: -1, 今月: 0, 来月: 1, 再来月: 2 };
const EN_RELATIVE_MONTH: Record<string, number> = { "last month": -1, "this month": 0, "next month": 1 };
const JA_RELATIVE_YEAR: Record<string, number> = { 一昨年: -2, 去年: -1, 昨年: -1, 今年: 0, 来年: 1, 再来年: 2 };
const HIRA_RELATIVE_YEAR: Record<string, number> = { おととし: -2 };
const EN_RELATIVE_YEAR: Record<string, number> = { "last year": -1, "this year": 0, "next year": 1 };
const JA_RELATIVE_DAY: Record<string, number> = { 一昨日: -2, 昨日: -1, 今日: 0, 本日: 0, 明日: 1, 明後日: 2 };
const HIRA_RELATIVE_DAY: Record<string, number> = { おととい: -2, きのう: -1, きょう: 0, あした: 1, あさって: 2 };
const EN_RELATIVE_DAY: Record<string, number> = { yesterday: -1, today: 0, tomorrow: 1 };

type Rule = { re: RegExp; resolve: (m: RegExpExecArray, ref: CalDate) => [CalDate, CalDate] | null };

const keys = (o: Record<string, number>) => Object.keys(o).sort((a, b) => b.length - a.length).join("|");
const enKeys = (o: Record<string, number>) =>
  Object.keys(o)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/ /g, "[ \\t]+"))
    .join("|");
const normSpace = (s: string) => s.toLowerCase().replace(/[ \t]+/g, " ");
const enOffset = (s: string) => ({ last: -1, this: 0, next: 1 })[s.toLowerCase() as "last" | "this" | "next"];
const dayOffset = (ref: CalDate, offset: number): [CalDate, CalDate] => {
  const d = addDays(ref, offset);
  return [d, d];
};

const HIRA = "[\\p{Script=Hiragana}ー]";
const WORD_CHAR = "[\\p{L}\\p{N}ー]";
// Allow mid-sentence hiragana date words only after a content word + particle (excluding "の", e.g. "アプリのきのう")
const HIRA_LEFT = `(?:(?<!${HIRA})|(?<=${WORD_CHAR}(?:[はがをにでともや]|から|まで)))`;
const DATE_AFTER_COORD = keys({
  ...JA_RELATIVE_DAY,
  ...HIRA_RELATIVE_DAY,
  ...JA_RELATIVE_WEEK,
  ...JA_RELATIVE_MONTH,
  ...JA_RELATIVE_YEAR,
  ...HIRA_RELATIVE_YEAR,
});
// Allow particles/copula/coordinating dates after hiragana words while rejecting lexical words (e.g. "きょうみ", "きょうと", "きのうする")
const HIRA_RIGHT = `(?:(?!${HIRA})|(?=[はがをにでのも]|から|まで|って|だけ|こそ|ごろ|くらい|ぐらい|など|とか|です|でした|だった|だよ|だね|でしょ|じゃない|どこ|なに|だれ|[とや](?:${DATE_AFTER_COORD})))`;

const jaUnitRule = (unitRe: string, max: number, resolveUnit: (offset: number, ref: CalDate) => [CalDate, CalDate]): Rule => ({
  re: new RegExp(`${NUM_BOUNDARY}${NUM}[ \\t]*${unitRe}${DIR}`, "g"),
  resolve: (m, ref) => {
    const n = parseNumber(m[1]!);
    if (!Number.isFinite(n) || n <= 0 || n > max) return null;
    return resolveUnit(m[2] === "前" ? -n : n, ref);
  },
});

// Ordered from most to least specific; earlier matches win over overlapping later ones
const RULES: Rule[] = [
  {
    re: new RegExp(`(${keys(JA_RELATIVE_WEEK)})の?([${WEEKDAYS}])曜日?`, "g"),
    resolve: (m, ref) => {
      const d = addDays(weekStart(ref), JA_RELATIVE_WEEK[m[1]!]! * 7 + WEEKDAYS.indexOf(m[2]!));
      return [d, d];
    },
  },
  {
    re: new RegExp(`\\b(last|this|next)[ \\t]+(${EN_WEEKDAYS.join("|")})\\b`, "gi"),
    resolve: (m, ref) => {
      const d = addDays(weekStart(ref), enOffset(m[1]!) * 7 + EN_WEEKDAYS.indexOf(m[2]!.toLowerCase()));
      return [d, d];
    },
  },
  {
    re: new RegExp(`(${keys(JA_RELATIVE_WEEK)})(?:末|の週末|の?土日)`, "g"),
    resolve: (m, ref) => weekendRange(ref, JA_RELATIVE_WEEK[m[1]!]!),
  },
  {
    re: /\b(last|this|next)[ \t]+weekend\b/gi,
    resolve: (m, ref) => weekendRange(ref, enOffset(m[1]!)),
  },
  jaUnitRule("日", MAX_OFFSET.day, (n, ref) => dayOffset(ref, n)),
  jaUnitRule("週間?", MAX_OFFSET.week, (n, ref) => weekRange(ref, n)),
  jaUnitRule("[かヶカヵケ箇]月", MAX_OFFSET.month, (n, ref) => monthRange(ref, n)),
  jaUnitRule("年", MAX_OFFSET.year, (n, ref) => yearRange(ref, n)),
  {
    re: /(?<![\w.])(?<!\d,)(\d+)[ \t]+(day|week|month|year)s?[ \t]+(ago|later)\b/gi,
    resolve: (m, ref) => {
      const raw = Number(m[1]);
      const unit = m[2]!.toLowerCase() as keyof typeof MAX_OFFSET;
      if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_OFFSET[unit]) return null;
      const n = raw * (m[3]!.toLowerCase() === "ago" ? -1 : 1);
      switch (unit) {
        case "day":
          return dayOffset(ref, n);
        case "week":
          return weekRange(ref, n);
        case "month":
          return monthRange(ref, n);
        case "year":
          return yearRange(ref, n);
      }
    },
  },
  { re: new RegExp(keys(JA_RELATIVE_WEEK), "g"), resolve: (m, ref) => weekRange(ref, JA_RELATIVE_WEEK[m[0]]!) },
  { re: new RegExp(`\\b(?:${enKeys(EN_RELATIVE_WEEK)})\\b`, "gi"), resolve: (m, ref) => weekRange(ref, EN_RELATIVE_WEEK[normSpace(m[0])]!) },
  { re: new RegExp(keys(JA_RELATIVE_MONTH), "g"), resolve: (m, ref) => monthRange(ref, JA_RELATIVE_MONTH[m[0]]!) },
  { re: new RegExp(`\\b(?:${enKeys(EN_RELATIVE_MONTH)})\\b`, "gi"), resolve: (m, ref) => monthRange(ref, EN_RELATIVE_MONTH[normSpace(m[0])]!) },
  { re: new RegExp(`(?:${keys(JA_RELATIVE_YEAR)})(?!度)`, "g"), resolve: (m, ref) => yearRange(ref, JA_RELATIVE_YEAR[m[0]]!) },
  { re: new RegExp(`${HIRA_LEFT}(?:${keys(HIRA_RELATIVE_YEAR)})${HIRA_RIGHT}`, "gu"), resolve: (m, ref) => yearRange(ref, HIRA_RELATIVE_YEAR[m[0]]!) },
  { re: new RegExp(`\\b(?:${enKeys(EN_RELATIVE_YEAR)})\\b`, "gi"), resolve: (m, ref) => yearRange(ref, EN_RELATIVE_YEAR[normSpace(m[0])]!) },
  { re: new RegExp(keys(JA_RELATIVE_DAY), "g"), resolve: (m, ref) => dayOffset(ref, JA_RELATIVE_DAY[m[0]]!) },
  { re: new RegExp(`${HIRA_LEFT}(?:${keys(HIRA_RELATIVE_DAY)})${HIRA_RIGHT}`, "gu"), resolve: (m, ref) => dayOffset(ref, HIRA_RELATIVE_DAY[m[0]]!) },
  { re: new RegExp(`\\b(?:${enKeys(EN_RELATIVE_DAY)})\\b`, "gi"), resolve: (m, ref) => dayOffset(ref, EN_RELATIVE_DAY[normSpace(m[0])]!) },
];

/**
 * Finds relative date expressions in `text` and resolves them against `referenceDate` (YYYY-MM-DD, Tokyo).
 * Weeks start on Monday. Example: "先週" on 2026-12-05 → 2026-11-23〜2026-11-29.
 */
export function resolveRelativeDates(text: string, referenceDate: string): DateFact[] {
  if (!isDateString(referenceDate)) return [];
  const normalized = text.normalize("NFKC");
  const ref = calDate(referenceDate);
  const taken: [number, number][] = [];
  const found: { index: number; fact: DateFact }[] = [];

  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(normalized); m; m = rule.re.exec(normalized)) {
      const span: [number, number] = [m.index, m.index + m[0].length];
      if (taken.some(([s, e]) => span[0] < e && s < span[1])) continue;
      const range = rule.resolve(m, ref);
      if (!range || !isValidCalDate(range[0]) || !isValidCalDate(range[1])) continue;
      taken.push(span);
      found.push({ index: m.index, fact: { expression: m[0], start: formatDate(range[0]), end: formatDate(range[1]) } });
    }
  }

  const seen = new Set<string>();
  return found
    .sort((a, b) => a.index - b.index)
    .map((f) => f.fact)
    .filter((f) => !seen.has(f.expression) && seen.add(f.expression));
}

export function describeDateFact(f: DateFact): string {
  return f.start === f.end ? `${f.expression} = ${f.start}` : `${f.expression} = ${f.start}〜${f.end}`;
}

/** Converts an inclusive Tokyo date range ("YYYY-MM-DD".."YYYY-MM-DD") to half-open UTC epoch ms [start, endExclusive). */
export function tokyoDateRangeMs(fact: Pick<DateFact, "start" | "end">): [number, number] | null {
  const start = parseTokyoDateTime(fact.start);
  const end = parseTokyoDateTime(fact.end);
  if (start === null || end === null || end < start) return null;
  return [start, end + DAY_MS];
}

/** Converts resolved date facts to sorted, non-overlapping half-open UTC epoch ms ranges [start, endExclusive). */
export function mergeDateRanges(facts: readonly DateFact[]): [number, number][] {
  const ranges = facts
    .map(tokyoDateRangeMs)
    .filter((r): r is [number, number] => r !== null)
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
