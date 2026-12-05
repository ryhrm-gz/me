import { describe, expect, it } from "vitest";
import type { Memory } from "../worker/db/schema";
import { formatProfile } from "../worker/memory/context";

let seq = 0;
const mem = (p: Partial<Memory>): Memory => ({
  id: `m${++seq}`,
  type: "fact",
  topicKey: null,
  summary: "s",
  content: "c",
  searchQueries: [],
  eventAt: null,
  status: "active",
  supersededBy: null,
  pinned: false,
  source: "admin",
  sourceMessageIds: null,
  embeddingModel: null,
  createdAt: seq,
  updatedAt: seq,
  ...p,
});

describe("formatProfile", () => {
  it("orders instructions, pinned, then categories", () => {
    const text = formatProfile([
      mem({ topicKey: "hobby.outdoor", summary: "登山が好き" }),
      mem({ topicKey: "work.role", summary: "エンジニア" }),
      mem({ topicKey: "tools.os", summary: "macOS", pinned: true }),
      mem({ type: "instruction", topicKey: "pref.answer_language", summary: "日本語で答える" }),
    ]);
    const order = ["日本語で答える", "## Pinned", "macOS", "## Work", "エンジニア", "## Hobby", "登山が好き"].map((s) => text.indexOf(s));
    expect(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1]!))).toBe(true);
  });

  it("drops the oldest unpinned facts first when over the limit", () => {
    const rows = [
      mem({ topicKey: "work.a", summary: "old fact".padEnd(200, "."), updatedAt: 1 }),
      mem({ topicKey: "work.b", summary: "new fact".padEnd(200, "."), updatedAt: 100 }),
      mem({ topicKey: "work.c", summary: "pinned fact".padEnd(200, "."), pinned: true, updatedAt: 0 }),
    ];
    const text = formatProfile(rows, 900);
    expect(text).not.toContain("old fact");
    expect(text).toContain("new fact");
    expect(text).toContain("pinned fact");
    expect(text).toContain("1 older entries omitted");
    expect(text.length).toBeLessThanOrEqual(900);
  });
});
