// Automated Cloudflare Access configuration (deploy/hosts/cloudflare/access.ts) against tests/mocks/mock-cloudflare.ts:
// - Creates main self-hosted app (Managed OAuth + DCR + /oauth/device/done + localhost/loopback) and /_edge/vouch Bypass app when absent.
// - Enables Managed OAuth + DCR on an existing main app while preserving allowed_idps, extra allowed_uris, and reusable policies.
// - Narrows a legacy 7-path open-paths Bypass app to /_edge/vouch while preserving its reusable bypass policy.
// - Completely idempotent on a second run (zero PUT/POST mutations).
// - Fails cleanly on team mismatch or unknown explicit --aud.
// - --recheck-hours: the session's length of the application, which the server's sign-in setting carries too.

import { describe, expect, test } from "bun:test";
import { accessBypassDomains, accessOAuthConfig, ensureAccessApps } from "../../../deploy/hosts/cloudflare/access.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { readOptions } from "../../../deploy/own/cli.ts";
import { missing, nothingSeen, planText, type Seen, step } from "../../../deploy/own/flow.ts";
import { ssoSetting, varsOf } from "../../../deploy/own/plan.ts";
import { ACCOUNT_ID, mockCloudflare } from "../../mocks/mock-cloudflare.ts";

const HOST = "erga.example.com";

describe("ensureAccessApps", () => {
  test("creates main self-hosted app with Managed OAuth and /_edge/vouch bypass app when absent, then is idempotent", async () => {
    const mock = mockCloudflare();
    const cf = new Cloudflare("mock-token", mock.fetch);

    const first = await ensureAccessApps(cf, ACCOUNT_ID, { host: HOST, team: "acme" });
    expect(first).toMatchObject({
      team: "acme",
      mainCreated: true,
      mainUpdated: false,
      bypassCreated: true,
      bypassUpdated: false,
      needsAllowPolicy: true,
    });
    expect(first.aud).toMatch(/^[0-9a-f]{64}$/);
    expect(mock.state.accessApps?.length).toBe(2);

    const main = mock.state.accessApps!.find((a) => a.id == first.mainId)!;
    expect(main.oauth_configuration).toEqual(accessOAuthConfig(HOST));
    expect(main.oauth_configuration.dynamic_client_registration.allowed_uris).toEqual([`https://${HOST}/oauth/device/done`]);
    expect(main.oauth_configuration.dynamic_client_registration.allow_any_on_localhost).toBe(true);
    expect(main.oauth_configuration.dynamic_client_registration.allow_any_on_loopback).toBe(true);

    const bypass = mock.state.accessApps!.find((a) => a.id == first.bypassId)!;
    expect(bypass.self_hosted_domains).toEqual(accessBypassDomains(HOST));
    expect(bypass.self_hosted_domains).toEqual([`${HOST}/api/health`]);
    expect(bypass.policies).toMatchObject([{ decision: "bypass", include: [{ everyone: {} }] }]);

    // Second run is a complete no-op: zero PUTs or POSTs.
    const callsBefore = mock.state.calls.length;
    const second = await ensureAccessApps(cf, ACCOUNT_ID, { host: HOST, team: "acme", aud: first.aud });
    expect(second).toMatchObject({
      team: "acme",
      aud: first.aud,
      mainId: first.mainId,
      bypassId: first.bypassId,
      mainCreated: false,
      mainUpdated: false,
      bypassCreated: false,
      bypassUpdated: false,
      needsAllowPolicy: false,
    });
    const writes = mock.state.calls.slice(callsBefore).filter((c) => !c.startsWith("GET "));
    expect(writes).toEqual([]);
  });

  test("enables Managed OAuth on an existing app and narrows a legacy 7-path bypass app while preserving IdPs, extra URIs, and reusable policies", async () => {
    const mock = mockCloudflare();
    const cf = new Cloudflare("mock-token", mock.fetch);
    const existingAud = "e".repeat(64);
    mock.state.accessApps = [
      {
        id: "app-existing-main",
        name: HOST,
        type: "self_hosted",
        aud: existingAud,
        domain: HOST,
        self_hosted_domains: [HOST],
        allowed_idps: ["idp-github-1"],
        session_duration: "12h",
        same_site_cookie_attribute: "strict",
        policies: [{ id: "pol-allow-reusable", decision: "allow", reusable: true, precedence: 1 }],
        oauth_configuration: {
          enabled: false,
          dynamic_client_registration: {
            enabled: false,
            allowed_uris: ["https://claude.ai/api/mcp/auth_callback"],
          },
        },
      },
      {
        id: "app-existing-bypass",
        name: `${HOST} open paths`,
        type: "self_hosted",
        aud: "b".repeat(64),
        domain: `${HOST}/_edge/vouch`,
        self_hosted_domains: [
          `${HOST}/_edge/vouch`,
          `${HOST}/.well-known/oauth-authorization-server`,
          `${HOST}/.well-known/oauth-protected-resource`,
          `${HOST}/mcp`,
          `${HOST}/oauth/token`,
          `${HOST}/llms.txt`,
          `${HOST}/bridge`,
        ],
        policies: [{ id: "pol-bypass-reusable", decision: "bypass", reusable: true, precedence: 1 }],
      },
    ];

    const res = await ensureAccessApps(cf, ACCOUNT_ID, { host: HOST, team: "acme", aud: existingAud });
    expect(res).toEqual({
      team: "acme",
      aud: existingAud,
      mainId: "app-existing-main",
      bypassId: "app-existing-bypass",
      mainCreated: false,
      mainUpdated: true,
      bypassCreated: false,
      bypassUpdated: true,
      needsAllowPolicy: false,
    });

    const main = mock.state.accessApps.find((a) => a.id == "app-existing-main")!;
    expect(main.allowed_idps).toEqual(["idp-github-1"]);
    expect(main.session_duration).toBe("12h");
    expect(main.same_site_cookie_attribute).toBe("strict");
    expect(main.policies).toEqual([{ id: "pol-allow-reusable", decision: "allow", reusable: true, precedence: 1 }]);
    expect(main.oauth_configuration.enabled).toBe(true);
    expect(main.oauth_configuration.dynamic_client_registration.allowed_uris).toEqual([
      "https://claude.ai/api/mcp/auth_callback",
      `https://${HOST}/oauth/device/done`,
    ]);

    const bypass = mock.state.accessApps.find((a) => a.id == "app-existing-bypass")!;
    expect(bypass.self_hosted_domains).toEqual([`${HOST}/api/health`]);
    expect(bypass.policies).toEqual([{ id: "pol-bypass-reusable", decision: "bypass", reusable: true, precedence: 1 }]);
  });

  test("--recheck-hours sets the session's length of the application, new or existing, and nothing else of it; without it the session stays", async () => {
    const mock = mockCloudflare();
    const cf = new Cloudflare("mock-token", mock.fetch);
    // A new application lasts the hours given.
    const first = await ensureAccessApps(cf, ACCOUNT_ID, { host: HOST, team: "acme", hours: 8 });
    const main = () => (mock.state.accessApps ?? []).find((a) => a.id == first.mainId)!;
    expect([first.mainCreated, main().session_duration]).toEqual([true, "8h"]);
    // The same hours again: no write.
    let before = mock.state.calls.length;
    expect((await ensureAccessApps(cf, ACCOUNT_ID, { host: HOST, team: "acme", aud: first.aud, hours: 8 })).mainUpdated).toBe(false);
    expect(mock.state.calls.slice(before).filter((c) => !c.startsWith("GET "))).toEqual([]);
    // Other hours: one write, which keeps the application's Managed OAuth.
    const oauth = main().oauth_configuration;
    const lines: string[] = [];
    const again = await ensureAccessApps(cf, ACCOUNT_ID, {
      host: HOST,
      team: "acme",
      aud: first.aud,
      hours: 48,
      print: (l) => lines.push(l),
    });
    expect([again.mainUpdated, main().session_duration, main().oauth_configuration]).toEqual([true, "48h", oauth]);
    expect(lines).toEqual([`Access: the session of ${HOST} lasts 48 hours now.`]);
    // A run with no hours leaves the session as it is, and says that the server shows a day.
    before = mock.state.calls.length;
    lines.length = 0;
    await ensureAccessApps(cf, ACCOUNT_ID, { host: HOST, team: "acme", aud: first.aud, print: (l) => lines.push(l) });
    expect(mock.state.calls.slice(before).filter((c) => !c.startsWith("GET "))).toEqual([]);
    expect(main().session_duration).toBe("48h");
    expect(lines).toEqual([
      `NOTE: the session of ${HOST} at Cloudflare Access lasts 48h, and Erga's Sign-in page shows the re-check as 24 hours: run setup with --recheck-hours to set both.`,
    ]);
  });

  test("rejects mismatched team name or unknown explicit AUD", async () => {
    const mock = mockCloudflare();
    const cf = new Cloudflare("mock-token", mock.fetch);
    await expect(ensureAccessApps(cf, ACCOUNT_ID, { host: HOST, team: "other-team" })).rejects.toThrow(
      "This Cloudflare account's Zero Trust team is acme, not other-team."
    );
    await expect(ensureAccessApps(cf, ACCOUNT_ID, { host: HOST, team: "acme", aud: "9".repeat(64) })).rejects.toThrow(
      `No Cloudflare Access application in team acme has Audience tag ${"9".repeat(64)}.`
    );
  });
});

test("--recheck-hours is an answer of the sign-in with Cloudflare Access: the server's setting carries it, a run that gives another changes it, and a run that names no sign-in keeps it", () => {
  const options = (...args: string[]) => readOptions(HOST, args);
  const AUD = "f".repeat(64);
  const access = [
    "--host",
    "cloudflare",
    "--sign-in",
    "sso",
    "--team",
    "acme",
    "--aud",
    AUD,
    "--pages",
    "example-pages.com",
    "--deploys",
    "local",
  ];
  const a = options(...access).answers;
  const eight = options(...access, "--recheck-hours", "8").answers;
  expect(eight.recheckHours).toBe("8");
  for (const bad of ["0", "721", "1.5", "day"])
    expect(options("--recheck-hours", bad).problems).toEqual([`--recheck-hours: "${bad}" isn't a whole number of hours from 1 to 720.`]);
  // Left out, the setting says nothing of it: an instance from before stays as it is.
  expect(JSON.parse(ssoSetting(a)!)).toEqual({ access: { team: "acme", aud: AUD } });
  expect(JSON.parse(ssoSetting(eight)!)).toEqual({ access: { team: "acme", aud: AUD, hours: 8 } });
  // An instance that runs with the first setting: the hours change the sign-in's setting, with an admin too.
  const built: Seen = {
    ...nothingSeen,
    login: { ok: true },
    choices: [{ id: "a".repeat(32), name: "Ada Lovelace" }],
    zones: ["example.com", "example-pages.com"],
    account: "a".repeat(32),
    live: { version: "abc123", healthy: true, signIn: "ok" },
    vars: varsOf(a, undefined),
  };
  const at = (answers: typeof a, seen: Seen) => {
    const first = step(answers, seen);
    return step(first.answers, seen);
  };
  expect(at(eight, built).state).toEqual({ at: "update", vars: ["SSO"] });
  expect(at(eight, { ...built, admin: true }).state).toEqual({ at: "move", vars: ["SSO"], pages: null });
  // An instance with an admin keeps its hours in a run that names no sign-in.
  const bare = options("--host", "cloudflare", "--pages", "example-pages.com", "--deploys", "local").answers;
  const kept = at(bare, { ...built, vars: varsOf(eight, undefined), admin: true });
  expect([kept.answers.recheckHours, kept.state]).toEqual(["8", { at: "done" }]);
  expect(planText(eight, built).join("\n")).toContain(
    "(the team acme; Access's session lasts 8 hours, and a sign-in is checked again then)"
  );
  // Only a front that holds the session has it: an issuer's sign-in on Cloudflare, and no single sign-on, say why.
  const only =
    "--recheck-hours is only where a front holds the session (Cloudflare Access: --sign-in sso --team; AWS SSO): leave it out. Elsewhere an admin sets the re-check on the server's Sign-in page.";
  expect(missing({ ...eight, team: "", aud: "", issuer: "https://idp.example.com", client: "c" })).toEqual([only]);
  expect(missing({ ...eight, signIn: "", team: "", aud: "", given: ["recheckHours"] })).toEqual([only]);
});
