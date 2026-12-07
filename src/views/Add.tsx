import { Button } from "@ui-sdk/solid/button";
import { Field, FieldLabel } from "@ui-sdk/solid/field";
import { Input } from "@ui-sdk/solid/input";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/solid/segmented-control";
import { Select, SelectContent, SelectTrigger, SelectValue } from "@ui-sdk/solid/select";
import { Textarea } from "@ui-sdk/solid/textarea";
import { createSignal, For, Show } from "solid-js";
import { api, MEMORY_TYPES, type Memory, type MemoryType } from "../api";
import { ErrorText, MemoryMeta, TypeBadge } from "../components";

type Result = { saved: Memory[]; changes: string[]; already_remembered?: boolean };

const TYPE_ITEMS = [...MEMORY_TYPES];

export function Add(props: { onChange: () => void }) {
  const [mode, setMode] = createSignal<"text" | "form">("text");
  const [result, setResult] = createSignal<Result | null>(null);

  const done = (r: Result) => {
    setResult(r);
    props.onChange();
  };

  return (
    <section>
      <h2>Add memories</h2>
      <SegmentedControl
        aria-label="Input mode"
        value={mode()}
        onValueChange={(next) => {
          if (next === "text" || next === "form") setMode(next);
        }}
      >
        <SegmentedControlIndicator />
        <SegmentedControlItem value="text">Free text</SegmentedControlItem>
        <SegmentedControlItem value="form">Single memory</SegmentedControlItem>
      </SegmentedControl>
      <Show when={mode() === "text"} fallback={<SingleForm onDone={done} />}>
        <FreeText onDone={done} />
      </Show>
      <Show when={result()}>{(r) => <ResultView result={r()} />}</Show>
    </section>
  );
}

function FreeText(props: { onDone: (r: Result) => void }) {
  const [content, setContent] = createSignal("");
  const [error, setError] = createSignal<unknown>(null);

  const submit = async () => {
    setError(null);
    try {
      props.onDone(await api.remember(content()));
      setContent("");
    } catch (e) {
      setError(e);
    }
  };

  return (
    <div class="free-text">
      <p class="hint">
        Paste anything about yourself, for example what another AI says it remembers about you. It is split into memories, checked and
        saved as active.
      </p>
      <Field>
        <FieldLabel>Text to remember</FieldLabel>
        <Textarea rows={10} value={content()} onValueChange={setContent} placeholder="I work as ... I use ... Please answer in ..." />
      </Field>
      <ErrorText error={error()} />
      <Button
        data-variant="solid"
        disabled={!content().trim()}
        pendingAnnouncement="Extracting"
        data-agent-confirm="Saves what this text says about you; response preferences in it become active for every AI tool"
        onClick={submit}
      >
        {(state) => (state.pending ? "Extracting..." : "Remember")}
      </Button>
    </div>
  );
}

function SingleForm(props: { onDone: (r: Result) => void }) {
  const [type, setType] = createSignal<MemoryType>("fact");
  const [topicKey, setTopicKey] = createSignal("");
  const [summary, setSummary] = createSignal("");
  const [content, setContent] = createSignal("");
  const [queries, setQueries] = createSignal("");
  const [eventAt, setEventAt] = createSignal("");
  const [error, setError] = createSignal<unknown>(null);
  const keyed = () => type() === "fact" || type() === "instruction";

  const submit = async () => {
    setError(null);
    try {
      props.onDone(
        await api.create({
          type: type(),
          topic_key: keyed() ? topicKey().trim() || null : null,
          summary: summary(),
          content: content(),
          search_queries: queries().split("\n").map((q) => q.trim()).filter(Boolean),
          event_at: type() === "event" ? eventAt().trim() || null : null,
        }),
      );
      setSummary("");
      setContent("");
      setQueries("");
      setEventAt("");
    } catch (e) {
      setError(e);
    }
  };

  return (
    <div class="editor">
      <p class="hint">Saved exactly as entered, without the LLM. A memory with the same topic key replaces the current one.</p>
      <Field>
        <FieldLabel>Type</FieldLabel>
        <Select
          items={TYPE_ITEMS}
          value={type()}
          onValueChange={(next) => {
            if (next) setType(next as MemoryType);
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent />
        </Select>
      </Field>
      <Show when={keyed()}>
        <Field>
          <FieldLabel>Topic key</FieldLabel>
          <Input value={topicKey()} placeholder="tools.editor" onValueChange={setTopicKey} />
        </Field>
      </Show>
      <Field>
        <FieldLabel>Summary</FieldLabel>
        <Input value={summary()} onValueChange={setSummary} />
      </Field>
      <Field>
        <FieldLabel>Content (optional)</FieldLabel>
        <Textarea rows={3} value={content()} onValueChange={setContent} />
      </Field>
      <Show when={type() === "event"}>
        <Field>
          <FieldLabel>Date (Asia/Tokyo)</FieldLabel>
          <Input value={eventAt()} placeholder="YYYY-MM-DD or YYYY-MM-DD HH:mm" onValueChange={setEventAt} />
        </Field>
      </Show>
      <Field>
        <FieldLabel>Search queries (one per line, optional)</FieldLabel>
        <Textarea rows={3} value={queries()} onValueChange={setQueries} />
      </Field>
      <ErrorText error={error()} />
      <div>
        <Button
          data-variant="solid"
          disabled={!summary().trim()}
          data-agent-confirm={
            type() === "instruction" ? `Saves "${summary()}" as an active response preference every AI tool will follow` : undefined
          }
          onClick={submit}
        >
          Save
        </Button>
      </div>
    </div>
  );
}

function ResultView(props: { result: Result }) {
  return (
    <Show
      when={!props.result.already_remembered}
      fallback={<p class="hint">This exact text was already remembered. Nothing changed.</p>}
    >
      <div class="result">
        <h3>Saved {props.result.saved.length} memories</h3>
        <Show when={props.result.changes.length > 0}>
          <ul class="changes">
            <For each={props.result.changes}>{(c) => <li>{c}</li>}</For>
          </ul>
        </Show>
        <ul class="cards">
          <For each={props.result.saved}>
            {(m) => (
              <li class="card">
                <TypeBadge memory={m} />
                <p class="summary">{m.summary}</p>
                <MemoryMeta memory={m} />
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}
