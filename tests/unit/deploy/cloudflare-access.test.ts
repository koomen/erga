// Automated Cloudflare Access configuration (deploy/hosts/cloudflare/access.ts) against tests/mocks/mock-cloudflare.ts:
// - Creates main self-hosted app (Managed OAuth + DCR + /oauth/device/done + localhost/loopback) and /_edge/vouch Bypass app when absent.
// - Enables Managed OAuth + DCR on an existing main app while preserving allowed_idps, extra allowed_uris, and reusable policies.
// - Narrows a legacy 7-path open-paths Bypass app to /_edge/vouch while preserving its reusable bypass policy.
// - Completely idempotent on a second run (zero PUT/POST mutations).
// - Fails cleanly on team mismatch or unknown explicit --aud.

import { describe, expect, test } from "bun:test";
import { accessBypassDomains, accessOAuthConfig, ensureAccessApps } from "../../../deploy/hosts/cloudflare/access.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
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
