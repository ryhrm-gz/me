import { defineConfig } from "vitest/config";

// Unit tests cover pure functions only, so they run in Node without the Cloudflare plugin
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
