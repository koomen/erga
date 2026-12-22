// The front door of an instance as a stranger meets it, with no sign-in: the requests `bun erga audit` makes
// (deploy/hosts/aws/posture.ts and deploy/hosts/cloudflare/posture.ts judge the answers), and what each must get. They
// check the gate from outside, by its addresses, as the live round does.

import { ALB_COOKIE_PREFIX, SIGNED_OUT_AT } from "../../gate/alb.ts";
import { type Fact, fact } from "../audit.ts";
import type { AwsEntry } from "../cli/config.ts";

/** One answer at the front door (deploy/hosts/aws/audit.ts, realOutside's `request`). */
export interface FrontAnswer {
  status: number;
  location: string | null;
}

/** One request a stranger makes, and what it must get. */
export interface FrontProbe {
  id: string;
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  /**
   * "401", "404", "400", "200" (exactly that status), "redirect <prefix>" (a 30x whose Location starts with the
   * prefix), or "refused" (any 3xx or 4xx: not served to a stranger).
   */
  expect: string;
}

/** Makes one of them, with no sign-in, never following a redirect. */
export async function askFront(p: FrontProbe): Promise<FrontAnswer> {
  const r = await fetch(p.url, { method: p.method, headers: p.headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  await r.body?.cancel();
  return { status: r.status, location: r.headers.get("location") };
}

/**
 * The requests a stranger makes at the front door, and what each must get. `signInAt`: the authorization endpoint of
 * the load balancer's sign-in (its rules, as the setup bundle holds them), on company sign-in.
 */
export function frontProbes(entry: AwsEntry, alb: boolean, signInAt: string | null): FrontProbe[] {
  const app = `https://${entry.aws.app}`;
  const always: FrontProbe[] = [
    { id: "front.http-to-https", url: `http://${entry.aws.app}/audit`, method: "GET", expect: `redirect https://${entry.aws.app}` },
  ];
  if (!alb) {
    const off = entry.vars.EXTERNAL_AGENTS == "off";
    return off
      ? [
          ...always,
          { id: "front.mcp", url: `${app}/mcp`, method: "POST", headers: { origin: app }, expect: "404" },
          { id: "front.oauth-metadata", url: `${app}/.well-known/oauth-authorization-server`, method: "GET", expect: "404" },
        ]
      : always;
  }
  // Behind the load balancer a stranger never reaches the server: an API or agent path is refused (401), a page is
  // sent to sign in at the organization's own sign-in.
  const signIn = `redirect ${signInAt ? `${new URL(signInAt).origin}/` : "(the sign-in could not be read)"}`;
  return [
    ...always,
    { id: "front.mcp", url: `${app}/mcp`, method: "POST", headers: { origin: app }, expect: "401" },
    { id: "front.mcp-get", url: `${app}/mcp`, method: "GET", expect: "401" },
    { id: "front.agent-bridge", url: `${app}/api/agent/bridge`, method: "GET", expect: "401" },
    { id: "front.tokens-new", url: `${app}/tokens/new`, method: "POST", headers: { origin: app }, expect: "401" },
    { id: "front.oauth-token", url: `${app}/oauth/token`, method: "POST", headers: { origin: app }, expect: "401" },
    { id: "front.oauth-authorize", url: `${app}/oauth/authorize`, method: "GET", expect: signIn },
    { id: "front.oauth-metadata", url: `${app}/.well-known/oauth-authorization-server`, method: "GET", expect: signIn },
    { id: "front.page", url: `${app}/`, method: "GET", expect: signIn },
    { id: "front.forged-host", url: `${app}/`, method: "GET", headers: { "x-forwarded-host": "audit.example.com" }, expect: "400" },
    { id: "front.signed-out", url: `${app}${SIGNED_OUT_AT}`, method: "GET", expect: "200" },
    {
      id: "front.forged-cookie",
      url: `${app}/api/health`,
      method: "GET",
      headers: { cookie: `${ALB_COOKIE_PREFIX}-0=forged` },
      expect: "401",
    },
  ];
}

/**
 * The requests a stranger makes at a Cloudflare instance's front door. `members`: only the organization's people come
 * in (SSO); `agents`: EXTERNAL_AGENTS as the server reads it (unset is "oauth").
 */
export function cloudflareProbes(host: string, members: boolean, agents: string): FrontProbe[] {
  const app = `https://${host}`;
  const probes: FrontProbe[] = [
    { id: "front.http", url: `http://${host}/audit`, method: "GET", expect: "refused" },
    { id: "front.page", url: `${app}/`, method: "GET", expect: members ? "refused" : "200" },
  ];
  if (agents == "off")
    return [
      ...probes,
      { id: "front.mcp", url: `${app}/mcp`, method: "POST", headers: { origin: app }, expect: "404" },
      { id: "front.oauth-metadata", url: `${app}/.well-known/oauth-authorization-server`, method: "GET", expect: "404" },
      { id: "front.tokens-new", url: `${app}/tokens/new`, method: "POST", headers: { origin: app }, expect: "404" },
    ];
  return [
    ...probes,
    { id: "front.mcp", url: `${app}/mcp`, method: "POST", headers: { origin: app }, expect: "401" },
    { id: "front.mcp-get", url: `${app}/mcp`, method: "GET", expect: "401" },
    { id: "front.agent-bridge", url: `${app}/api/agent/bridge`, method: "GET", expect: "401" },
    { id: "front.tokens-new", url: `${app}/tokens/new`, method: "POST", headers: { origin: app }, expect: "refused" },
    { id: "front.oauth-token", url: `${app}/oauth/token`, method: "POST", headers: { origin: app }, expect: "refused" },
  ];
}

const answerText = (a: FrontAnswer | null | undefined) =>
  a == null ? null : a.status >= 300 && a.status < 400 ? `redirect ${a.location ?? ""}` : String(a.status);

/**
 * Each probe's answer as a fact: what it must get beside what it got. `refusal`: what a "refused" answer must be on
 * this host, where any 3xx or 4xx is not enough (a redirect elsewhere sends a stranger to another site).
 */
export const frontFacts = (
  probes: FrontProbe[],
  answers: Record<string, FrontAnswer | null>,
  refusal?: (p: FrontProbe, a: FrontAnswer) => boolean | undefined
): Fact[] =>
  probes.map((p) => {
    const a = answers[p.id];
    const got = answerText(a);
    const ok =
      got != null &&
      (p.expect == "refused"
        ? (refusal?.(p, a!) ?? (a!.status >= 300 && a!.status < 500))
        : p.expect.startsWith("redirect ")
          ? got.startsWith(p.expect)
          : got == p.expect);
    return fact(p.id, "front", p.expect, got, ok);
  });
