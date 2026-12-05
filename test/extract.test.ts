import { describe, expect, it } from "vitest";
import { normalizeExtracted } from "../worker/memory/extract";

const base = { type: "fact" as const, topic_key: "tools.editor", summary: " Zed ", content: "", search_queries: ["a", "a", "b"], event_at: "2026-01-01" };

describe("normalizeExtracted", () => {
  it("trims, fills content, dedupes queries, and clears event_at on non-events", () => {
    expect(normalizeExtracted(base)).toEqual({ ...base, summary: "Zed", content: "Zed", search_queries: ["a", "b"], event_at: null });
  });

  it("drops invalid keys and keys on unkeyed types", () => {
    expect(normalizeExtracted({ ...base, topic_key: "Tools Editor" })?.topic_key).toBeNull();
    expect(normalizeExtracted({ ...base, type: "event", topic_key: "life.trip" })?.topic_key).toBeNull();
  });

  it("rejects empty summaries", () => {
    expect(normalizeExtracted({ ...base, summary: "  " })).toBeNull();
  });
});
