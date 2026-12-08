import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  createConfirm,
} from "@ui-sdk/solid/alert-dialog";
import { Button } from "@ui-sdk/solid/button";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/solid/checkbox";
import { Field, FieldLabel } from "@ui-sdk/solid/field";
import { Input } from "@ui-sdk/solid/input";
import { Textarea } from "@ui-sdk/solid/textarea";
import { createSignal, Show } from "solid-js";
import type { Memory } from "./api";

export function MemoryMeta(props: { memory: Memory; source?: boolean }) {
  return (
    <p class="meta">
      <span>{props.memory.type}</span>
      <Show when={props.memory.status !== "active"}>
        <span>{props.memory.status}</span>
      </Show>
      <Show when={props.memory.topic_key}>{(key) => <span class="mono">{key()}</span>}</Show>
      <Show when={props.memory.event_at}>{(at) => <span>{at()}</span>}</Show>
      <span>{props.memory.updated_at}</span>
      <Show when={props.source}>
        <span>via {props.memory.source}</span>
      </Show>
    </p>
  );
}

export function PinIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" role="img" aria-label="Pinned">
      <path d="M12 17v5M9 10.76V4h6v6.76l3 3.24v2H6v-2z" />
    </svg>
  );
}

export function ErrorText(props: { error: unknown }) {
  return (
    <Show when={props.error}>
      <p class="error" role="alert">{props.error instanceof Error ? props.error.message : String(props.error)}</p>
    </Show>
  );
}

export type MemoryDraft = Pick<Memory, "summary" | "content" | "topic_key" | "search_queries" | "event_at" | "pinned">;

/** Edit form for an existing memory. Only the fields that apply to its type are shown. */
export function MemoryEditor(props: {
  memory: Memory;
  onSave: (draft: MemoryDraft) => Promise<void>;
  onCancel: () => void;
  saveLabel?: string;
  confirmSave?: (summary: string) => string | undefined;
}) {
  const keyed = () => props.memory.type === "fact" || props.memory.type === "instruction";
  const [summary, setSummary] = createSignal(() => props.memory.summary);
  const [content, setContent] = createSignal(() => props.memory.content);
  const [topicKey, setTopicKey] = createSignal(() => props.memory.topic_key ?? "");
  const [queries, setQueries] = createSignal(() => props.memory.search_queries.join("\n"));
  const [eventAt, setEventAt] = createSignal(() => props.memory.event_at ?? "");
  const [pinned, setPinned] = createSignal(() => props.memory.pinned);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);

  const save = async () => {
    const memory = props.memory;
    setBusy(true);
    setError(null);
    try {
      await props.onSave({
        summary: summary(),
        content: content(),
        topic_key: keyed() ? topicKey().trim() || null : memory.topic_key,
        search_queries: queries().split("\n").map((q) => q.trim()).filter(Boolean),
        event_at: memory.type === "event" ? eventAt().trim() || null : memory.event_at,
        pinned: pinned(),
      });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="editor">
      <Field>
        <FieldLabel>Summary</FieldLabel>
        <Input value={summary()} onValueChange={setSummary} />
      </Field>
      <Field>
        <FieldLabel>Content</FieldLabel>
        <Textarea rows={3} value={content()} onValueChange={setContent} />
      </Field>
      <Show when={keyed()}>
        <Field>
          <FieldLabel>Topic key</FieldLabel>
          <Input value={topicKey()} placeholder="category.subject" onValueChange={setTopicKey} />
        </Field>
      </Show>
      <Show when={props.memory.type === "event"}>
        <Field>
          <FieldLabel>Date (Asia/Tokyo)</FieldLabel>
          <Input value={eventAt()} placeholder="YYYY-MM-DD or YYYY-MM-DD HH:mm" onValueChange={setEventAt} />
        </Field>
      </Show>
      <Field>
        <FieldLabel>Search queries (one per line, up to 5)</FieldLabel>
        <Textarea rows={3} value={queries()} onValueChange={setQueries} />
      </Field>
      <Field>
        <Checkbox checked={pinned()} onCheckedChange={(checked) => setPinned(checked === true)}>
          <CheckboxIndicator />
        </Checkbox>
        <FieldLabel>Pinned</FieldLabel>
      </Field>
      <ErrorText error={error()} />
      <div class="actions">
        <Button data-variant="solid" data-agent-confirm={props.confirmSave?.(summary())} onClick={save}>
          {props.saveLabel ?? "Save"}
        </Button>
        <Button data-variant="ghost" disabled={busy()} onClick={() => props.onCancel()}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export type ConfirmRequest = { title: string; description?: string; confirmLabel: string; agentConfirm: string };

export const createConfirmDialog = () => createConfirm<ConfirmRequest>();

/**
 * Asks before a destructive action. The agent gate sits on the confirming button rather than the trigger,
 * so an agent opens the dialog freely and a person approves once, at the step that acts.
 */
export function ConfirmDialog(props: { confirm: ReturnType<typeof createConfirmDialog> }) {
  return (
    <AlertDialog controller={props.confirm.controller}>
      <AlertDialogBackdrop />
      <AlertDialogContent<ConfirmRequest>>
        {(state) => (
          <>
            <AlertDialogTitle>{state.payload?.title}</AlertDialogTitle>
            <Show when={state.payload?.description}>{(text) => <AlertDialogDescription>{text()}</AlertDialogDescription>}</Show>
            <div class="actions">
              <AlertDialogClose>Cancel</AlertDialogClose>
              <AlertDialogClose data-variant="destructive" value="confirm" data-agent-confirm={state.payload?.agentConfirm}>
                {state.payload?.confirmLabel}
              </AlertDialogClose>
            </div>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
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
