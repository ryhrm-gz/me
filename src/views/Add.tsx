import { useState } from "react";
import { api, MEMORY_TYPES, type Memory, type MemoryType } from "../api";
import { ErrorText, Field, MemoryMeta, TypeBadge } from "../components";

type Result = { saved: Memory[]; changes: string[]; already_remembered?: boolean };

export function Add({ onChange }: { onChange: () => void }) {
  const [mode, setMode] = useState<"text" | "form">("text");
  const [result, setResult] = useState<Result | null>(null);

  const done = (r: Result) => {
    setResult(r);
    onChange();
  };

  return (
    <section>
      <h2>Add memories</h2>
      <div className="segmented">
        <button className={mode === "text" ? "on" : ""} onClick={() => setMode("text")}>
          Free text
        </button>
        <button className={mode === "form" ? "on" : ""} onClick={() => setMode("form")}>
          Single memory
        </button>
      </div>
      {mode === "text" ? <FreeText onDone={done} /> : <SingleForm onDone={done} />}
      {result && <ResultView result={result} />}
    </section>
  );
}

function FreeText({ onDone }: { onDone: (r: Result) => void }) {
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await api.remember(content));
      setContent("");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <p className="hint">
        Paste anything about yourself, for example what another AI says it remembers about you. It is split into memories, checked and
        saved as active.
      </p>
      <textarea rows={10} value={content} onChange={(e) => setContent(e.target.value)} placeholder="I work as ... I use ... Please answer in ..." />
      <ErrorText error={error} />
      <button className="primary" disabled={busy || !content.trim()} onClick={submit}>
        {busy ? "Extracting..." : "Remember"}
      </button>
    </div>
  );
}

function SingleForm({ onDone }: { onDone: (r: Result) => void }) {
  const [type, setType] = useState<MemoryType>("fact");
  const [topicKey, setTopicKey] = useState("");
  const [summary, setSummary] = useState("");
  const [content, setContent] = useState("");
  const [queries, setQueries] = useState("");
  const [eventAt, setEventAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const keyed = type === "fact" || type === "instruction";

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(
        await api.create({
          type,
          topic_key: keyed ? topicKey.trim() || null : null,
          summary,
          content,
          search_queries: queries.split("\n").map((q) => q.trim()).filter(Boolean),
          event_at: type === "event" ? eventAt.trim() || null : null,
        }),
      );
      setSummary("");
      setContent("");
      setQueries("");
      setEventAt("");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="editor">
      <p className="hint">Saved exactly as entered, without the LLM. A memory with the same topic key replaces the current one.</p>
      <Field label="Type">
        <select value={type} onChange={(e) => setType(e.target.value as MemoryType)}>
          {MEMORY_TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      </Field>
      {keyed && (
        <Field label="Topic key">
          <input value={topicKey} placeholder="tools.editor" onChange={(e) => setTopicKey(e.target.value)} />
        </Field>
      )}
      <Field label="Summary">
        <input value={summary} onChange={(e) => setSummary(e.target.value)} />
      </Field>
      <Field label="Content (optional)">
        <textarea rows={3} value={content} onChange={(e) => setContent(e.target.value)} />
      </Field>
      {type === "event" && (
        <Field label="Date (Asia/Tokyo)">
          <input value={eventAt} placeholder="YYYY-MM-DD or YYYY-MM-DD HH:mm" onChange={(e) => setEventAt(e.target.value)} />
        </Field>
      )}
      <Field label="Search queries (one per line, optional)">
        <textarea rows={3} value={queries} onChange={(e) => setQueries(e.target.value)} />
      </Field>
      <ErrorText error={error} />
      <button className="primary" disabled={busy || !summary.trim()} onClick={submit}>
        Save
      </button>
    </div>
  );
}

function ResultView({ result }: { result: Result }) {
  if (result.already_remembered) return <p className="hint">This exact text was already remembered. Nothing changed.</p>;
  return (
    <div className="result">
      <h3>Saved {result.saved.length} memories</h3>
      {result.changes.length > 0 && (
        <ul className="changes">
          {result.changes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
      <ul className="cards">
        {result.saved.map((m) => (
          <li key={m.id} className="card">
            <TypeBadge memory={m} />
            <p className="summary">{m.summary}</p>
            <MemoryMeta memory={m} />
          </li>
        ))}
      </ul>
    </div>
  );
}
