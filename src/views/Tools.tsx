import { Button } from "@ui-sdk/solid/button";
import { Field, FieldLabel } from "@ui-sdk/solid/field";
import { Input } from "@ui-sdk/solid/input";
import { Select, SelectContent, SelectTrigger, SelectValue } from "@ui-sdk/solid/select";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs";
import { Textarea } from "@ui-sdk/solid/textarea";
import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { api, type JsonSchema, type ToolInfo, type ToolResult } from "../api";
import { ConfirmDialog, createConfirmDialog, ErrorText } from "../components";

// The MCP descriptions are written for AI tools; people get one line
const SUMMARIES: Record<string, string> = {
  get_context: "Profile and response preferences.",
  recall: "Search memories with a question.",
  list: "Memories, newest first.",
  remember: "Save something new about you.",
  forget: "Delete a memory by id.",
  whoami: "Client and granted scopes.",
};
const ORDER = Object.keys(SUMMARIES);
const ANY = "any";

type Param = { name: string; schema: JsonSchema; required: boolean };
type Values = Record<string, string>;
type Run = { output: string; failed: boolean; ms: number };

const rank = (name: string) => (ORDER.includes(name) ? ORDER.indexOf(name) : ORDER.length);
const summaryOf = (tool: ToolInfo) => SUMMARIES[tool.name] ?? tool.description.split(/(?<=\.)\s/)[0];

const paramsOf = (tool: ToolInfo): Param[] =>
  Object.entries(tool.input?.properties ?? {}).map(([name, schema]) => ({
    name,
    schema,
    required: tool.input?.required?.includes(name) ?? false,
  }));

const isNumber = (s: JsonSchema) => s.type === "number" || s.type === "integer";
const isLong = (s: JsonSchema) => (s.maxLength ?? 0) > 1000;

function placeholderOf(s: JsonSchema): string {
  if (s.pattern?.includes("\\d{4}-\\d{2}-\\d{2}")) return "YYYY-MM-DD";
  if (isNumber(s) && s.minimum !== undefined && s.maximum !== undefined) return `${s.minimum}–${s.maximum}`;
  return "";
}

const initialValues = (tool: ToolInfo): Values =>
  Object.fromEntries(paramsOf(tool).map((p) => [p.name, typeof p.schema.default === "string" ? p.schema.default : p.schema.enum ? ANY : ""]));

function toArgs(params: Param[], values: Values): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const p of params) {
    const value = values[p.name] ?? "";
    if (!value.trim() || (p.schema.enum && value === ANY)) continue;
    args[p.name] = isNumber(p.schema) ? Number(value.trim()) : value;
  }
  return args;
}

function formatOutput(result: ToolResult): string {
  const text = result.content.map((c) => c.text).join("\n");
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const formatMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);

export function Tools(props: { onChange: () => void }) {
  const [tools, setTools] = createSignal<ToolInfo[] | null>(null);
  const [error, setError] = createSignal<unknown>(null);

  onSettled(() => {
    api
      .tools()
      .then((r) => setTools([...r.items].sort((a, b) => rank(a.name) - rank(b.name))))
      .catch(setError);
  });

  return (
    <section class="page">
      <h2>Tools</h2>
      <ErrorText error={error()} />
      <Show when={tools()}>
        {(list) => (
          <Tabs class="tool-tabs" defaultValue={list()[0]?.name}>
            <TabsList aria-label="MCP tools">
              <For each={list()} keyed={(t) => t.name}>
                {(t) => <TabsTab value={t().name}>{t().name}</TabsTab>}
              </For>
            </TabsList>
            <For each={list()} keyed={(t) => t.name}>
              {(t) => (
                <TabsPanel value={t().name}>
                  <ToolRunner tool={t()} onChange={props.onChange} />
                </TabsPanel>
              )}
            </For>
          </Tabs>
        )}
      </Show>
    </section>
  );
}

function ToolRunner(props: { tool: ToolInfo; onChange: () => void }) {
  const params = () => paramsOf(props.tool);
  const [values, setValues] = createSignal<Values>(() => initialValues(props.tool));
  const [run, setRun] = createSignal<Run | null>(null);
  const [copied, setCopied] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);
  const confirm = createConfirmDialog();

  const runLabel = () => (props.tool.destructive ? props.tool.name[0].toUpperCase() + props.tool.name.slice(1) : "Run");
  const set = (name: string, value: string) => setValues((prev) => ({ ...prev, [name]: value }));

  const execute = async () => {
    const tool = props.tool;
    setError(null);
    setCopied(false);
    const started = performance.now();
    try {
      const result = await api.runTool(tool.name, toArgs(params(), values()));
      setRun({ output: formatOutput(result), failed: result.isError === true, ms: Math.round(performance.now() - started) });
      if (tool.write) props.onChange();
    } catch (e) {
      setRun(null);
      setError(e);
    }
  };

  // A destructive run asks first; the dialog isn't returned to the Button, so it doesn't sit pending meanwhile
  const start = () => {
    if (!props.tool.destructive) return execute();
    const args = toArgs(params(), values());
    const detail = Object.entries(args)
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join(", ");
    void confirm({
      title: `Run ${props.tool.name}?`,
      description: detail || undefined,
      confirmLabel: runLabel(),
      agentConfirm: `Runs ${props.tool.name}${detail ? ` (${detail})` : ""}, which deletes data`,
    }).then((yes) => {
      if (yes) void execute();
    });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    void start();
  };

  const copy = async () => {
    const text = run()?.output;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch (e) {
      setError(e);
    }
  };

  return (
    <div onKeyDown={onKeyDown}>
      <p class="tool-description">{summaryOf(props.tool)}</p>
      <div class="form">
        <Show when={params().length === 0}>
          <p class="empty">No input.</p>
        </Show>
        <For each={params()} keyed={(p) => p.name}>
          {(p) => (
            <Field>
              <div class="field-label">
                <FieldLabel class="mono">{p().name}</FieldLabel>
                <Show when={!p().required}>
                  <span class="optional">optional</span>
                </Show>
              </div>
              <Switch>
                <Match when={p().schema.enum}>
                  {(options) => (
                    <Select
                      items={[...(p().schema.default === undefined ? [ANY] : []), ...options()].map((o) => ({ value: o, label: o }))}
                      value={values()[p().name] ?? ANY}
                      onValueChange={(next) => set(p().name, next ?? ANY)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent />
                    </Select>
                  )}
                </Match>
                <Match when={isLong(p().schema)}>
                  <Textarea rows={6} value={values()[p().name] ?? ""} onValueChange={(next) => set(p().name, next)} />
                </Match>
                <Match when={true}>
                  <Input
                    value={values()[p().name] ?? ""}
                    inputmode={isNumber(p().schema) ? "numeric" : undefined}
                    placeholder={placeholderOf(p().schema)}
                    onValueChange={(next) => set(p().name, next)}
                  />
                </Match>
              </Switch>
            </Field>
          )}
        </For>
      </div>
      <div class="run">
        <Button
          data-variant="solid"
          pendingAnnouncement="Running"
          data-agent-confirm={
            props.tool.write && !props.tool.destructive ? `Runs ${props.tool.name}, which saves what you entered as memories about you` : undefined
          }
          onClick={start}
        >
          {(state) => (state.pending ? "Running..." : runLabel())}
        </Button>
        <span class="kbd desktop-only" aria-hidden="true">
          ⌘ Enter
        </span>
      </div>
      <ErrorText error={error()} />
      <Show when={run()}>
        {(r) => (
          <section class="result" aria-label="Result">
            <div class="result-head">
              <h3>Result</h3>
              <p class="meta">
                <span>{formatMs(r().ms)}</span>
                <Show when={r().failed}>
                  <span>error</span>
                </Show>
              </p>
              <span class="kbd" role="status">
                {copied() ? "Copied" : ""}
              </span>
              <Button data-variant="ghost" onClick={copy}>
                Copy
              </Button>
            </div>
            <pre class={["output", { failed: r().failed }]}>{r().output}</pre>
          </section>
        )}
      </Show>
      <ConfirmDialog confirm={confirm} />
    </div>
  );
}
