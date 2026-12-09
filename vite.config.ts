import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";
import { cloudflare } from "@cloudflare/vite-plugin";

function mockPreviewPlugin(): Plugin {
  return {
    name: "me-mock-preview",
    apply: "serve",
    transformIndexHtml(html) {
      return html
        .replace("<title>me</title>", "<title>me (mock)</title>")
        .replace('src="/src/main.tsx"', 'src="/src/mock/main.tsx"');
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === "/auth/admin/login" && req.method === "GET") {
          res.statusCode = 302;
          res.setHeader("Location", "/");
          res.end();
          return;
        }
        if (url.pathname === "/auth/admin/logout" && req.method === "POST") {
          res.statusCode = 302;
          res.setHeader("Location", "/?auth=signed-out");
          res.end();
          return;
        }
        if (url.pathname === "/authorize" && req.method === "GET") {
          try {
            const mod = (await server.ssrLoadModule("/worker/consent.ts")) as typeof import("./worker/consent");
            const write = url.searchParams.get("write") !== "0";
            const html = mod.renderConsentPage({
              clientName: url.searchParams.get("client") ?? "Claude Desktop",
              clientId: "cl_01jfa8m2k9p3w4q7r5t6",
              redirectUri: "http://localhost:6274/oauth/callback",
              requestedScopes: write ? ["memory:read", "memory:write"] : ["memory:read"],
              handle: "mock-consent-handle",
            });
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(html);
          } catch (err) {
            next(err);
          }
          return;
        }
        if (url.pathname === "/authorize" && req.method === "POST") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(
            `<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>Mock Authorization</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5}</style></head><body><h1>Approved (mock)</h1><p>In mock mode, OAuth approval stops here without contacting GitHub.</p><p><a href="/authorize">Back to consent preview</a> · <a href="/">Back to admin UI</a></p></body></html>`,
          );
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const isMock = command === "serve" && mode === "mock";
  return {
    plugins: isMock ? [solid(), mockPreviewPlugin()] : [solid(), cloudflare()],
    // ui-sdk: keep a single copy of the core shared with @ui-sdk/solid in development
    optimizeDeps: { exclude: ["@ui-sdk/core"] },
  };
});
