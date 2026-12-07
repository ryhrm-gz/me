/**
 * Content-Security-Policy shared across Worker responses and `public/_headers`.
 *
 * - `'unsafe-inline'` in `style-src` is required for the consent page's inline `<style>` in `worker/consent.ts`.
 * - `data:` in `img-src` is required for the icons `@ui-sdk/core/web.css` draws as `data:image/svg+xml` masks.
 * - `form-action` is intentionally omitted because Chromium/WebKit also enforce it across redirect chains:
 *   `POST /authorize` redirects to GitHub, which returns to `/auth/github/mcp`, which redirects to the MCP
 *   client's arbitrary `redirect_uri` (e.g., `localhost` or custom URI schemes), so even
 *   `form-action 'self' https://github.com` would break OAuth authorization.
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

/**
 * Security headers for every Worker response (keep in sync with `public/_headers`).
 */
export const SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  // Not no-referrer: that makes browsers send "Origin: null" on same-origin POSTs, which the CSRF check rejects
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
};

const CACHEABLE_DIRECTIVE = /^(?:public|max-age|s-maxage|immutable|stale-while-revalidate|stale-if-error)(?:=|$)/i;

/** Ensure `Cache-Control` includes `no-store` while stripping cache-enabling directives and preserving transport directives such as `no-transform`. */
export function ensureNoStore(headers: Headers): void {
  const existing = headers.get("Cache-Control");
  if (!existing?.trim()) {
    headers.set("Cache-Control", "no-store");
    return;
  }
  const kept = existing
    .split(",")
    .map((d) => d.trim())
    .filter((d) => d && !CACHEABLE_DIRECTIVE.test(d));
  const hasNoStore = kept.some((d) => /^no-store$/i.test(d));
  if (hasNoStore) {
    headers.set("Cache-Control", kept.join(", "));
  } else {
    headers.set("Cache-Control", kept.length > 0 ? `no-store, ${kept.join(", ")}` : "no-store");
  }
}

/** Mutate `headers` in place to enforce `SECURITY_HEADERS` and `Cache-Control: no-store`. */
export function applySecurityHeaders(headers: Headers): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  ensureNoStore(headers);
}

/** Return a shallow copy of `response` with `SECURITY_HEADERS` and `Cache-Control: no-store` applied. */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  applySecurityHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
