import { escapeHtml as e } from "./util";

type ConsentPageOptions = {
  clientName: string;
  clientId: string;
  redirectUri: string;
  requestedScopes: string[];
  handle: string;
};

export function renderConsentPage(o: ConsentPageOptions): string {
  const writeChecked = o.requestedScopes.includes("memory:write") ? "checked" : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorize ${e(o.clientName)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
    code { word-break: break-all; }
    label { display: block; margin: 0.5rem 0; }
    button { margin-top: 1rem; padding: 0.5rem 1.25rem; }
  </style>
</head>
<body>
  <h1>Authorize ${e(o.clientName)}?</h1>
  <p>This client wants to access your memories.</p>
  <dl>
    <dt>Client ID</dt><dd><code>${e(o.clientId)}</code></dd>
    <dt>Redirects to</dt><dd><code>${e(o.redirectUri)}</code></dd>
  </dl>
  <p>Only approve if you started this connection yourself and recognize the redirect URL.</p>
  <form method="post" action="/authorize">
    <input type="hidden" name="handle" value="${e(o.handle)}">
    <input type="hidden" name="scope" value="memory:read">
    <label><input type="checkbox" checked disabled> memory:read: read your memories</label>
    <label><input type="checkbox" name="scope" value="memory:write" ${writeChecked}> memory:write: create, update and delete your memories</label>
    <button type="submit">Approve and continue with GitHub</button>
  </form>
  <p>To deny, close this page.</p>
</body>
</html>`;
}
