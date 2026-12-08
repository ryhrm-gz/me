import { Button } from "@ui-sdk/solid/button";
import { createSignal, onSettled, Show } from "solid-js";
import { api } from "../api";
import { ErrorText } from "../components";

/** Same text as get_context, for pasting into tools that do not support MCP. */
export function Profile() {
  const [markdown, setMarkdown] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  const [error, setError] = createSignal<unknown>(null);

  onSettled(() => {
    api
      .profile()
      .then((r) => setMarkdown(r.markdown))
      .catch(setError);
  });

  const copy = async () => {
    const text = markdown();
    if (!text) return;
    setError(null);
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      setError(e);
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <section class="page">
      <h2>Profile</h2>
      <p class="hint">Same as get_context, for tools without MCP.</p>
      <ErrorText error={error()} />
      <Show when={markdown() !== null}>
        <div class="run">
          <Button data-variant="solid" onClick={copy}>
            Copy profile.md
          </Button>
          <span class="kbd" role="status">
            {copied() ? "Copied" : ""}
          </span>
        </div>
        <pre class="profile">{markdown()}</pre>
      </Show>
    </section>
  );
}
