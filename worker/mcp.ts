import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";

const REQUIRED_SCOPE = "memory:read";

function buildServer(): McpServer {
  const server = new McpServer({ name: "me", version: "0.1.0" });

  // Connectivity check: reports the calling client and its granted scopes
  server.registerTool(
    "whoami",
    { description: "Show the authenticated client and its granted scopes" },
    async (ctx) => {
      const auth = ctx.http?.authInfo;
      return { content: [{ type: "text", text: JSON.stringify({ clientId: auth?.clientId, scopes: auth?.scopes }) }] };
    },
  );

  // Schema check: input is validated by Valibot
  server.registerTool(
    "echo",
    {
      description: "Echo back the given text",
      inputSchema: toStandardJsonSchema(v.object({ text: v.pipe(v.string(), v.maxLength(1000)) })),
    },
    async ({ text }) => ({ content: [{ type: "text", text }] }),
  );

  return server;
}

const handler = createMcpHandler(buildServer);

// TODO: align this with the ctx.auth type exported by @cloudflare/workers-oauth-provider
type GrantAuth = { scope?: string[] | string; clientId?: string; token?: string };

function toScopes(scope: GrantAuth["scope"]): string[] {
  if (Array.isArray(scope)) return scope;
  return scope ? scope.split(" ") : [];
}

export const mcpApiHandler = {
  async fetch(request: Request, _env: Env, ctx: ExecutionContext & { auth?: GrantAuth }): Promise<Response> {
    const scopes = toScopes(ctx.auth?.scope);

    // workers-oauth-provider advertises requiredScopes but does not enforce them
    if (!scopes.includes(REQUIRED_SCOPE)) {
      return new Response(JSON.stringify({ error: "insufficient_scope" }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${REQUIRED_SCOPE}"`,
        },
      });
    }

    return handler.fetch(request, {
      authInfo: { token: ctx.auth?.token ?? "", clientId: ctx.auth?.clientId ?? "", scopes },
    });
  },
};
