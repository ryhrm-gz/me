import { useCallback, useEffect, useState } from "react";
import { api, type Grant } from "../api";
import { ErrorText } from "../components";

export function Connections() {
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reindex, setReindex] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .grants()
      .then((r) => setGrants(r.items))
      .catch(setError);
  }, []);
  useEffect(load, [load]);

  const revoke = async (g: Grant) => {
    if (!confirm(`Disconnect ${g.clientName ?? g.clientId}?`)) return;
    try {
      await api.revokeGrant(g.id);
      load();
    } catch (e) {
      setError(e);
    }
  };

  const runReindex = async () => {
    setReindex("Re-embedding...");
    try {
      const { count } = await api.reindex();
      setReindex(`Re-embedded ${count} memories.`);
    } catch (e) {
      setReindex(null);
      setError(e);
    }
  };

  return (
    <section>
      <h2>MCP connections</h2>
      <p className="hint">
        Add <code>{location.origin}/mcp</code> as a remote MCP server in your AI tool. Clients that were granted access are listed below.
      </p>
      <ErrorText error={error} />
      {grants && grants.length === 0 && <p className="empty">No connected clients.</p>}
      {grants && grants.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Client</th>
              <th>Scopes</th>
              <th>Connected</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {grants.map((g) => (
              <tr key={g.id}>
                <td>
                  {g.clientName ?? "(unnamed)"}
                  <br />
                  <code className="small">{g.clientId}</code>
                </td>
                <td>{g.scope.join(", ")}</td>
                <td>{new Date(g.createdAt * 1000).toLocaleString()}</td>
                <td>
                  <button className="danger" onClick={() => revoke(g)}>
                    Revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Maintenance</h2>
      <p className="hint">Re-embed every active memory, e.g. after changing the embedding model.</p>
      <button onClick={runReindex}>Re-embed all</button> {reindex && <span>{reindex}</span>}
    </section>
  );
}
