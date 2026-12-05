import { useState, type ReactNode } from "react";
import type { Memory } from "./api";

export function TypeBadge({ memory }: { memory: Pick<Memory, "type" | "status"> }) {
  return (
    <span className="badges">
      <span className={`badge type-${memory.type}`}>{memory.type}</span>
      {memory.status !== "active" && <span className={`badge status-${memory.status}`}>{memory.status}</span>}
    </span>
  );
}

export function MemoryMeta({ memory }: { memory: Memory }) {
  return (
    <div className="meta">
      {memory.topic_key && <code>{memory.topic_key}</code>}
      {memory.event_at && <span>📅 {memory.event_at}</span>}
      {memory.pinned && <span>📌 pinned</span>}
      <span>updated {memory.updated_at}</span>
      <span>from {memory.source}</span>
    </div>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return <p className="error">{error instanceof Error ? error.message : String(error)}</p>;
}

export type MemoryDraft = Pick<Memory, "summary" | "content" | "topic_key" | "search_queries" | "event_at" | "pinned">;

/** Edit form for an existing memory. Only the fields that apply to its type are shown. */
export function MemoryEditor({
  memory,
  onSave,
  onCancel,
  saveLabel = "Save",
}: {
  memory: Memory;
  onSave: (draft: MemoryDraft) => Promise<void>;
  onCancel: () => void;
  saveLabel?: string;
}) {
  const keyed = memory.type === "fact" || memory.type === "instruction";
  const [summary, setSummary] = useState(memory.summary);
  const [content, setContent] = useState(memory.content);
  const [topicKey, setTopicKey] = useState(memory.topic_key ?? "");
  const [queries, setQueries] = useState(memory.search_queries.join("\n"));
  const [eventAt, setEventAt] = useState(memory.event_at ?? "");
  const [pinned, setPinned] = useState(memory.pinned);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave({
        summary,
        content,
        topic_key: keyed ? topicKey.trim() || null : memory.topic_key,
        search_queries: queries.split("\n").map((q) => q.trim()).filter(Boolean),
        event_at: memory.type === "event" ? eventAt.trim() || null : memory.event_at,
        pinned,
      });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="editor">
      <Field label="Summary">
        <input value={summary} onChange={(e) => setSummary(e.target.value)} />
      </Field>
      <Field label="Content">
        <textarea rows={3} value={content} onChange={(e) => setContent(e.target.value)} />
      </Field>
      {keyed && (
        <Field label="Topic key">
          <input value={topicKey} placeholder="category.subject" onChange={(e) => setTopicKey(e.target.value)} />
        </Field>
      )}
      {memory.type === "event" && (
        <Field label="Date (Asia/Tokyo)">
          <input value={eventAt} placeholder="YYYY-MM-DD or YYYY-MM-DD HH:mm" onChange={(e) => setEventAt(e.target.value)} />
        </Field>
      )}
      <Field label="Search queries (one per line, up to 5)">
        <textarea rows={3} value={queries} onChange={(e) => setQueries(e.target.value)} />
      </Field>
      <label className="check">
        <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} /> Pinned
      </label>
      <ErrorText error={error} />
      <div className="actions">
        <button className="primary" disabled={busy} onClick={save}>
          {saveLabel}
        </button>
        <button disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

/** Patch containing only the fields that differ from the original. */
export function diffDraft(memory: Memory, draft: MemoryDraft): Partial<MemoryDraft> {
  const patch: Partial<MemoryDraft> = {};
  if (draft.summary !== memory.summary) patch.summary = draft.summary;
  if (draft.content !== memory.content) patch.content = draft.content;
  if (draft.topic_key !== memory.topic_key) patch.topic_key = draft.topic_key;
  if (draft.event_at !== memory.event_at) patch.event_at = draft.event_at;
  if (draft.pinned !== memory.pinned) patch.pinned = draft.pinned;
  if (draft.search_queries.join("\n") !== memory.search_queries.join("\n")) patch.search_queries = draft.search_queries;
  return patch;
}
