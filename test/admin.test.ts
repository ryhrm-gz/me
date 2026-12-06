import { describe, expect, it, vi } from "vitest";

const { getMemoryMock, createMemoryDirectMock } = vi.hoisted(() => ({
  getMemoryMock: vi.fn(async () => undefined),
  createMemoryDirectMock: vi.fn(async () => ({ saved: [], supersededIds: [], changes: [] })),
}));

vi.mock("../worker/memory/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/memory/store")>();
  return {
    ...actual,
    getMemory: getMemoryMock,
    createMemoryDirect: createMemoryDirectMock,
  };
});

import { adminApi } from "../worker/admin";

const env = {} as Env;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

const invalidDates = [
  "2026-02-31",
  "2026-02-29",
  "2026-99-99",
  "2026-12-05 25:00",
  "2026-12-05T12:60",
  // Strict admin UI format rejects seconds/timezone even though parseTokyoDateTime accepts them for LLM extraction
  "2026-12-05T09:30:00",
  "2026-12-05T09:30+09:00",
];

describe("adminApi event_at validation", () => {
  it.each(invalidDates)("rejects invalid event_at on POST /memories: %s", async (event_at) => {
    const res = await adminApi.request(
      "/memories",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "event", summary: "test event", event_at }),
      },
      env,
      ctx,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues?: { event_at?: string[] } };
    expect(body.error).toBe("invalid_request");
    expect(body.issues?.event_at?.length).toBeGreaterThan(0);
  });

  it.each([
    ["2024-02-29", "2024-02-29"],
    [" 2026-12-05 ", "2026-12-05"],
    ["2026-12-05T09:30", "2026-12-05T09:30"],
    ["2026-12-05 09:30", "2026-12-05 09:30"],
    [null, null],
  ] as const)("accepts and trims valid event_at on POST /memories: %s", async (event_at, expected) => {
    createMemoryDirectMock.mockClear();
    const res = await adminApi.request(
      "/memories",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "event", summary: "test event", event_at }),
      },
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(createMemoryDirectMock).toHaveBeenCalledWith(env, expect.objectContaining({ event_at: expected }));
  });

  it.each(invalidDates)("rejects invalid event_at on PATCH /memories/:id: %s", async (event_at) => {
    const res = await adminApi.request(
      "/memories/m1",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event_at }),
      },
      env,
      ctx,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues?: { event_at?: string[] } };
    expect(body.error).toBe("invalid_request");
    expect(body.issues?.event_at?.length).toBeGreaterThan(0);
  });

  it.each(["2024-02-29", " 2026-12-05 ", "2026-12-05T09:30", "2026-12-05 09:30", null])(
    "accepts valid event_at on PATCH /memories/missing before store lookup: %s",
    async (event_at) => {
      getMemoryMock.mockClear();
      const res = await adminApi.request(
        "/memories/missing",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event_at }),
        },
        env,
        ctx,
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
      expect(getMemoryMock).toHaveBeenCalledWith(env, "missing");
    },
  );
});
