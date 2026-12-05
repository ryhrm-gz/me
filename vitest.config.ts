import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Unit tests cover pure functions and the Hono app, so they run in Node without the Cloudflare plugin
export default defineConfig({
  resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("./test/stubs/cloudflare-workers.ts", import.meta.url)) } },
  test: {
    include: ["test/**/*.test.ts"],
    // Inlined so that its "cloudflare:workers" import goes through the alias above
    server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
  },
});
