import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import type { CookieOptions } from "hono/utils/cookie";
import { AuthorizationError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { renderConsentPage } from "./consent";
import { githubAuthorizeUrl, verifyGitHubUser } from "./github";
import { randomToken } from "./util";
import { adminApi } from "./admin";

export type AppEnv = {
  Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers };
  Variables: { userId: string };
};

const MCP_CALLBACK = "/auth/github/mcp";
const ADMIN_CALLBACK = "/auth/github/admin";
const SESSION_COOKIE = "session";
const ADMIN_FLOW_COOKIE = "admin_oauth";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

const isHttps = (url: string) => new URL(url).protocol === "https:";

// Over HTTPS the admin cookies use the __Host- prefix (Secure, Path=/, no Domain), so a sibling
// subdomain of the same site can't toss a same-named cookie. Plain names keep http://localhost working.
const cookieOptions = (c: Context): CookieOptions =>
  isHttps(c.req.url) ? { prefix: "host", path: "/", secure: true } : { path: "/", secure: false };
const cookiePrefix = (c: Context) => (isHttps(c.req.url) ? "host" : undefined);

// Defaults for every response from this app. Headers a handler already set win
// (the library's consent page sends its own frame protection). The SPA assets get the same set from public/_headers.
const SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  // Not no-referrer: that makes browsers send "Origin: null" on same-origin POSTs, which the CSRF check rejects
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
};

const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  await next();
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!c.res.headers.has(name)) c.res.headers.set(name, value);
  }
});

// Reject cross-origin form posts (checks Origin on unsafe methods)
app.use("*", csrf());

app.onError((err, c) => {
  // Invalid OAuth requests (e.g. /authorize without parameters): redirect to the client only when
  // the library validated its redirect URI, otherwise answer 400 locally
  if (err instanceof AuthorizationError) {
    return err.redirectTo ? c.redirect(err.redirectTo) : c.text(err.description || "Invalid authorization request", 400);
  }
  if (err instanceof HTTPException) return err.getResponse();
  // Log only the route and error name so unexpected errors cannot leak personal data to Worker logs
  console.error("unhandled error", c.req.method, c.req.path, err instanceof Error ? err.name : "unknown");
  return c.text("Internal Server Error", 500);
});

// --- MCP client authorization (workers-oauth-provider upstream sign-in flow) ---

app.get("/authorize", async (c) => {
  const oauth = c.env.OAUTH_PROVIDER;
  const request = await oauth.parseAuthRequest(c.req.raw);
  const client = await oauth.lookupClient(request.clientId);
  if (!client) return c.text("Unknown client", 400);

  const consent = await oauth.beginConsent(request);
  const headers = new Headers(consent.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");

  const html = renderConsentPage({
    clientName: client.clientName ?? request.clientId,
    clientId: request.clientId,
    redirectUri: request.redirectUri,
    requestedScopes: request.scope,
    handle: consent.handle,
  });
  return new Response(html, { headers });
});

app.post("/authorize", async (c) => {
  const oauth = c.env.OAUTH_PROVIDER;
  const form = await c.req.raw.clone().formData();
  const handle = String(form.get("handle") ?? "");
  const wantsWrite = form.getAll("scope").includes("memory:write");
  const scope = wantsWrite ? ["memory:read", "memory:write"] : ["memory:read"];

  const approved = await oauth.approveConsent(c.req.raw, handle, { scope });

  // The PKCE verifier is kept server-side by the library and returned at the callback
  const verifier = randomToken();
  const upstream = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });

  const headers = new Headers(upstream.headers);
  headers.set("Location", await githubAuthorizeUrl(c.env, MCP_CALLBACK, upstream.state, verifier));
  return new Response(null, { status: 302, headers });
});

app.get(MCP_CALLBACK, async (c) => {
  const oauth = c.env.OAUTH_PROVIDER;
  const { request, data, headers } = await oauth.finishUpstream<{ verifier: string }>(c.req.raw);

  const code = c.req.query("code");
  if (!code) return c.text("GitHub sign-in was cancelled or failed", 400);

  const user = await verifyGitHubUser(c.env, MCP_CALLBACK, code, data.verifier);
  if (!user) return c.text("This GitHub account is not allowed", 403);

  const { redirectTo } = await oauth.completeAuthorization({
    request,
    userId: user.id,
    metadata: { githubLogin: user.login },
    scope: request.scope,
    // The numeric ID is re-checked against ALLOWED_GITHUB_USER_ID on every MCP request
    props: { githubUserId: user.id, githubLogin: user.login },
  });

  const out = new Headers(headers);
  out.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: out });
});

// --- Admin sign-in (separate from MCP; uses a signed session cookie) ---

app.get("/auth/admin/login", async (c) => {
  const state = randomToken();
  const verifier = randomToken();
  await setSignedCookie(c, ADMIN_FLOW_COOKIE, `${state}.${verifier}`, c.env.SESSION_SECRET, {
    ...cookieOptions(c),
    httpOnly: true,
    sameSite: "Lax",
    maxAge: 600,
  });
  return c.redirect(await githubAuthorizeUrl(c.env, ADMIN_CALLBACK, state, verifier));
});

app.get(ADMIN_CALLBACK, async (c) => {
  const flow = await getSignedCookie(c, c.env.SESSION_SECRET, ADMIN_FLOW_COOKIE, cookiePrefix(c));
  deleteCookie(c, ADMIN_FLOW_COOKIE, cookieOptions(c));

  const [state, verifier] = typeof flow === "string" ? flow.split(".") : [];
  const code = c.req.query("code");
  if (!state || !verifier || !code || c.req.query("state") !== state) {
    return c.text("Invalid sign-in request", 400);
  }

  const user = await verifyGitHubUser(c.env, ADMIN_CALLBACK, code, verifier);
  if (!user) return c.text("This GitHub account is not allowed", 403);

  const expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;
  await setSignedCookie(c, SESSION_COOKIE, `${user.id}.${expiresAt}`, c.env.SESSION_SECRET, {
    ...cookieOptions(c),
    httpOnly: true,
    sameSite: "Lax",
    maxAge: SESSION_TTL_SECONDS,
  });
  return c.redirect("/");
});

app.post("/auth/admin/logout", (c) => {
  deleteCookie(c, SESSION_COOKIE, cookieOptions(c));
  return c.redirect("/");
});

// --- Admin API ---

const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  const value = await getSignedCookie(c, c.env.SESSION_SECRET, SESSION_COOKIE, cookiePrefix(c));
  const [userId, expiresAt] = typeof value === "string" ? value.split(".") : [];
  if (!userId || userId !== c.env.ALLOWED_GITHUB_USER_ID || !(Number(expiresAt) > Date.now())) {
    return c.json({ error: "unauthorized" }, 401);
  }
  c.set("userId", userId);
  await next();
});

app.use("/api/*", requireSession);

app.get("/api/me", (c) => c.json({ userId: c.get("userId") }));
app.route("/api", adminApi);

export default app;
