import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SECURITY_HEADERS } from "../worker/headers";
import { mcpApiHandler } from "../worker/mcp";
import type { ExtractedMemory } from "../worker/memory/extract";
import { ADMIN_SOURCE, getMemory, storeExtracted, type MemoryView } from "../worker/memory/store";
import { createTestD1 } from "./helpers/d1";

const baseEnv = { ALLOWED_GITHUB_USER_ID: "12345" } as Env;

function makeCtx(props: unknown, scope: string[] | string, pending: Promise<unknown>[] = []) {
  return {
    props,
    auth: { scope, clientId: "client-1", token: "t" },
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as never;
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  opts: {
    env?: Env;
    props?: unknown;
    scope?: string[] | string;
    pending?: Promise<unknown>[];
  } = {},
) {
  const request = new Request("https://me.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const res = await mcpApiHandler.fetch(
    request,
    opts.env ?? baseEnv,
    makeCtx(opts.props ?? { githubUserId: "12345" }, opts.scope ?? ["memory:read"], opts.pending),
  );
  if (!res.ok) return { status: res.status, result: null };
  const text = await res.text();
  const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  return { status: res.status, result: json.result };
}

async function listTools(props: unknown, scope: string[] | string): Promise<{ status: number; tools?: string[] }> {
  const res = await rpc("tools/list", {}, { props, scope });
  if (!res.result) return { status: res.status };
  return { status: res.status, tools: (res.result.tools as { name: string }[]).map((t) => t.name).sort() };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  opts: { env?: Env; scope?: string[] | string; pending?: Promise<unknown>[] } = {},
) {
  const res = await rpc("tools/call", { name, arguments: args }, opts);
  return {
    status: res.status,
    result: res.result as { isError?: boolean; content: { type: string; text: string }[] },
  };
}

const mem = (over: Partial<ExtractedMemory> = {}): ExtractedMemory => ({
  type: "fact",
  topic_key: "tools.editor",
  summary: "Zed",
  content: "Zed を使っている",
  search_queries: ["エディタは？"],
  event_at: null,
  ...over,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("mcpApiHandler", () => {
  it("rejects tokens whose GitHub ID is missing or not allowed", async () => {
    expect((await listTools({ githubLogin: "someone" }, ["memory:read"])).status).toBe(401);
    expect((await listTools({ githubUserId: "999" }, ["memory:read"])).status).toBe(401);
  });

  it("requires memory:read", async () => {
    expect((await listTools({ githubUserId: "12345" }, [])).status).toBe(403);
  });

  it("registers write tools only with memory:write (supports array and space-separated scope strings)", async () => {
    expect((await listTools({ githubUserId: "12345" }, ["memory:read"])).tools).toEqual(["get_context", "list", "recall", "whoami"]);
    expect((await listTools({ githubUserId: "12345" }, ["memory:read", "memory:write"])).tools).toEqual([
      "forget",
      "get_context",
      "list",
      "recall",
      "remember",
      "whoami",
    ]);
    expect((await listTools({ githubUserId: "12345" }, "memory:read memory:write")).tools).toEqual([
      "forget",
      "get_context",
      "list",
      "recall",
      "remember",
      "whoami",
    ]);
  });

  it("returns an error when recall receives a non-existent reference_date or whitespace query", async () => {
    const badDate = await callTool("recall", { query: "昨日何した？", reference_date: "2026-02-31" });
    expect(badDate.status).toBe(200);
    expect(badDate.result.isError).toBe(true);
    expect(badDate.result.content[0]?.text).toContain("invalid reference_date");

    const blankQuery = await callTool("recall", { query: "   \n\t " });
    expect(blankQuery.status).toBe(200);
    expect(blankQuery.result.isError).toBe(true);
    expect(blankQuery.result.content[0]?.text).toContain("query is empty");
  });

  it("whoami returns authenticated clientId and granted scopes", async () => {
    const res = await callTool("whoami", {}, { scope: ["memory:read", "memory:write"] });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.result.content[0]!.text)).toEqual({
      clientId: "client-1",
      scopes: ["memory:read", "memory:write"],
    });
  });

  it("get_context tool and me://profile resource return the same profile from D1", async () => {
    const env = { ALLOWED_GITHUB_USER_ID: "12345", DB: createTestD1() } as Env;
    await storeExtracted(
      env,
      [
        mem({ type: "instruction", topic_key: "pref.lang", summary: "日本語で答える" }),
        mem({ type: "fact", topic_key: "tools.editor", summary: "Zed" }),
      ],
      { source: ADMIN_SOURCE, sourceMessageIds: [] },
    );

    const toolRes = await callTool("get_context", {}, { env });
    const profileText = toolRes.result.content[0]!.text;
    expect(profileText).toContain("日本語で答える");
    expect(profileText).toContain("- Zed");

    const resRead = await rpc("resources/read", { uri: "me://profile" }, { env });
    expect(resRead.status).toBe(200);
    expect(resRead.result.contents).toEqual([{ uri: "me://profile", mimeType: "text/markdown", text: profileText }]);
  });

  it("list defaults to active status and supports type, status, limit, and cursor", async () => {
    const env = { ALLOWED_GITHUB_USER_ID: "12345", DB: createTestD1() } as Env;
    let now = Date.UTC(2026, 11, 1, 0, 0, 0);
    vi.spyOn(Date, "now").mockImplementation(() => (now += 1_000));

    await storeExtracted(env, [mem({ topic_key: "tools.a", summary: "F1" })], { source: ADMIN_SOURCE, sourceMessageIds: [] });
    await storeExtracted(env, [mem({ type: "event", topic_key: null, summary: "E1" })], { source: ADMIN_SOURCE, sourceMessageIds: [] });
    await storeExtracted(env, [mem({ topic_key: "tools.b", summary: "F2" })], { source: ADMIN_SOURCE, sourceMessageIds: [] });
    await storeExtracted(env, [mem({ type: "instruction", topic_key: "pref.a", summary: "PendingInstr" })], {
      source: "client-1",
      sourceMessageIds: ["m1"],
    });

    const page1 = JSON.parse((await callTool("list", { type: "fact", limit: 1 }, { env })).result.content[0]!.text) as {
      items: MemoryView[];
      cursor: string | null;
    };
    expect(page1.items.map((m) => m.summary)).toEqual(["F2"]);
    expect(page1.cursor).toBeTruthy();

    const page2 = JSON.parse(
      (await callTool("list", { type: "fact", limit: 1, cursor: page1.cursor! }, { env })).result.content[0]!.text,
    ) as { items: MemoryView[]; cursor: string | null };
    expect(page2.items.map((m) => m.summary)).toEqual(["F1"]);
    expect(page2.cursor).toBeNull();

    const pendingList = JSON.parse((await callTool("list", { status: "pending" }, { env })).result.content[0]!.text) as {
      items: MemoryView[];
    };
    expect(pendingList.items.map((m) => m.summary)).toEqual(["PendingInstr"]);
  });

  it("remember validates content, attaches pending approval note for instructions, and detects duplicates", async () => {
    const db = createTestD1();
    const pending: Promise<unknown>[] = [];
    const deleteByIds = vi.fn(async () => ({}));
    const upsert = vi.fn(async () => ({}));
    const aiRun = vi.fn(async (_model: string, input: unknown) => {
      if (typeof input === "object" && input !== null && "text" in input) {
        const texts = (input as { text: string[] }).text;
        return { data: texts.map(() => [0.1, 0.2]) };
      }
      const { messages } = input as { messages: { role: string; content: string }[] };
      const payload = JSON.parse(messages[1]!.content) as Record<string, unknown>;
      if ("candidates" in payload) {
        const candidates = payload.candidates as unknown[];
        return {
          response: {
            results: candidates.map((_, index) => ({ index, verdict: "pass", reason: "ok", fixed: null })),
          },
        };
      }
      return {
        response: {
          memories: [
            mem({ type: "fact", topic_key: "tools.editor", summary: "Zed" }),
            mem({ type: "instruction", topic_key: "pref.lang", summary: "日本語で答える", content: "日本語で答える" }),
          ],
        },
      };
    });
    const env = {
      ALLOWED_GITHUB_USER_ID: "12345",
      DB: db,
      AI: { run: aiRun },
      AI_GATEWAY_ID: "gw-test",
      VECTORIZE: { upsert, deleteByIds },
    } as unknown as Env;

    const blank = await callTool("remember", { content: "  \n " }, { env, scope: ["memory:read", "memory:write"], pending });
    expect(blank.result.isError).toBe(true);
    expect(blank.result.content[0]!.text).toContain("content is empty");

    const first = await callTool(
      "remember",
      { content: "Zed を使っていて、日本語で答えてほしい" },
      { env, scope: ["memory:read", "memory:write"], pending },
    );
    expect(first.result.isError).toBeUndefined();
    const body = JSON.parse(first.result.content[0]!.text) as { saved: MemoryView[]; note?: string };
    expect(body.saved).toHaveLength(2);
    expect(body.note).toContain("1 response preference(s) are pending");
    await Promise.all(pending.splice(0));

    const dup = await callTool(
      "remember",
      { content: "Zed を使っていて、日本語で答えてほしい" },
      { env, scope: ["memory:read", "memory:write"], pending },
    );
    expect(dup.result.content[0]!.text).toBe("This exact content was already remembered. Nothing changed.");
  });

  it("forget deletes active memory, schedules Vectorize cleanup, logs unindex failures safely, and errors on missing ID", async () => {
    const db = createTestD1();
    const deleteByIds = vi.fn(async () => ({}));
    const env = {
      ALLOWED_GITHUB_USER_ID: "12345",
      DB: db,
      VECTORIZE: { upsert: vi.fn(async () => ({})), deleteByIds },
    } as unknown as Env;
    const saved = (await storeExtracted(env, [mem()], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;
    const pending: Promise<unknown>[] = [];

    const ok = await callTool("forget", { id: saved.id }, { env, scope: ["memory:read", "memory:write"], pending });
    expect(ok.result.isError).toBeUndefined();
    expect(ok.result.content[0]!.text).toBe(`Forgot ${saved.id}`);
    expect((await getMemory(env, saved.id))?.status).toBe("deleted");
    await Promise.all(pending.splice(0));
    expect(deleteByIds).toHaveBeenCalledWith([saved.id]);

    const missing = await callTool("forget", { id: saved.id }, { env, scope: ["memory:read", "memory:write"], pending });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content[0]!.text).toBe(`No memory with id ${saved.id}`);

    // Unindex failure during forget is caught without unhandled rejection
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const saved2 = (await storeExtracted(env, [mem({ topic_key: "work.role", summary: "Eng" })], { source: ADMIN_SOURCE, sourceMessageIds: [] })).saved[0]!;
    deleteByIds.mockRejectedValueOnce(new Error("vectorize unavailable"));
    const ok2 = await callTool("forget", { id: saved2.id }, { env, scope: ["memory:read", "memory:write"], pending });
    expect(ok2.result.isError).toBeUndefined();
    await Promise.all(pending.splice(0));
    expect(errSpy).toHaveBeenCalledWith("vector delete after forget failed");
  });
});

function expectMcpSecurityHeaders(headers: Headers, expectedCacheControl?: string) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(headers.get(name)).toBe(value);
  }
  if (expectedCacheControl !== undefined) {
    expect(headers.get("Cache-Control")).toBe(expectedCacheControl);
  }
}

describe("mcpApiHandler security headers", () => {
  it("sets Cache-Control: no-store and security headers on 401 and 403 while preserving WWW-Authenticate", async () => {
    const unauthReq = new Request("https://me.example/mcp", { method: "POST" });
    const res401 = await mcpApiHandler.fetch(unauthReq, baseEnv, makeCtx({ githubUserId: "999" }, ["memory:read"]));
    expect(res401.status).toBe(401);
    expect(res401.headers.get("WWW-Authenticate")).toBe(`Bearer error="invalid_token"`);
    expectMcpSecurityHeaders(res401.headers, "no-store");

    const res403 = await mcpApiHandler.fetch(unauthReq, baseEnv, makeCtx({ githubUserId: "12345" }, []));
    expect(res403.status).toBe(403);
    expect(res403.headers.get("WWW-Authenticate")).toBe(`Bearer error="insufficient_scope", scope="memory:read"`);
    expectMcpSecurityHeaders(res403.headers, "no-store");
  });

  it("prepends no-store on SSE responses while keeping no-transform and security headers", async () => {
    const req = new Request("https://me.example/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const res = await mcpApiHandler.fetch(req, baseEnv, makeCtx({ githubUserId: "12345" }, ["memory:read"]));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expectMcpSecurityHeaders(res.headers);
    const cacheTokens = (res.headers.get("Cache-Control") ?? "")
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    expect(cacheTokens).toContain("no-store");
    expect(cacheTokens).toContain("no-transform");
    expect(cacheTokens.some((t) => t === "public" || t.startsWith("max-age"))).toBe(false);
    await res.body?.cancel();
  });

  it("sets Cache-Control: no-store and security headers on JSON responses", async () => {
    // 2026-07-28 + Mcp-Method + _meta envelope selects the SDK's per-request JSON transport instead of legacy SSE
    const req = new Request("https://me.example/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      }),
    });
    const res = await mcpApiHandler.fetch(req, baseEnv, makeCtx({ githubUserId: "12345" }, ["memory:read"]));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expectMcpSecurityHeaders(res.headers, "no-store");
  });
});
