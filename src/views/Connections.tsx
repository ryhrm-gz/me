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
    <section class="page">
      <h2>Connections</h2>
      <p class="endpoint">
        MCP server <code>{location.origin}/mcp</code>
      </p>
      <ErrorText error={error()} />
      <Show when={grants()}>
        {(list) => (
          <Show when={list().length > 0} fallback={<p class="empty">No connected clients.</p>}>
            <ul class="rows">
              <For each={list()} keyed={(g) => g.id}>
                {(g) => (
                  <li class="row grant">
                    <div>
                      <p class="summary">{g().clientName ?? "(unnamed)"}</p>
                      <p class="meta">
                        <span class="mono">{g().clientId}</span>
                        <span>{g().scope.join(", ")}</span>
                        <span>{new Date(g().createdAt * 1000).toLocaleString()}</span>
                      </p>
                    </div>
                    <Button data-variant="ghost" aria-label={`Revoke ${clientName(g())}`} onClick={() => revoke(g())}>
                      Revoke
                    </Button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        )}
      </Show>

      <h3>Maintenance</h3>
      <div class="run">
        <Button pendingAnnouncement="Re-embedding" onClick={runReindex}>
          {(state) => (state.pending ? "Re-embedding..." : "Re-embed all")}
        </Button>
        <span class="kbd" role="status">
          {reindex() ?? ""}
        </span>
      </div>
      <ConfirmDialog confirm={confirm} />
    </section>
  );
}
