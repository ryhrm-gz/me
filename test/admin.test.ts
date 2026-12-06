import { describe, expect, it } from "vitest";
import { adminApi } from "../worker/admin";

const emptyDb = {
  prepare: () => ({
    bind: () => ({
      all: async () => ({ results: [] }),
      raw: async () => [],
      run: async () => ({ success: true }),
    }),
  }),
};

const env = { DB: emptyDb } as never;

const invalidDates = ["2026-02-31", "2026-02-29", "2026-99-99", "2026-12-05 25:00", "2026-12-05T12:60"];

describe("adminApi event_at validation", () => {
  it("rejects non-existent calendar dates and invalid times on POST /memories", async () => {
    for (const event_at of invalidDates) {
      const res = await adminApi.request(
        "/memories",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "event", summary: "test event", event_at }),
        },
        env,
      );
      expect(res.status, event_at).toBe(400);
      const body = (await res.json()) as { error: string; issues?: { event_at?: string[] } };
      expect(body.error).toBe("invalid_request");
      expect(body.issues?.event_at?.length).toBeGreaterThan(0);
    }
  });

  it("rejects non-existent calendar dates and invalid times on PATCH /memories/:id", async () => {
    for (const event_at of invalidDates) {
      const res = await adminApi.request(
        "/memories/m1",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event_at }),
        },
        env,
      );
      expect(res.status, event_at).toBe(400);
      const body = (await res.json()) as { error: string; issues?: { event_at?: string[] } };
      expect(body.error).toBe("invalid_request");
      expect(body.issues?.event_at?.length).toBeGreaterThan(0);
    }
  });

  it("accepts valid calendar dates and null on PATCH /memories/missing before DB lookup", async () => {
    for (const event_at of ["2024-02-29", "2026-12-05 09:30", null]) {
      const res = await adminApi.request(
        "/memories/missing",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event_at }),
        },
        env,
      );
      expect(res.status, String(event_at)).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });
});
