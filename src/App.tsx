import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { Add } from "./views/Add";
import { Connections } from "./views/Connections";
import { Memories } from "./views/Memories";
import { Profile } from "./views/Profile";
import { Queue } from "./views/Queue";

type State = { status: "loading" } | { status: "signed-out" } | { status: "signed-in"; userId: string };

const TABS = ["queue", "memories", "add", "profile", "connections"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABELS: Record<Tab, string> = {
  queue: "Approval queue",
  memories: "Memories",
  add: "Add",
  profile: "Profile",
  connections: "Connections",
};

const tabFromHash = (): Tab => {
  const hash = location.hash.slice(1);
  return (TABS as readonly string[]).includes(hash) ? (hash as Tab) : "memories";
};

export default function App() {
  const [state, setState] = useState<State>({ status: "loading" });
  const [tab, setTab] = useState<Tab>(tabFromHash);
  const [pending, setPending] = useState(0);

  useEffect(() => {
    api
      .me()
      .then((body) => setState({ status: "signed-in", userId: body.userId }))
      .catch(() => setState({ status: "signed-out" }));
  }, []);

  useEffect(() => {
    const onHash = () => setTab(tabFromHash());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  const refreshPending = useCallback(() => {
    api
      .list({ status: "pending", limit: 100 })
      .then((page) => setPending(page.items.length))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (state.status === "signed-in") refreshPending();
  }, [state.status, refreshPending]);

  if (state.status === "loading") return <p className="center">Loading...</p>;
  if (state.status === "signed-out") {
    return (
      <main className="center">
        <h1>me</h1>
        <a className="button primary" href="/auth/admin/login">
          Sign in with GitHub
        </a>
      </main>
    );
  }

  return (
    <div className="app">
      <header>
        <h1>me</h1>
        <nav>
          {TABS.map((t) => (
            <a key={t} href={`#${t}`} className={t === tab ? "on" : ""}>
              {TAB_LABELS[t]}
              {t === "queue" && pending > 0 && <span className="count">{pending}</span>}
            </a>
          ))}
        </nav>
        <form method="post" action="/auth/admin/logout">
          <button type="submit" className="link">
            Sign out
          </button>
        </form>
      </header>
      <main>
        {tab === "queue" && <Queue onChange={refreshPending} />}
        {tab === "memories" && <Memories />}
        {tab === "add" && <Add onChange={refreshPending} />}
        {tab === "profile" && <Profile />}
        {tab === "connections" && <Connections />}
      </main>
    </div>
  );
}
