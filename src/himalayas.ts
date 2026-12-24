import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { askConsent, tokenRequest } from "./oauth.ts";

// Himalayas shows an employer's application link only to people who are signed in, and lets a
// personal assistant ask for it with their account, up to 50 a day (himalayas.app/agents).

const SITE = "https://mcp.himalayas.app";

const Saved = z.object({ client_id: z.string(), refresh_token: z.string() });
/** Where the sign-in is kept in a workspace. */
export const himalayasToken = (root: string) => join(root, "himalayas-token.json");
const save = (file: string, s: z.infer<typeof Saved>) => writeFileSync(file, JSON.stringify(s, null, 2), { mode: 0o600 });

/** The one-time sign-in: the person approves in their browser, and the token is saved in the workspace. */
export async function connectHimalayas(file: string, show: (url: string) => void): Promise<void> {
  let client_id = "";
  await askConsent({
    show,
    thanks: "Resumetron can now get application links from Himalayas. You can close this tab.",
    async url(redirectUri, challenge, state) {
      const res = await fetch(`${SITE}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Resumetron 9000", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Himalayas didn't accept the connection (${res.status})`);
      client_id = z.object({ client_id: z.string() }).parse(await res.json()).client_id;
      return `${SITE}/authorize?${new URLSearchParams({ client_id, redirect_uri: redirectUri, response_type: "code", scope: "read_profile read_jobs write_jobs", code_challenge: challenge, code_challenge_method: "S256", state, resource: `${SITE}/mcp` })}`;
    },
    async finish(code, code_verifier, redirect_uri) {
      const t = await tokenRequest(`${SITE}/oauth/token`, { grant_type: "authorization_code", code, code_verifier, client_id, redirect_uri, resource: `${SITE}/mcp` });
      if (!t.refresh_token) throw new Error("Himalayas returned no refresh token");
      save(file, { client_id, refresh_token: t.refresh_token });
    },
  });
}

const PAGE = /^https:\/\/himalayas\.app\/companies\/([^/?#]+)\/jobs\/([^/?#]+)/;
export const isHimalayasUrl = (url: string) => PAGE.test(url);

/** What Himalayas says when asked where to apply. `questions`: the employer wants some answered there first. */
export type ApplyLink = { kind: "link"; url: string } | { kind: "closed" } | { kind: "questions" };

/** Reads the reply to get_apply_link. Anything unexpected, such as the day's limit, is thrown. */
export function readApplyLink(text: string): ApplyLink {
  const url = text.match(/\*\*Apply:\*\*\s*(https?:\/\/\S+)/)?.[1];
  if (url) return { kind: "link", url };
  if (/no application link found/i.test(text)) return { kind: "closed" };
  if (/screening[ _]questions?|question_id/i.test(text)) return { kind: "questions" };
  throw new Error(text.replace(/\s+/g, " ").slice(0, 200) || "it sent no answer");
}

/** Asks for employers' application links with the saved sign-in. Undefined when Himalayas isn't connected. */
export function himalayasLinks(file: string): ((jobUrl: string) => Promise<ApplyLink>) | undefined {
  if (!existsSync(file)) return undefined;
  let signedIn: Promise<string> | undefined;
  const signIn = async () => {
    const saved = Saved.parse(JSON.parse(readFileSync(file, "utf8")));
    const t = await tokenRequest(`${SITE}/oauth/token`, { grant_type: "refresh_token", ...saved });
    if (t.refresh_token) save(file, { ...saved, refresh_token: t.refresh_token }); // each one works once
    return String(t.access_token);
  };
  return async (jobUrl) => {
    const [, company_slug, job_slug] = jobUrl.match(PAGE)!;
    const token = await (signedIn ??= signIn());
    const res = await fetch(`${SITE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_apply_link", arguments: { company_slug, job_slug } } }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.text()).replace(/^(event: .*\r?\n)?data: /, "");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { result, error } = JSON.parse(body);
    return readApplyLink(error?.message ?? (result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("\n"));
  };
}
