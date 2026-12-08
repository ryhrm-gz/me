import { Button } from "@ui-sdk/solid/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs";
import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { api } from "./api";
import { Connections } from "./views/Connections";
import { Memories } from "./views/Memories";
import { Profile } from "./views/Profile";
import { Queue } from "./views/Queue";
import { Tools } from "./views/Tools";

type State = { status: "loading" } | { status: "signed-out" } | { status: "signed-in"; userId: string };

const TABS = ["memories", "queue", "tools", "profile", "connections"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABELS: Record<Tab, string> = {
  memories: "Memories",
  queue: "Queue",
  tools: "Tools",
  profile: "Profile",
  connections: "Connections",
};

const NARROW = "(max-width: 720px)";

const isTab = (value: string | null): value is Tab => (TABS as readonly (string | null)[]).includes(value);
const tabFromHash = (): Tab => {
  const hash = location.hash.slice(1);
  return isTab(hash) ? hash : "memories";
};

export default function App() {
  const [state, setState] = createSignal<State>({ status: "loading" });
  const [tab, setTab] = createSignal<Tab>(tabFromHash());
  const [pending, setPending] = createSignal(0);
  const [narrow, setNarrow] = createSignal(false);

  const refreshPending = () => {
    api
      .list({ status: "pending", limit: 100 })
      .then((page) => setPending(page.items.length))
      .catch(() => {});
  };

  onSettled(() => {
    api
      .me()
      .then((body) => {
        setState({ status: "signed-in", userId: body.userId });
        refreshPending();
      })
      .catch(() => setState({ status: "signed-out" }));
  });

  onSettled(() => {
    const onHash = () => setTab(tabFromHash());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  });

  // The tab list is a column beside the content on wide screens and a row above it on phones; arrow keys follow it
  onSettled(() => {
    const query = typeof matchMedia === "function" ? matchMedia(NARROW) : null;
    if (!query) return;
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  });

  const selectTab = (next: string | null) => {
    if (!isTab(next)) return;
    setTab(next);
    if (location.hash.slice(1) !== next) location.hash = next;
  };

  return (
    <Switch>
      <Match when={state().status === "loading"}>
        <p class="center">Loading...</p>
      </Match>
      <Match when={state().status === "signed-out"}>
        <main class="center">
          <h1>me</h1>
          <Button data-variant="solid" render={(props) => <a {...props} href="/auth/admin/login" />}>
            Sign in with GitHub
          </Button>
        </main>
      </Match>
      <Match when={state().status === "signed-in"}>
        <Tabs class="app" activation="manual" orientation={narrow() ? "horizontal" : "vertical"} value={tab()} onValueChange={selectTab}>
          <header class="sidebar">
            <h1 class="brand">me</h1>
            <TabsList aria-label="Sections">
              <For each={TABS}>
                {(t) => (
                  <TabsTab value={t} render={(props) => <a {...props} href={`#${t}`} />}>
                    {TAB_LABELS[t]}
                    <Show when={t === "queue" && pending() > 0}>
                      {/* Hidden so the tab keeps a stable name for screen readers and agents */}
                      <span class="count" aria-hidden="true">
                        {pending()}
                      </span>
                    </Show>
                  </TabsTab>
                )}
              </For>
            </TabsList>
            <form method="post" action="/auth/admin/logout">
              <Button type="submit" data-variant="ghost">
                Sign out
              </Button>
            </form>
          </header>
          <main>
            <TabsPanel value="memories">
              <Memories onChange={refreshPending} />
            </TabsPanel>
            <TabsPanel value="queue">
              <Queue onChange={refreshPending} />
            </TabsPanel>
            <TabsPanel value="tools">
              <Tools onChange={refreshPending} />
            </TabsPanel>
            <TabsPanel value="profile">
              <Profile />
            </TabsPanel>
            <TabsPanel value="connections">
              <Connections />
            </TabsPanel>
          </main>
        </Tabs>
      </Match>
    </Switch>
  );
}
