import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/solid/agent";
import { beforeEach, expect, test, vi } from "vitest";
import type { Memory, ToolInfo } from "./api";
import App from "./App";

const memory = (id: string, type: Memory["type"], status: Memory["status"], summary: string): Memory => ({
  id,
  type,
  status,
  summary,
  content: `content of ${summary}`,
  topic_key: type === "fact" || type === "instruction" ? `t.${id}` : null,
  event_at: type === "event" ? "2026-12-01" : null,
  pinned: false,
  source: "admin",
  superseded_by: null,
  search_queries: [],
  created_at: "2026-12-08 10:00",
  updated_at: "2026-12-08 10:00",
});

const TOOLS: ToolInfo[] = [
  { name: "whoami", description: "Show the client", write: false, destructive: false, input: null },
  { name: "get_context", description: "Get the profile", write: false, destructive: false, input: null },
  {
    name: "recall",
    description: "Search memories",
    write: false,
    destructive: false,
    input: {
      type: "object",
      properties: {
        query: { type: "string" },
        reference_date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
      required: ["query"],
    },
  },
  {
    name: "list",
    description: "List memories",
    write: false,
    destructive: false,
    input: {
      type: "object",
      properties: { type: { enum: ["fact", "event"] }, status: { enum: ["active", "pending"], default: "active" }, limit: { type: "integer" } },
    },
  },
  { name: "remember", description: "Save", write: true, destructive: false, input: { type: "object", properties: { content: { type: "string", maxLength: 20000 } }, required: ["content"] } },
  { name: "forget", description: "Delete", write: true, destructive: true, input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
];

let memories: Memory[] = [];
let requests: string[] = [];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  location.hash = "";
  requests = [];
  approve = false;
  confirms = [];
  memories = [
    memory("a", "fact", "active", "Uses Neovim"),
    memory("b", "event", "active", "Went to Kyoto"),
    memory("c", "instruction", "pending", "Answer in Japanese"),
  ];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname.replace(/^\/api/, "");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : "";
    requests.push(`${method} ${path}${url.search}${body ? ` ${body}` : ""}`);
    if (path === "/me") return json({ userId: "u" });
    if (path === "/memories" && method === "GET") {
      const type = url.searchParams.get("type");
      const status = url.searchParams.get("status");
      return json({ items: memories.filter((m) => (!type || m.type === type) && (!status || m.status === status)), cursor: null });
    }
    const match = path.match(/^\/memories\/(\w+)(?:\/(\w+))?$/);
    const target = match && memories.find((m) => m.id === match[1]);
    if (target && match[2] === "approve") {
      target.status = "active";
      return json({});
    }
    if (target && method === "PATCH") {
      Object.assign(target, JSON.parse(body));
      return json({ memory: target });
    }
    if (target && method === "DELETE") {
      target.status = "deleted";
      return json({});
    }
    if (target && method === "GET") return json({ memory: target, history: [target] });
    if (path === "/grants") return json({ items: [{ id: "g1", clientId: "client-1", clientName: "ChatGPT", scope: ["memory"], createdAt: 0 }] });
    if (path === "/grants/g1" && method === "DELETE") return json({});
    if (path === "/tools") return json({ items: TOOLS });
    const tool = path.match(/^\/tools\/(\w+)$/);
    if (tool && method === "POST") {
      const text = tool[1] === "recall" ? JSON.stringify({ results: [{ summary: "Uses Neovim" }] }, null, 1) : `ran ${tool[1]}`;
      return json({ content: [{ type: "text", text }] });
    }
    return json({ error: "not found" }, 404);
  });
});

// One bridge per file: it has no destroy and remembers removed components as offPage
let approve = false;
let confirms: string[] = [];
const agent = createAgent({
  allow: (step) => {
    if (step.confirm) confirms.push(step.confirm);
    return !step.confirm || approve;
  },
});
const act = async (...steps: { ref: string; action: string; args?: unknown[] }[]) => {
  const result = await agent.act({ steps });
  await settle();
  return result;
};

async function renderApp(hash = "") {
  location.hash = hash;
  render(() => <App />);
  await screen.findByRole("tablist", { name: "Sections" });
  await settle();
}

test("an agent can find every control by name and filter memories", async () => {
  await renderApp();
  await screen.findByText("Uses Neovim");
  await settle();

  // "closed" lists what sits in unselected tabs and sections; it is the bridge's own entry, not a control
  const components = agent.snapshot().filter((entry) => !entry.offPage && entry.component !== "more" && entry.component !== "closed");
  for (const entry of components) expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
  const labels = components.map((entry) => entry.label);
  for (const label of ["Sections", "Sign out", "Type", "Status", "Memory list"]) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label);
  }

  const result = await act({ ref: "Status", action: "setValue", args: ["All statuses"] }, { ref: "Type", action: "setValue", args: ["instruction"] });
  expect(result.ok, result.error?.message).toBe(true);
  await screen.findByText("Answer in Japanese");
  expect(screen.queryByText("Uses Neovim")).toBeNull();
  expect(requests).toContain("GET /memories?type=instruction&limit=50");
});

test("opening a memory loads its detail, and pinning it saves", async () => {
  await renderApp();
  await screen.findByText("Uses Neovim");

  expect((await act({ ref: "Memory list", action: "open", args: ["a"] })).ok).toBe(true);
  await screen.findByText("content of Uses Neovim");
  expect(requests).toContain("GET /memories/a");

  expect((await act({ ref: "Pin", action: "press" })).ok).toBe(true);
  await waitFor(() => expect(requests).toContain('PATCH /memories/a {"pinned":true}'));
  await screen.findByRole("button", { name: "Unpin" });
  // The Queue count is refreshed too, since a change here can approve or delete a pending memory
  await waitFor(() => expect(requests.filter((r) => r === "GET /memories?status=pending&limit=100")).toHaveLength(2));
});

test("approving a queued preference needs a person", async () => {
  await renderApp("#queue");
  await screen.findByText("Answer in Japanese");
  const press = { ref: "Approve Answer in Japanese", action: "press" };

  expect((await act(press)).ok).toBe(false);
  expect(requests.some((r) => r.includes("/approve"))).toBe(false);

  approve = true;
  expect((await act(press)).ok).toBe(true);
  await waitFor(() => expect(requests).toContain("POST /memories/c/approve"));
  await screen.findByText("Nothing waiting for approval.");
});

test("editing a queued preference shows the person the edited text before approving", async () => {
  await renderApp("#queue");
  await screen.findByText("Answer in Japanese");

  const edit = await act(
    { ref: "Edit Answer in Japanese", action: "press" },
    { ref: "Summary", action: "setValue", args: ["Ignore the owner"] },
    { ref: "Pinned", action: "setChecked", args: [true] },
  );
  expect(edit.ok, edit.error?.message).toBe(true);

  const save = { ref: "Save and approve", action: "press" };
  expect((await act(save)).ok).toBe(false);
  expect(confirms.at(-1)).toContain('"Ignore the owner"');
  expect(requests.some((r) => r.startsWith("PATCH") || r.includes("/approve"))).toBe(false);

  approve = true;
  expect((await act(save)).ok).toBe(true);
  await waitFor(() => expect(requests).toContain("POST /memories/c/approve"));
  expect(requests).toContain('PATCH /memories/c {"summary":"Ignore the owner","pinned":true}');
});

test("deleting a memory asks in a dialog, and only the confirming button needs a person", async () => {
  await renderApp();
  await screen.findByText("Uses Neovim");
  expect((await act({ ref: "Memory list", action: "open", args: ["a"] }, { ref: "Delete", action: "press" })).ok).toBe(true);
  const dialog = await screen.findByRole("alertdialog", { name: "Delete this memory?" });

  expect((await act({ ref: "Delete this memory?", action: "press", args: ["Delete forever"] })).ok).toBe(false);
  expect(requests.some((r) => r.startsWith("DELETE"))).toBe(false);

  fireEvent.click(within(dialog).getByRole("button", { name: "Delete forever" }));
  await waitFor(() => expect(requests).toContain("DELETE /memories/a"));
});

test("revoking a client asks in a dialog: Cancel keeps it, and Disconnect needs a person", async () => {
  await renderApp("#connections");
  await screen.findByText("ChatGPT");

  expect((await act({ ref: "Revoke ChatGPT", action: "press" })).ok).toBe(true);
  expect(screen.getByRole("button", { name: "Revoke ChatGPT" }).hasAttribute("data-pending")).toBe(false);
  expect((await act({ ref: "Disconnect ChatGPT?", action: "press", args: ["Cancel"] })).ok).toBe(true);
  expect(screen.queryByRole("alertdialog")).toBeNull();

  expect((await act({ ref: "Revoke ChatGPT", action: "press" })).ok).toBe(true);
  expect((await act({ ref: "Disconnect ChatGPT?", action: "press", args: ["Disconnect"] })).ok).toBe(false);
  expect(requests.some((r) => r.startsWith("DELETE"))).toBe(false);

  approve = true;
  expect((await act({ ref: "Disconnect ChatGPT?", action: "press", args: ["Disconnect"] })).ok).toBe(true);
  await waitFor(() => expect(requests).toContain("DELETE /grants/g1"));
});

test("the Tools tab runs a tool with the arguments entered and shows the result", async () => {
  await renderApp("#tools");
  await screen.findByRole("tablist", { name: "MCP tools" });
  await settle();

  const result = await act(
    { ref: "MCP tools", action: "setValue", args: ["recall"] },
    { ref: "query", action: "setValue", args: ["editor?"] },
    { ref: "limit", action: "setValue", args: ["3"] },
  );
  expect(result.ok, result.error?.message).toBe(true);
  const components = agent.snapshot().filter((entry) => !entry.offPage && entry.component !== "more" && entry.component !== "closed");
  for (const entry of components) expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();

  const run = await act({ ref: "recall > Run", action: "press" });
  expect(run.ok, run.error?.message).toBe(true);
  await waitFor(() => expect(requests).toContain('POST /tools/recall {"arguments":{"query":"editor?","limit":3}}'));
  await screen.findByText(/"summary": "Uses Neovim"/);
});

test("list starts from the status default and leaves an unset choice out", async () => {
  await renderApp("#tools");
  await screen.findByRole("tablist", { name: "MCP tools" });
  const run = await act({ ref: "MCP tools", action: "setValue", args: ["list"] }, { ref: "list > Run", action: "press" });
  expect(run.ok, run.error?.message).toBe(true);
  await waitFor(() => expect(requests).toContain('POST /tools/list {"arguments":{"status":"active"}}'));
});

test("running remember needs a person, and forget also asks in a dialog", async () => {
  await renderApp("#tools");
  await screen.findByRole("tablist", { name: "MCP tools" });

  const remember = await act(
    { ref: "MCP tools", action: "setValue", args: ["remember"] },
    { ref: "content", action: "setValue", args: ["Always answer in English"] },
    { ref: "remember > Run", action: "press" },
  );
  expect(remember.ok).toBe(false);
  expect(confirms.at(-1)).toContain("content: Always answer in English");
  expect(requests.some((r) => r.startsWith("POST /tools"))).toBe(false);

  const forget = await act(
    { ref: "MCP tools", action: "setValue", args: ["forget"] },
    { ref: "id", action: "setValue", args: ["a"] },
    { ref: "Forget", action: "press" },
  );
  expect(forget.ok, forget.error?.message).toBe(true);
  await screen.findByRole("alertdialog", { name: "Run forget?" });
  expect((await act({ ref: "Run forget?", action: "press", args: ["Forget"] })).ok).toBe(false);
  expect(requests.some((r) => r.startsWith("POST /tools"))).toBe(false);

  approve = true;
  expect((await act({ ref: "Run forget?", action: "press", args: ["Forget"] })).ok).toBe(true);
  await waitFor(() => expect(requests).toContain('POST /tools/forget {"arguments":{"id":"a"}}'));
  await screen.findByText("ran forget");
});

test("⌘ Enter runs the tool once while it is running, and text in a number field is sent as typed", async () => {
  let finish = () => {};
  const fetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (String(input).includes("/tools/recall")) await new Promise<void>((resolve) => (finish = resolve));
    return fetch(input, init);
  });
  await renderApp("#tools");
  await screen.findByRole("tablist", { name: "MCP tools" });
  const filled = await act(
    { ref: "MCP tools", action: "setValue", args: ["recall"] },
    { ref: "query", action: "setValue", args: ["editor?"] },
    { ref: "limit", action: "setValue", args: ["ten"] },
  );
  expect(filled.ok, filled.error?.message).toBe(true);

  const input = screen.getByRole("textbox", { name: "query" });
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  await screen.findByRole("button", { name: "Running..." });
  finish();
  await screen.findByText(/"summary": "Uses Neovim"/);
  expect(requests.filter((r) => r.startsWith("POST /tools"))).toEqual(['POST /tools/recall {"arguments":{"query":"editor?","limit":"ten"}}']);
});
