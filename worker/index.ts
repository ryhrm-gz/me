import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import app from "./app";
import { withSecurityHeaders } from "./headers";
import { mcpApiHandler } from "./mcp";

// Created lazily on the first request so that the resource URL can come from env.PUBLIC_URL
let provider: OAuthProvider<Env> | undefined;

export default {
  async fetch(request, env, ctx) {
    provider ??= new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpApiHandler,
      defaultHandler: app,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register", // Dynamic Client Registration, for older clients
      clientIdMetadataDocumentEnabled: true,         // CIMD, the registration method recommended by the latest MCP spec
      scopesSupported: ["memory:read", "memory:write"],
      requiredScopes: ["memory:read"],               // Advertised only; enforced in mcpApiHandler
      resourceMetadata: {
        resource: `${env.PUBLIC_URL}/mcp`,
        authorization_servers: [env.PUBLIC_URL],
      },
    });
    return withSecurityHeaders(await provider.fetch(request, env, ctx));
  },
} satisfies ExportedHandler<Env>;
