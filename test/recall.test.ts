import { describe, expect, it } from "vitest";
import type { Memory } from "../worker/db/schema";
import { rankRows, rrf, searchTerms, splitTerms } from "../worker/memory/recall";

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
