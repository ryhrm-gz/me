// Entry point: node eval/run.mjs <recall|remember> [options]. See eval/README.md.
import { readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import { runnerImport } from "vite";
import { getPlatformProxy } from "wrangler";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    variants: { type: "string" },
    repeat: { type: "string", default: "1" },
    distractors: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
  },
});
const suite = positionals[0];
if (suite !== "recall" && suite !== "remember") {
  console.error("usage: node eval/run.mjs <recall|remember> [--variants a,b] [--repeat n] [--distractors] [--verbose]");
  process.exit(1);
}

const root = new URL("../", import.meta.url).pathname;
const gatewayId = parseEnv(readFileSync(`${root}.dev.vars`, "utf8")).AI_GATEWAY_ID;
if (!gatewayId) throw new Error("AI_GATEWAY_ID is missing in .dev.vars");

const proxy = await getPlatformProxy({ configPath: `${root}eval/wrangler.jsonc`, persist: false });
try {
  // Vite resolves the worker's extensionless TypeScript imports
  const { module } = await runnerImport(`${root}eval/${suite}.ts`, { root, configFile: false, logLevel: "error" });
  await module.run({
    ai: proxy.env.AI,
    gatewayId,
    only: values.variants?.split(","),
    repeat: Number(values.repeat),
    distractors: values.distractors,
    verbose: values.verbose,
  });
} finally {
  await proxy.dispose();
}
