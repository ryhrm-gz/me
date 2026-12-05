import { useCallback, useEffect, useState } from "react";
import { api, MEMORY_STATUSES, MEMORY_TYPES, type Memory } from "../api";
import { diffDraft, ErrorText, MemoryEditor, MemoryMeta, TypeBadge } from "../components";

export function Memories() {
  const [type, setType] = useState("");
  const [status, setStatus] = useState("active");
  const [items, setItems] = useState<Memory[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(
    async (more = false) => {
      setLoading(true);
      setError(null);
      try {
        const page = await api.list({ type, status, cursor: more ? cursor : null, limit: 50 });
        setItems((prev) => (more ? [...prev, ...page.items] : page.items));
        setCursor(page.cursor);
      } catch (e) {
        setError(e);
      } finally {
        setLoading(false);
      }
    },
    [type, status, cursor],
  );

  // Reload from the first page when a filter changes
  useEffect(() => {
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, status]);

  return (
    <section>
      <h2>Memories</h2>
      <div className="filters">
        <select value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>
          {MEMORY_TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {MEMORY_STATUSES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </div>
      <ErrorText error={error} />
      {!loading && items.length === 0 && <p className="empty">No memories.</p>}
      <ul className="cards">
        {items.map((m) =>
          selected === m.id ? (
            <li key={m.id} className="card selected">
              <MemoryDetail id={m.id} onClose={() => setSelected(null)} onChange={() => void load(false)} />
            </li>
          ) : (
            <li key={m.id} className="card clickable" onClick={() => setSelected(m.id)}>
              <TypeBadge memory={m} />
              <p className="summary">{m.summary}</p>
              <MemoryMeta memory={m} />
            </li>
          ),
        )}
      </ul>
      {cursor && (
        <button disabled={loading} onClick={() => void load(true)}>
          Load more
        </button>
      )}
    </section>
  );
}

function MemoryDetail({ id, onClose, onChange }: { id: string; onClose: () => void; onChange: () => void }) {
  const [data, setData] = useState<{ memory: Memory; history: Memory[] } | null>(null);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => {
    api.get(id).then(setData).catch(setError);
  }, [id]);
  useEffect(load, [load]);

  if (!data) return <ErrorText error={error} />;
  const m = data.memory;

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      load();
      onChange();
    } catch (e) {
      setError(e);
    }
  };

  return (
    <div onClick={(e) => e.stopPropagation()}>
      {editing ? (
        <MemoryEditor
          memory={m}
          onCancel={() => setEditing(false)}
          onSave={async (draft) => {
            const patch = diffDraft(m, draft);
            if (Object.keys(patch).length) await api.update(m.id, patch);
            setEditing(false);
            load();
            onChange();
          }}
        />
      ) : (
        <>
          <TypeBadge memory={m} />
          <p className="summary">{m.summary}</p>
          <p className="content">{m.content}</p>
          {m.search_queries.length > 0 && (
            <ul className="queries">
              {m.search_queries.map((q) => (
                <li key={q}>{q}</li>
              ))}
            </ul>
          )}
          <MemoryMeta memory={m} />
          <p className="meta">
            <code>{m.id}</code>
          </p>
          <ErrorText error={error} />
          <div className="actions">
            <button onClick={() => setEditing(true)}>Edit</button>
            <button onClick={() => act(() => api.update(m.id, { pinned: !m.pinned }))}>{m.pinned ? "Unpin" : "Pin"}</button>
            {m.status === "pending" && (
              <button className="primary" onClick={() => act(() => api.approve(m.id))}>
                Approve
              </button>
            )}
            {m.status !== "deleted" && (
              <button className="danger" onClick={() => confirm("Delete this memory?") && act(() => api.remove(m.id))}>
                Delete
              </button>
            )}
            <button onClick={onClose}>Close</button>
          </div>
        </>
      )}
      {data.history.length > 1 && (
        <div className="history">
          <h3>History</h3>
          <ol>
            {data.history.map((h) => (
              <li key={h.id} className={h.id === m.id ? "current" : ""}>
                <TypeBadge memory={h} /> {h.summary} <span className="meta">({h.created_at})</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
