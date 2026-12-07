import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [solid(), cloudflare()],
  // ui-sdk: keep a single copy of the core shared with @ui-sdk/solid in development
  optimizeDeps: { exclude: ["@ui-sdk/core"] },
});
