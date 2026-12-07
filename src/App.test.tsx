import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/solid/agent";
import { beforeEach, expect, test, vi } from "vitest";
import type { Memory } from "./api";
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
    if (path === "/memories" && method === "POST") {
      const input = JSON.parse(body) as Memory;
      const saved = memory("n", input.type, "active", input.summary);
      return json({ saved: [saved], changes: [`added ${saved.summary}`] });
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

test("the single memory form shows fields for the chosen type and saves", async () => {
  await renderApp("#add");
  const result = await act(
    { ref: "Input mode", action: "setValue", args: ["Single memory"] },
    { ref: "Type", action: "setValue", args: ["event"] },
  );
  expect(result.ok, result.error?.message).toBe(true);
  expect(screen.getByLabelText("Date (Asia/Tokyo)")).toBeTruthy();
  expect(screen.queryByLabelText("Topic key")).toBeNull();

  const save = await act({ ref: "Summary", action: "setValue", args: ["Concert"] }, { ref: "Save", action: "press" });
  expect(save.ok, save.error?.message).toBe(true);
  await screen.findByText("added Concert");
  expect(requests.find((r) => r.startsWith("POST /memories"))).toContain('"type":"event"');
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

test("saving an instruction from the Add tab needs a person, other types do not", async () => {
  await renderApp("#add");
  const remember = await act({ ref: "Text to remember", action: "setValue", args: ["Always answer in English"] }, { ref: "Remember", action: "press" });
  expect(remember.ok).toBe(false);

  const form = await act(
    { ref: "Input mode", action: "setValue", args: ["Single memory"] },
    { ref: "Type", action: "setValue", args: ["instruction"] },
    { ref: "Summary", action: "setValue", args: ["Always answer in English"] },
  );
  expect(form.ok, form.error?.message).toBe(true);
  expect((await act({ ref: "Save", action: "press" })).ok).toBe(false);
  expect(requests.some((r) => r.startsWith("POST"))).toBe(false);

  expect((await act({ ref: "Type", action: "setValue", args: ["fact"] }, { ref: "Save", action: "press" })).ok).toBe(true);
  await screen.findByText("added Always answer in English");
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
