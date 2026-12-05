import { tokyoToday } from "./dates";
import { indexMemories, unindexMemories } from "./embed";
import { extractMemories, normalizeExtracted, type ExtractedMemory } from "./extract";
import { activeTopicKeys, saveMessage, storeExtracted, toView, type MemoryView } from "./store";
import { verifyMemories } from "./verify";

export const MAX_REMEMBER_CHARS = 20_000;

export type RememberResult = {
  saved: MemoryView[];
  changes: string[];
  already_remembered?: boolean;
};

/**
 * remember: save the original text → extract and classify → verify → store with versioning →
 * embed in the background (§7.1).
 */
export async function remember(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, content: string, source: string): Promise<RememberResult> {
  const text = content.trim();
  const message = await saveMessage(env, `remember:${source}`, text);
  if (message.processed) return { saved: [], changes: [], already_remembered: true };

  const today = tokyoToday();
  const keys = await activeTopicKeys(env);
  const extracted = compact(await extractMemories(env, text, today, keys));
  const verified = compact(await verifyMemories(env, text, today, extracted));

  const result = await storeExtracted(env, verified, { source, sourceMessageIds: [message.id] });

  const toIndex = result.saved.filter((m) => m.status === "active");
  if (toIndex.length > 0 || result.supersededIds.length > 0) {
    ctx.waitUntil(
      (async () => {
        await indexMemories(env, toIndex);
        await unindexMemories(env, result.supersededIds);
      })().catch((e) => console.error("indexing after remember failed", e instanceof Error ? e.name : "unknown")),
    );
  }

  return { saved: result.saved.map(toView), changes: result.changes };
}

function compact(items: ExtractedMemory[]): ExtractedMemory[] {
  return items.map(normalizeExtracted).filter((m): m is ExtractedMemory => m !== null);
}
