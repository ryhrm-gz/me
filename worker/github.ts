import { s256 } from "./util";

export type GitHubUser = { id: string; login: string };

export async function githubAuthorizeUrl(env: Env, callbackPath: string, state: string, verifier: string): Promise<string> {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  url.searchParams.set("redirect_uri", `${env.PUBLIC_URL}${callbackPath}`);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", await s256(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("allow_signup", "false");
  // No "scope" parameter: only public profile information is needed
  return url.toString();
}

// Exchanges the code and returns the user only if it is the allowed account.
// The GitHub access token is used once here and never stored.
export async function verifyGitHubUser(env: Env, callbackPath: string, code: string, verifier: string): Promise<GitHubUser | null> {
  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${env.PUBLIC_URL}${callbackPath}`,
      code_verifier: verifier,
    }),
  });
  if (!tokenRes.ok) return null;
  const token = (await tokenRes.json()) as { access_token?: string };
  if (!token.access_token) return null;

  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "me-mcp-server",
    },
  });
  if (!userRes.ok) return null;
  const user = (await userRes.json()) as { id: number; login: string };

  if (String(user.id) !== env.ALLOWED_GITHUB_USER_ID) return null;
  return { id: String(user.id), login: user.login };
}
