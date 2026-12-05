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
});
