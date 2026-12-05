import { useEffect, useState } from "react";
import { api } from "../api";
import { ErrorText } from "../components";

/** Same text as get_context, for pasting into tools that do not support MCP. */
export function Profile() {
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api
      .profile()
      .then((r) => setMarkdown(r.markdown))
      .catch(setError);
  }, []);

  const copy = async () => {
    if (!markdown) return;
    await navigator.clipboard.writeText(markdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <section>
      <h2>Profile</h2>
      <p className="hint">The same text MCP clients get from get_context. Paste it into custom instructions of tools without MCP.</p>
      <ErrorText error={error} />
      {markdown !== null && (
        <>
          <button className="primary" onClick={copy}>
            {copied ? "Copied" : "Copy profile.md"}
          </button>
          <pre className="profile">{markdown}</pre>
        </>
      )}
    </section>
  );
}
