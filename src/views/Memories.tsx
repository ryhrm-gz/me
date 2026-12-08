import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "@ui-sdk/solid/accordion";
import { Button } from "@ui-sdk/solid/button";
import { Field, FieldLabel } from "@ui-sdk/solid/field";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/solid/segmented-control";
import { Select, SelectContent, SelectTrigger, SelectValue } from "@ui-sdk/solid/select";
import { createSignal, flush, For, onSettled, Show } from "solid-js";
import { api, MEMORY_STATUSES, MEMORY_TYPES, type Memory } from "../api";
import { ConfirmDialog, createConfirmDialog, diffDraft, ErrorText, MemoryEditor, MemoryMeta, PinIcon } from "../components";

const ALL = "all";
const TYPE_ITEMS = [{ value: ALL, label: "All" }, ...MEMORY_TYPES.map((t) => ({ value: t, label: t }))];
const STATUS_ITEMS = [{ value: ALL, label: "All statuses" }, ...MEMORY_STATUSES.map((s) => ({ value: s, label: s }))];

export function Memories(props: { onChange: () => void }) {
  const [type, setType] = createSignal(ALL);
  const [status, setStatus] = createSignal("active");
  const [items, setItems] = createSignal<Memory[]>([]);
  const [cursor, setCursor] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [selected, setSelected] = createSignal<string | null>(null);
  const [error, setError] = createSignal<unknown>(null);
  const confirm = createConfirmDialog();

  const filterValue = (v: string) => (v === ALL ? "" : v);

  const load = async (more = false) => {
    setLoading(true);
    setError(null);
    try {
      const page = await api.list({ type: filterValue(type()), status: filterValue(status()), cursor: more ? cursor() : null, limit: 50 });
      setItems((prev) => (more ? [...prev, ...page.items] : page.items));
      setCursor(page.cursor);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  };
  onSettled(() => void load(false));

  // Signal writes are batched, so flush before load() reads the new filter
  const filter = (set: (v: string) => void) => (next: string | null) => {
    set(next ?? ALL);
    flush();
    void load(false);
  };

  return (
    <section class="page">
      <h2>Memories</h2>
      <div class="filters">
        <SegmentedControl class="chips" aria-label="Type" value={type()} onValueChange={filter(setType)}>
          <SegmentedControlIndicator />
          <For each={TYPE_ITEMS}>{(item) => <SegmentedControlItem value={item.value}>{item.label}</SegmentedControlItem>}</For>
        </SegmentedControl>
        <Field>
          <FieldLabel class="sr-only">Status</FieldLabel>
          <Select items={STATUS_ITEMS} value={status()} onValueChange={filter(setStatus)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent />
          </Select>
        </Field>
      </div>
      <ErrorText error={error()} />
      <Show when={!loading() && items().length === 0}>
        <p class="empty">No memories.</p>
      </Show>
      <Accordion
        class="rows"
        aria-label="Memory list"
        collapsible
        value={selected() ? [selected()!] : []}
        onValueChange={(open) => setSelected((open[0] as string | undefined) ?? null)}
      >
        <For each={items()} keyed={(m) => m.id}>
          {(m) => (
            <AccordionItem value={m().id}>
              <AccordionHeader>
                <AccordionTrigger>
                  <span class="summary">{m().summary}</span>
                  <Show when={m().pinned}>
                    <PinIcon />
                  </Show>
                </AccordionTrigger>
              </AccordionHeader>
              <MemoryMeta memory={m()} />
              <AccordionPanel>
                <MemoryDetail id={m().id} confirm={confirm} onChange={() => {
                    void load(false);
                    props.onChange();
                  }}
                />
              </AccordionPanel>
            </AccordionItem>
          )}
        </For>
      </Accordion>
      <Show when={cursor()}>
        <div class="more">
          <Button data-variant="ghost" onClick={() => load(true)}>
            Load more
          </Button>
        </div>
      </Show>
      <ConfirmDialog confirm={confirm} />
    </section>
  );
}

function MemoryDetail(props: {
  id: string;
  confirm: ReturnType<typeof createConfirmDialog>;
  onChange: () => void;
}) {
  const [data, setData] = createSignal<{ memory: Memory; history: Memory[] } | null>(null);
  const [editing, setEditing] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);

  const load = () => {
    api.get(props.id).then(setData).catch(setError);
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

  // Not returned to the Button, so it doesn't sit pending while the dialog waits for an answer
  const remove = (m: Memory) => {
    void props
      .confirm({ title: "Delete this memory?", description: m.summary, confirmLabel: "Delete forever", agentConfirm: `Deletes "${m.summary}"` })
      .then(async (yes) => {
        if (yes) await act(() => api.remove(m.id));
      });
  };

  return (
    <Show when={data()} fallback={<ErrorText error={error()} />}>
      {(d) => (
        <div class="detail">
          <Show
            when={editing()}
            fallback={
              <>
                <p class="content">{d().memory.content}</p>
                <Show when={d().memory.search_queries.length > 0}>
                  <ul class="queries">
                    <For each={d().memory.search_queries}>{(q) => <li>{q}</li>}</For>
                  </ul>
                </Show>
                <p class="meta">
                  <span class="mono">{d().memory.id}</span>
                  <span>via {d().memory.source}</span>
                </p>
                <ErrorText error={error()} />
                <div class="actions">
                  <Button data-variant="ghost" onClick={() => setEditing(true)}>
                    Edit
                  </Button>
                  <Button data-variant="ghost" onClick={() => act(() => api.update(d().memory.id, { pinned: !d().memory.pinned }))}>
                    {d().memory.pinned ? "Unpin" : "Pin"}
                  </Button>
                  <Show when={d().memory.status === "pending"}>
                    <Button
                      data-variant="solid"
                      data-agent-confirm={`Approves "${d().memory.summary}" as a response preference every AI tool will follow`}
                      onClick={() => act(() => api.approve(d().memory.id))}
                    >
                      Approve
                    </Button>
                  </Show>
                  <Show when={d().memory.status !== "deleted"}>
                    <Button class="end" data-variant="ghost" onClick={() => remove(d().memory)}>
                      Delete
                    </Button>
                  </Show>
                </div>
              </>
            }
          >
            <MemoryEditor
              memory={d().memory}
              confirmSave={(summary) =>
                d().memory.type === "instruction" && d().memory.status === "active"
                  ? `Changes the active response preference to "${summary}", which every AI tool will follow`
                  : undefined
              }
              onCancel={() => setEditing(false)}
              onSave={async (draft) => {
                const m = d().memory;
                const patch = diffDraft(m, draft);
                if (Object.keys(patch).length) await api.update(m.id, patch);
                setEditing(false);
                load();
                props.onChange();
              }}
            />
          </Show>
          <Show when={d().history.length > 1}>
            <div class="history">
              <h4>History</h4>
              <ol>
                <For each={d().history}>
                  {(h) => (
                    <li class={{ current: h.id === d().memory.id }}>
                      <time>{h.created_at}</time>
                      <span>{h.summary}</span>
                    </li>
                  )}
                </For>
              </ol>
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
}
