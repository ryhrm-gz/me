import { describe, expect, it } from "vitest";
import { mcpApiHandler } from "../worker/mcp";

const env = { ALLOWED_GITHUB_USER_ID: "12345" } as Env;

function ctx(props: unknown, scope: string[]) {
  return { props, auth: { scope, clientId: "client-1", token: "t" }, waitUntil() {}, passThroughOnException() {} } as never;
}

async function listTools(props: unknown, scope: string[]): Promise<{ status: number; tools?: string[] }> {
  const request = new Request("https://me.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const res = await mcpApiHandler.fetch(request, env, ctx(props, scope));
  if (!res.ok) return { status: res.status };
  const text = await res.text();
  const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  return { status: res.status, tools: json.result.tools.map((t: { name: string }) => t.name).sort() };
}

async function callTool(name: string, args: Record<string, unknown>) {
  const request = new Request("https://me.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = await mcpApiHandler.fetch(request, env, ctx({ githubUserId: "12345" }, ["memory:read"]));
  const text = await res.text();
  const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  return { status: res.status, result: json.result as { isError?: boolean; content: { type: string; text: string }[] } };
}

describe("mcpApiHandler", () => {
  it("rejects tokens whose GitHub ID is missing or not allowed", async () => {
    expect((await listTools({ githubLogin: "someone" }, ["memory:read"])).status).toBe(401);
    expect((await listTools({ githubUserId: "999" }, ["memory:read"])).status).toBe(401);
  });

  it("requires memory:read", async () => {
    expect((await listTools({ githubUserId: "12345" }, [])).status).toBe(403);
  });

  it("registers write tools only with memory:write", async () => {
    expect((await listTools({ githubUserId: "12345" }, ["memory:read"])).tools).toEqual(["get_context", "list", "recall", "whoami"]);
    expect((await listTools({ githubUserId: "12345" }, ["memory:read", "memory:write"])).tools).toEqual([
      "forget",
      "get_context",
      "list",
      "recall",
      "remember",
      "whoami",
    ]);
  });

  it("returns an error when recall receives a non-existent reference_date", async () => {
    const res = await callTool("recall", { query: "昨日何した？", reference_date: "2026-02-31" });
    expect(res.status).toBe(200);
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0]?.text).toContain("invalid reference_date");
  });
});
