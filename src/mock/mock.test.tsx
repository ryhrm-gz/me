import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, expect, test, vi } from "vitest";
import { MockPreviewRoot, readInitialSettings } from "./PreviewRoot";
import { createMockBackend, type MockConfig } from "./server";

function mountPreview(search = "") {
  const initial = readInitialSettings(search);
  const config: MockConfig = { preset: initial.preset, auth: initial.auth, delayMs: initial.delayMs };
  const backend = createMockBackend(
    async () => new Response("unexpected external fetch", { status: 500 }),
    () => config,
  );
  vi.stubGlobal("fetch", backend.fetch);
  render(() => <MockPreviewRoot initial={initial} config={config} backend={backend} syncUrl={false} />);
  return { config, backend };
}

beforeEach(() => {
  location.hash = "";
  document.documentElement.style.colorScheme = "";
});

test("readInitialSettings parses valid params and falls back on invalid ones", () => {
  expect(readInitialSettings("")).toEqual({
    preset: "default",
    auth: "signed-in",
    theme: "system",
    delayMs: 0,
    hidden: false,
  });
  expect(readInitialSettings("?preset=stress&auth=signed-out&theme=dark&delay=400&toolbar=0")).toEqual({
    preset: "stress",
    auth: "signed-out",
    theme: "dark",
    delayMs: 400,
    hidden: true,
  });
  expect(readInitialSettings("?preset=nope&auth=bad&theme=blue&delay=-5")).toEqual({
    preset: "default",
    auth: "signed-in",
    theme: "system",
    delayMs: 0,
    hidden: false,
  });
});

test("default dataset renders memories with pagination and version history", async () => {
  mountPreview();
  await screen.findByText("メインエディタは Neovim（lazy.nvim + Treesitter）");

  const loadMore = await screen.findByRole("button", { name: "Load more" });
  fireEvent.click(loadMore);
  await screen.findByText("Node.js プロジェクトでは pnpm を優先して使う");

  fireEvent.click(screen.getByRole("button", { name: /メインエディタは Neovim/ }));
  await screen.findByText("History");
  await screen.findByText("Helix エディタを試用中");
  await screen.findByText("メインエディタは VS Code");
});

test("toolbar switches presets, auth states, and theme", async () => {
  mountPreview();
  await screen.findByText("結論から簡潔に日本語で答える");

  fireEvent.click(screen.getByRole("button", { name: /Mock: Default/ }));

  fireEvent.click(await screen.findByRole("button", { name: "Empty" }));
  await screen.findByText("No memories.");

  fireEvent.click(screen.getByRole("button", { name: "Error" }));
  await screen.findByText(/Mock error: failed to reach memory store/);

  fireEvent.click(screen.getByRole("button", { name: "Signed out" }));
  await screen.findByText("Sign in with GitHub");

  fireEvent.click(screen.getByRole("button", { name: "Loading" }));
  await screen.findByText("Loading...");

  fireEvent.click(screen.getByRole("button", { name: "Dark" }));
  await waitFor(() => expect(document.documentElement.style.colorScheme).toBe("dark"));

  fireEvent.click(screen.getByRole("button", { name: "Light" }));
  await waitFor(() => expect(document.documentElement.style.colorScheme).toBe("light"));

  fireEvent.click(screen.getByRole("button", { name: "System" }));
  await waitFor(() => expect(document.documentElement.style.colorScheme).toBe(""));
});

test("mutations persist in memory and Reset data restores initial fixture", async () => {
  location.hash = "#queue";
  mountPreview();
  await screen.findByText("不確かな前提や仕様は推測せず最初に確認質問をする");

  fireEvent.click(screen.getByRole("button", { name: "Reject 不確かな前提や仕様は推測せず最初に確認質問をする" }));
  await waitFor(() => {
    expect(screen.queryByText("不確かな前提や仕様は推測せず最初に確認質問をする")).toBeNull();
  });

  fireEvent.click(screen.getByRole("button", { name: /Mock: Default/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Reset data" }));
  await screen.findByText("不確かな前提や仕様は推測せず最初に確認質問をする");
});

test("mock backend handles tool execution including errors and stateful remember", async () => {
  const config: MockConfig = { preset: "default", auth: "signed-in", delayMs: 0 };
  const backend = createMockBackend(
    async () => new Response("unexpected", { status: 500 }),
    () => config,
  );

  const recallRes = await backend.fetch("/api/tools/recall", {
    method: "POST",
    body: JSON.stringify({ arguments: { query: "Neovim" } }),
  });
  expect(recallRes.status).toBe(200);
  const recallBody = (await recallRes.json()) as { content: { text: string }[] };
  expect(recallBody.content[0]?.text).toContain("Neovim");

  const forgetErr = await backend.fetch("/api/tools/forget", {
    method: "POST",
    body: JSON.stringify({ arguments: { id: "missing-id" } }),
  });
  const forgetBody = (await forgetErr.json()) as { isError?: boolean; content: { text: string }[] };
  expect(forgetBody.isError).toBe(true);

  const rememberRes = await backend.fetch("/api/tools/remember", {
    method: "POST",
    body: JSON.stringify({ arguments: { content: "回答は箇条書きで短くしてください" } }),
  });
  const rememberBody = (await rememberRes.json()) as { content: { text: string }[] };
  expect(rememberBody.content[0]?.text).toContain("pending");
});
