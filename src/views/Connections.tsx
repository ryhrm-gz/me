import { Button } from "@ui-sdk/solid/button";
import { createSignal, For, onSettled, Show } from "solid-js";
import { api, type Grant } from "../api";
import { ConfirmDialog, createConfirmDialog, ErrorText } from "../components";

export function Connections() {
  const [grants, setGrants] = createSignal<Grant[] | null>(null);
  const [error, setError] = createSignal<unknown>(null);
  const [reindex, setReindex] = createSignal<string | null>(null);
  const confirm = createConfirmDialog();

  const load = () => {
    api
      .grants()
      .then((r) => setGrants(r.items))
      .catch(setError);
  };
  onSettled(load);

  const clientName = (g: Grant) => g.clientName ?? g.clientId;

  // Not returned to the Button, so it doesn't sit pending while the dialog waits for an answer
  const revoke = (g: Grant) => {
    void confirm({
      title: `Disconnect ${clientName(g)}?`,
      confirmLabel: "Disconnect",
      agentConfirm: `Disconnects ${clientName(g)} from your memory`,
    }).then(async (yes) => {
      if (!yes) return;
      try {
        await api.revokeGrant(g.id);
        load();
      } catch (e) {
        setError(e);
      }
    });
  };

  const runReindex = async () => {
    setReindex(null);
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
      <p class="hint">
        Add <code>{location.origin}/mcp</code> as a remote MCP server in your AI tool. Clients that were granted access are listed below.
      </p>
      <ErrorText error={error()} />
      <Show when={grants()}>
        {(list) => (
          <Show when={list().length > 0} fallback={<p class="empty">No connected clients.</p>}>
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
                <For each={list()} keyed={(g) => g.id}>
                  {(g) => (
                    <tr>
                      <td>
                        {g().clientName ?? "(unnamed)"}
                        <br />
                        <code class="small">{g().clientId}</code>
                      </td>
                      <td>{g().scope.join(", ")}</td>
                      <td>{new Date(g().createdAt * 1000).toLocaleString()}</td>
                      <td>
                        <Button data-variant="destructive" aria-label={`Revoke ${clientName(g())}`} onClick={() => revoke(g())}>
                          Revoke
                        </Button>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </Show>
        )}
      </Show>

      <h2>Maintenance</h2>
      <p class="hint">Re-embed every active memory, e.g. after changing the embedding model.</p>
      <Button pendingAnnouncement="Re-embedding" onClick={runReindex}>
        {(state) => (state.pending ? "Re-embedding..." : "Re-embed all")}
      </Button>{" "}
      <span role="status">{reindex() ?? ""}</span>
      <ConfirmDialog confirm={confirm} />
    </section>
  );
}
