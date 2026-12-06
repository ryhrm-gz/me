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

/** Parses "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm" in Asia/Tokyo into epoch ms, or null. */
export function parseTokyoDateTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h = "0", mi = "0"] = m;
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  if (Number.isNaN(utc)) return null;
  return utc - JST_OFFSET_MS;
}

export function isDateString(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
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

function monthRange(d: CalDate, offset: number): [CalDate, CalDate] {
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset + 1, 0));
  return [start, end];
}

function yearRange(d: CalDate, offset: number): [CalDate, CalDate] {
  const y = d.getUTCFullYear() + offset;
  return [new Date(Date.UTC(y, 0, 1)), new Date(Date.UTC(y, 11, 31))];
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
  return tens * 10 + ones;
}

const WEEKDAYS = "月火水木金土日";
const EN_WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const NUM = "(\\d+|[〇一二三四五六七八九十]+|数)";

const RELATIVE_WEEK: Record<string, number> = { 先々週: -2, 先週: -1, 今週: 0, 来週: 1, 再来週: 2, "last week": -1, "this week": 0, "next week": 1 };
const RELATIVE_MONTH: Record<string, number> = { 先々月: -2, 先月: -1, 今月: 0, 来月: 1, 再来月: 2, "last month": -1, "this month": 0, "next month": 1 };
const RELATIVE_YEAR: Record<string, number> = { 一昨年: -2, おととし: -2, 去年: -1, 昨年: -1, 今年: 0, 来年: 1, 再来年: 2, "last year": -1, "this year": 0, "next year": 1 };
const RELATIVE_DAY: Record<string, number> = {
  一昨日: -2, おととい: -2, 昨日: -1, きのう: -1, 今日: 0, きょう: 0, 本日: 0, 明日: 1, あした: 1, 明後日: 2, あさって: 2,
  yesterday: -1, today: 0, tomorrow: 1,
};

type Rule = { re: RegExp; resolve: (m: RegExpExecArray, ref: CalDate) => [CalDate, CalDate] | null };

const keys = (o: Record<string, number>) => Object.keys(o).sort((a, b) => b.length - a.length).join("|");

// Ordered from most to least specific; earlier matches win over overlapping later ones
const RULES: Rule[] = [
  {
    re: new RegExp(`(${keys(RELATIVE_WEEK)})の?([${WEEKDAYS}])曜日?`, "gi"),
    resolve: (m, ref) => {
      const d = addDays(weekStart(ref), RELATIVE_WEEK[m[1]!.toLowerCase()]! * 7 + WEEKDAYS.indexOf(m[2]!));
      return [d, d];
    },
  },
  {
    re: new RegExp(`(last|this|next) (${EN_WEEKDAYS.join("|")})`, "gi"),
    resolve: (m, ref) => {
      const offset = { last: -1, this: 0, next: 1 }[m[1]!.toLowerCase() as "last" | "this" | "next"];
      const d = addDays(weekStart(ref), offset * 7 + EN_WEEKDAYS.indexOf(m[2]!.toLowerCase()));
      return [d, d];
    },
  },
  {
    re: new RegExp(`${NUM}\\s*日(前|後)`, "g"),
    resolve: (m, ref) => {
      const n = parseNumber(m[1]!);
      if (Number.isNaN(n)) return null;
      const d = addDays(ref, m[2] === "前" ? -n : n);
      return [d, d];
    },
  },
  {
    re: new RegExp(`${NUM}\\s*週間?(前|後)`, "g"),
    resolve: (m, ref) => {
      const n = parseNumber(m[1]!);
      if (Number.isNaN(n)) return null;
      const start = addDays(weekStart(ref), (m[2] === "前" ? -n : n) * 7);
      return [start, addDays(start, 6)];
    },
  },
  {
    re: new RegExp(`${NUM}\\s*[かヶカヵケ箇]?月(前|後)`, "g"),
    resolve: (m, ref) => {
      const n = parseNumber(m[1]!);
      return Number.isNaN(n) ? null : monthRange(ref, m[2] === "前" ? -n : n);
    },
  },
  {
    re: new RegExp(`${NUM}\\s*年(前|後)`, "g"),
    resolve: (m, ref) => {
      const n = parseNumber(m[1]!);
      return Number.isNaN(n) ? null : yearRange(ref, m[2] === "前" ? -n : n);
    },
  },
  {
    re: /(\d+) (day|week|month|year)s? (ago|later)/gi,
    resolve: (m, ref) => {
      const n = Number(m[1]) * (m[3]!.toLowerCase() === "ago" ? -1 : 1);
      switch (m[2]!.toLowerCase()) {
        case "day": {
          const d = addDays(ref, n);
          return [d, d];
        }
        case "week": {
          const start = addDays(weekStart(ref), n * 7);
          return [start, addDays(start, 6)];
        }
        case "month":
          return monthRange(ref, n);
        default:
          return yearRange(ref, n);
      }
    },
  },
  {
    re: new RegExp(keys(RELATIVE_WEEK), "gi"),
    resolve: (m, ref) => {
      const start = addDays(weekStart(ref), RELATIVE_WEEK[m[0].toLowerCase()]! * 7);
      return [start, addDays(start, 6)];
    },
  },
  { re: new RegExp(keys(RELATIVE_MONTH), "gi"), resolve: (m, ref) => monthRange(ref, RELATIVE_MONTH[m[0].toLowerCase()]!) },
  { re: new RegExp(keys(RELATIVE_YEAR), "gi"), resolve: (m, ref) => yearRange(ref, RELATIVE_YEAR[m[0].toLowerCase()]!) },
  {
    re: new RegExp(keys(RELATIVE_DAY), "gi"),
    resolve: (m, ref) => {
      const d = addDays(ref, RELATIVE_DAY[m[0].toLowerCase()]!);
      return [d, d];
    },
  },
];

/**
 * Finds relative date expressions in `text` and resolves them against `referenceDate` (YYYY-MM-DD, Tokyo).
 * Weeks start on Monday. Example: "先週" on 2026-12-05 → 2026-11-23〜2026-11-29.
 */
export function resolveRelativeDates(text: string, referenceDate: string): DateFact[] {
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
      if (!range) continue;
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
