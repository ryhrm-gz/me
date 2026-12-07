import { Button } from "@ui-sdk/solid/button";
import { createSignal, For, onSettled, Show } from "solid-js";
import { api, type Memory } from "../api";
import { diffDraft, ErrorText, MemoryEditor, MemoryMeta, TypeBadge } from "../components";

/** Response preferences saved by MCP clients wait here until approved (memory poisoning guard). */
export function Queue(props: { onChange: () => void }) {
  const [items, setItems] = createSignal<Memory[] | null>(null);
  // Holds the memory as it was when editing started, so a list reload does not reset the draft
  const [editing, setEditing] = createSignal<Memory | null>(null);
  const [error, setError] = createSignal<unknown>(null);

  const load = () => {
    api
      .list({ status: "pending", limit: 100 })
      .then((page) => setItems(page.items))
      .catch(setError);
  };
  onSettled(load);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      load();
      props.onChange();
    } catch (e) {
      setError(e);
    }
  };

  // Approving is the poisoning guard itself, so an in-page agent must never do it alone
  const approveConfirm = (summary: string) => `Approves "${summary}" as a response preference every AI tool will follow`;

  return (
    <Show when={items()} fallback={<p>Loading...</p>}>
      {(list) => (
        <section>
          <h2>Approval queue</h2>
          <p class="hint">
            Response preferences (instructions) saved through MCP become active only after you approve them. Reject anything you did not
            ask for: it may have come from a web page or document the AI read.
          </p>
          <ErrorText error={error()} />
          <Show when={list().length === 0}>
            <p class="empty">Nothing waiting for approval.</p>
          </Show>
          <ul class="cards">
            <For each={list()} keyed={(m) => m.id}>
              {(m) => (
                <li class="card">
                  <Show
                    when={editing()?.id === m().id ? editing() : null}
                    fallback={
                      <>
                        <TypeBadge memory={m()} />
                        <p class="summary">{m().summary}</p>
                        <p class="content">{m().content}</p>
                        <MemoryMeta memory={m()} />
                        <div class="actions">
                          <Button
                            data-variant="solid"
                            aria-label={`Approve ${m().summary}`}
                            data-agent-confirm={approveConfirm(m().summary)}
                            onClick={() => act(() => api.approve(m().id))}
                          >
                            Approve
                          </Button>
                          <Button aria-label={`Edit ${m().summary}`} onClick={() => setEditing(m())}>
                            Edit
                          </Button>
                          <Button
                            data-variant="destructive"
                            aria-label={`Reject ${m().summary}`}
                            onClick={() => act(() => api.reject(m().id))}
                          >
                            Reject
                          </Button>
                        </div>
                      </>
                    }
                  >
                    {(original) => (
                      <MemoryEditor
                        memory={original()}
                        saveLabel="Save and approve"
                        confirmSave={approveConfirm}
                        onCancel={() => setEditing(null)}
                        onSave={async (draft) => {
                          const m = original();
                          const patch = diffDraft(m, draft);
                          if (Object.keys(patch).length) await api.update(m.id, patch);
                          await api.approve(m.id);
                          // Another item may have started editing while this one saved
                          setEditing((current) => (current?.id === m.id ? null : current));
                          load();
                          props.onChange();
                        }}
                      />
                    )}
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </section>
      )}
    </Show>
  );
}
