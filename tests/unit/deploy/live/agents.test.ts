// `bun erga live` (deploy/live/agents.ts): token expiry caps, trusted redirects and the approval-words check.

import { expect, test } from "bun:test";
import {
  approvalRedirectOf,
  evaluateApprovalWords,
  extractTokenExpSec,
  trustedRedirectLocation,
  trustedRedirectsOf,
  verifyGrantCapExpiry,
} from "../../../../deploy/live/agents.ts";

test("live agent check helpers validate token expiry caps and parse trusted redirect vars", () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const payload = Buffer.from(JSON.stringify({ p: "sso", sub: "sub-ada", g: "g1", e: Math.floor((now + 2 * day) / 1000) })).toString(
    "base64url"
  );
  const tok = `a.${payload}.sig`;
  expect(extractTokenExpSec(tok, "e")).toBe(Math.floor((now + 2 * day) / 1000));
  expect(extractTokenExpSec("not-a-token", "e")).toBeNull();
  const refreshPayload = Buffer.from(JSON.stringify({ p: "sso", sub: "sub-ada", g: "g1", u: Math.floor((now + 2 * day) / 1000) })).toString(
    "base64url"
  );
  expect(extractTokenExpSec(`r.${refreshPayload}.sig`, "u")).toBe(Math.floor((now + 2 * day) / 1000));
  expect(extractTokenExpSec(`r.${refreshPayload}.sig`, "e")).toBeNull();
  expect(extractTokenExpSec(`a.${Buffer.from("{bad-json").toString("base64url")}.sig`, "e")).toBeNull();
  expect(extractTokenExpSec(`a.${Buffer.from(JSON.stringify({ e: "string" })).toString("base64url")}.sig`, "e")).toBeNull();

  // Within 2-day cap -> ok
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: now + 2 * day,
      tokenExpSec: Math.floor((now + 2 * day) / 1000),
      label: "pasted token",
    })
  ).toBeNull();

  // Exceeds 2-day cap -> clear error
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: now + 30 * day,
      tokenExpSec: Math.floor((now + 2 * day) / 1000),
      label: "pasted token",
    })
  ).toContain("exceeding 2 d sign_in_days cap");

  // Signed token exceeds 2-day cap -> clear error
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: now + 2 * day,
      tokenExpSec: Math.floor((now + 30 * day) / 1000),
      label: "OAuth refresh token",
    })
  ).toContain("exceeding 2 d sign_in_days cap");

  // OAuth refresh token within cap (grantExpiresMs: null) -> ok
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: null,
      tokenExpSec: Math.floor((now + 2 * day) / 1000),
      label: "OAuth refresh token",
    })
  ).toBeNull();

  // Missing both expiry values and expiring too soon -> clear errors
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 2,
      grantExpiresMs: null,
      tokenExpSec: null,
      label: "OAuth refresh token",
    })
  ).toContain("returned neither grant expiry nor signed token expiry");
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 5,
      grantExpiresMs: now + day,
      tokenExpSec: null,
      label: "pasted token",
    })
  ).toContain("expires too soon");
  expect(
    verifyGrantCapExpiry({
      beforeMs: now,
      afterMs: now + 500,
      capDays: 5,
      grantExpiresMs: null,
      tokenExpSec: Math.floor((now + day) / 1000),
      label: "OAuth refresh token",
    })
  ).toContain("signed token expires too soon");

  expect(trustedRedirectsOf(undefined)).toEqual([]);
  expect(() => trustedRedirectsOf({ OAUTH_TRUSTED_REDIRECTS: "not-a-uri" })).toThrow(/invalid redirect URI/);
  expect(trustedRedirectsOf({ OAUTH_TRUSTED_REDIRECTS: "https://a.example.org/cb, https://b.example.org/cb" })).toEqual([
    "https://a.example.org/cb",
    "https://b.example.org/cb",
  ]);
  expect(trustedRedirectsOf({ OAUTH_TRUSTED_REDIRECTS: '["https://trusted.example.org/cb","https://other.example.org/cb"]' })).toEqual([
    "https://trusted.example.org/cb",
    "https://other.example.org/cb",
  ]);

  const authEndpoint = "https://staging.example.com/oauth/authorize";
  const redirectUri = "https://trusted.example.org/cb";
  const hit = trustedRedirectLocation({
    status: 302,
    url: `${authEndpoint}?client_id=c`,
    authEndpoint,
    location: `${redirectUri}?code=abc&state=s`,
    redirectUri,
  });
  expect(hit?.searchParams.get("code")).toBe("abc");
  expect(
    trustedRedirectLocation({ status: 200, url: authEndpoint, authEndpoint, location: `${redirectUri}?code=abc`, redirectUri })
  ).toBeNull();
  expect(
    trustedRedirectLocation({ status: 302, url: authEndpoint, authEndpoint, location: "https://evil.example.org/cb?code=abc", redirectUri })
  ).toBeNull();
});

test("approval-words skips 400 loopback refusal only when public OAuth metadata is 404, or uses an untrusted configured redirect", () => {
  expect(approvalRedirectOf(undefined)).toEqual({ uri: "http://127.0.0.1:49152/callback", configured: false });
  expect(
    approvalRedirectOf({
      EXTERNAL_AGENTS: "off",
      OAUTH_REDIRECTS: JSON.stringify(["https://trusted.example.com/callback"]),
      OAUTH_TRUSTED_REDIRECTS: JSON.stringify(["https://trusted.example.com/callback"]),
    })
  ).toEqual({ uri: "http://127.0.0.1:49152/callback", configured: false });
  expect(
    approvalRedirectOf({
      EXTERNAL_AGENTS: "off",
      OAUTH_REDIRECTS: JSON.stringify(["https://trusted.example.com/callback", "https://app.example.com/cb"]),
      OAUTH_TRUSTED_REDIRECTS: JSON.stringify(["https://trusted.example.com/callback"]),
    })
  ).toEqual({ uri: "https://app.example.com/cb", configured: true });

  // agents=off + privateHost (staging-aws, staging-alb): 400 loopback refusal + 404 metadata skips cleanly.
  expect(
    evaluateApprovalWords({
      status: 400,
      body: "This authorization request isn't valid.",
      card: "",
      metaStatus: 404,
      configuredRedirect: false,
    })
  ).toEqual({ ok: null, note: "public OAuth is off (400 loopback refused, metadata 404)" });
  // 401/404 skips cleanly.
  expect(evaluateApprovalWords({ status: 404, body: "Not found", card: "", metaStatus: null })).toEqual({
    ok: null,
    note: "public OAuth is off (404)",
  });
  // 400 when public OAuth IS enabled (metadata 200) or for a configured redirect must FAIL, never skip.
  expect(
    evaluateApprovalWords({
      status: 400,
      body: "This authorization request isn't valid.",
      card: "",
      metaStatus: 200,
      configuredRedirect: false,
    })
  ).toEqual({ ok: false, note: "authorize answered 400: This authorization request isn't valid." });
  expect(
    evaluateApprovalWords({
      status: 400,
      body: "This authorization request isn't valid.",
      card: "",
      metaStatus: 404,
      configuredRedirect: true,
    })
  ).toEqual({ ok: false, note: "authorize answered 400: This authorization request isn't valid." });
  // 200 with expected approval words passes; unexpected words fail.
  expect(
    evaluateApprovalWords({
      status: 200,
      body: "",
      card: "An app that calls itself Erga live check wants to act for you: reading and editing your documents.",
      metaStatus: null,
    })
  ).toEqual({ ok: true, note: "authorize page (not approved)" });
  expect(evaluateApprovalWords({ status: 200, body: "", card: "Something else", metaStatus: null })).toEqual({
    ok: false,
    note: "the authorize page says: Something else",
  });
});
