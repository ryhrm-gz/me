import { useEffect, useState } from "react";

type State = { status: "loading" } | { status: "signed-out" } | { status: "signed-in"; userId: string };

export default function App() {
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    fetch("/api/me").then(async (res) => {
      if (!res.ok) return setState({ status: "signed-out" });
      const body = (await res.json()) as { userId: string };
      setState({ status: "signed-in", userId: body.userId });
    });
  }, []);

  if (state.status === "loading") return <p>Loading...</p>;
  if (state.status === "signed-out") return <a href="/auth/admin/login">Sign in with GitHub</a>;

  return (
    <main>
      <p>Signed in as GitHub user {state.userId}</p>
      <form method="post" action="/auth/admin/logout">
        <button type="submit">Sign out</button>
      </form>
    </main>
  );
}
