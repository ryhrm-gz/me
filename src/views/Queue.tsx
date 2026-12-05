import { useCallback, useEffect, useState } from "react";
import { api, type Memory } from "../api";
import { diffDraft, ErrorText, MemoryEditor, MemoryMeta, TypeBadge } from "../components";

/** Response preferences saved by MCP clients wait here until approved (memory poisoning guard). */
export function Queue({ onChange }: { onChange: () => void }) {
  const [items, setItems] = useState<Memory[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => {
    api
      .list({ status: "pending", limit: 100 })
      .then((page) => setItems(page.items))
      .catch(setError);
  }, []);
  useEffect(load, [load]);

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

  if (!items) return <p>Loading...</p>;
  return (
    <section>
      <h2>Approval queue</h2>
      <p className="hint">
        Response preferences (instructions) saved through MCP become active only after you approve them. Reject anything you did not
        ask for: it may have come from a web page or document the AI read.
      </p>
      <ErrorText error={error} />
      {items.length === 0 && <p className="empty">Nothing waiting for approval.</p>}
      <ul className="cards">
        {items.map((m) => (
          <li key={m.id} className="card">
            {editing === m.id ? (
              <MemoryEditor
                memory={m}
                saveLabel="Save and approve"
                onCancel={() => setEditing(null)}
                onSave={async (draft) => {
                  const patch = diffDraft(m, draft);
                  if (Object.keys(patch).length) await api.update(m.id, patch);
                  await api.approve(m.id);
                  setEditing(null);
                  load();
                  onChange();
                }}
              />
            ) : (
              <>
                <TypeBadge memory={m} />
                <p className="summary">{m.summary}</p>
                <p className="content">{m.content}</p>
                <MemoryMeta memory={m} />
                <div className="actions">
                  <button className="primary" onClick={() => act(() => api.approve(m.id))}>
                    Approve
                  </button>
                  <button onClick={() => setEditing(m.id)}>Edit</button>
                  <button className="danger" onClick={() => act(() => api.reject(m.id))}>
                    Reject
                  </button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
