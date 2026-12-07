import { fileURLToPath } from "node:url";
import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        // Unit tests cover pure functions and the Hono app, so they run in Node without the Cloudflare plugin
        resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("./test/stubs/cloudflare-workers.ts", import.meta.url)) } },
        test: {
          name: "worker",
          include: ["test/**/*.test.ts"],
          // Inlined so that its "cloudflare:workers" import goes through the alias above
          server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
        },
      },
      {
        plugins: [solid()],
        optimizeDeps: { exclude: ["@ui-sdk/core"] },
        test: {
          name: "admin-ui",
          include: ["src/**/*.test.tsx"],
          environment: "jsdom",
          setupFiles: ["./src/test/setup.ts"],
          css: false,
        },
      },
    ],
  },
});
