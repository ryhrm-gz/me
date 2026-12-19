import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Responses quote personal data, so the cache lives in the gitignored folder
const CACHE_DIR = new URL("./local/cache/", import.meta.url).pathname;

export type Call = { model: string; ms: number; input: any; output?: any; error?: string };
type Run = (model: string, input: any, options?: any) => Promise<any>;

/**
 * Changes a model call for one variant: return another model or input, or "fail" to make the call
 * throw, which sends the worker's own code down its fallback path.
 */
export type Rewrite = (model: string, input: any) => { model: string; input: any } | "fail" | undefined;

/** Wraps the real AI binding: applies the variant, records every call, and caches responses on disk. */
export function evalAi(real: { run: Run }, o: { rewrite?: Rewrite; round: number; calls: Call[] }): { run: Run } {
  mkdirSync(CACHE_DIR, { recursive: true });
  return {
    async run(model, input, options = {}) {
      const changed = o.rewrite?.(model, input);
      if (changed === "fail") throw new Error("disabled by the variant");
      if (changed) ({ model, input } = changed);

      // `round` separates repeated runs, so that --repeat measures variance instead of the cache
      const key = createHash("sha256").update(JSON.stringify([model, input, o.round])).digest("hex");
      const file = `${CACHE_DIR}${key}.json`;
      if (existsSync(file)) {
        const { ms, output } = JSON.parse(readFileSync(file, "utf8"));
        o.calls.push({ model, ms, input, output });
        return output;
      }

      // An AbortSignal cannot cross the platform proxy, and it would also count the time spent waiting
      // for a slot, so calls run to completion here and slow ones are reported against the worker's timeouts
      const { signal: _, ...rest } = options;
      for (let attempt = 0; ; attempt++) {
        if (rest.gateway) await gatewaySlot();
        const start = performance.now();
        try {
          const output = await real.run(model, input, rest);
          const ms = Math.round(performance.now() - start);
          writeFileSync(file, JSON.stringify({ ms, output }));
          o.calls.push({ model, ms, input, output });
          return output;
        } catch (e) {
          const error = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 200) : "unknown";
          if (/rate limit/i.test(error) && attempt < 5) {
            nextSlot = Math.max(nextSlot, Date.now() + 60_000);
            continue;
          }
          o.calls.push({ model, ms: Math.round(performance.now() - start), input, error });
          throw e;
        }
      }
    },
  };
}

// The gateway and its rate limit are shared with production, so evaluation calls are spaced out
const SLOT_MS = 2_400;
let nextSlot = 0;
async function gatewaySlot(): Promise<void> {
  for (;;) {
    const now = Date.now();
    if (now >= nextSlot) {
      nextSlot = now + SLOT_MS;
      return;
    }
    await new Promise((r) => setTimeout(r, nextSlot - now));
  }
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

export const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
export function percentile(xs: number[], p: number): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}
export const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
