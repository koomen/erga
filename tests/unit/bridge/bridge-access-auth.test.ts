// erga-bridge Cloudflare Access OAuth discovery, local PKCE loopback, remote code paste,
// refresh rotation, revoked-grant recovery, GitHub Releases installer/updater, and connect dialog prompt.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cachedToken,
  clientIdFromLabel,
  DEVICE_FLOW_DEPRECATION,
  discoverAuth,
  ergaFetch,
  type Fetch,
  grantLabelFor,
  login,
  oauthAccessRemote,
  oauthRefresh,
  saveToken,
  startAccessLoopback,
} from "../../../bridge/core/auth.ts";
import { clientLabel } from "../../../gate/core.ts";
import { normalizeUpdateSource, pinnedUrl, readPinnedOrigin, sha256Hex, writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { bridgePrompt } from "../../../client/common/connect-dialog.ts";
import { packBridgeRelease } from "../../../deploy/pipeline/bridge-release.ts";
import { bridgeAssetUrl, bridgeInstallUrl, bridgeReleaseBase, installerScript } from "../../../shared/bridge-install.ts";

const tmps: string[] = [];
const prevHome = process.env.ERGA_HOME;

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "erga-bridge-access-"));
  tmps.push(dir);
  process.env.ERGA_HOME = dir;
  return dir;
}

afterEach(() => {
  if (prevHome == null) delete process.env.ERGA_HOME;
  else process.env.ERGA_HOME = prevHome;
  while (tmps.length) rmSync(tmps.pop()!, { recursive: true, force: true });
});

const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");

describe("discoverAuth", () => {
  test("detects standard Erga device-code host", async () => {
    const fakeFetch: Fetch = async (url) => {
      expect(url).toBe("https://erga.example.com/.well-known/oauth-authorization-server");
      return Response.json({
        device_authorization_endpoint: "https://erga.example.com/oauth/device_authorization",
        token_endpoint: "https://erga.example.com/oauth/token",
      });
    };
    expect(await discoverAuth("https://erga.example.com", fakeFetch)).toMatchObject({
      kind: "device",
      device_authorization_endpoint: "https://erga.example.com/oauth/device_authorization",
      token_endpoint: "https://erga.example.com/oauth/token",
    });
  });

  test("detects Cloudflare Access directly from /.well-known/oauth-authorization-server (200 without device endpoint)", async () => {
    const fakeFetch: Fetch = async () =>
      Response.json({
        authorization_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app1/authorization",
        token_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app1/token",
        registration_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app1/registration",
      });
    expect(await discoverAuth("https://erga.example.com", fakeFetch)).toEqual({
      kind: "access",
      issuer: "https://acme.cloudflareaccess.com",
      authorization_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app1/authorization",
      token_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app1/token",
      registration_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app1/registration",
      resource: "https://erga.example.com",
    });
  });

  test("discovers Cloudflare Access via RFC 9728 401 WWW-Authenticate resource_metadata", async () => {
    const fakeFetch: Fetch = async (url) => {
      if (url == "https://erga.example.com/.well-known/oauth-authorization-server") {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="https://erga.example.com/.well-known/oauth-protected-resource/custom", error="invalid_token"',
          },
        });
      }
      if (url == "https://erga.example.com/.well-known/oauth-protected-resource/custom") {
        return Response.json({
          authorization_servers: ["https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2"],
        });
      }
      if (url == "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2/.well-known/oauth-authorization-server") {
        return Response.json({
          authorization_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2/authorization",
          token_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2/token",
          registration_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2/registration",
        });
      }
      return new Response("Not found", { status: 404 });
    };
    expect(await discoverAuth("https://erga.example.com", fakeFetch)).toEqual({
      kind: "access",
      issuer: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2",
      authorization_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2/authorization",
      token_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2/token",
      registration_endpoint: "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/app2/registration",
      resource: "https://erga.example.com",
    });
  });
});

describe("Access PKCE flows (local loopback and remote code paste)", () => {
  const accessMeta = {
    kind: "access" as const,
    issuer: "https://acme.cloudflareaccess.com",
    authorization_endpoint: "https://acme.cloudflareaccess.com/oauth/authorize",
    token_endpoint: "https://acme.cloudflareaccess.com/oauth/token",
    registration_endpoint: "https://acme.cloudflareaccess.com/oauth/register",
    resource: "https://erga.example.com",
  };

  test("local loopback registers DCR client, rejects bad state, verifies PKCE S256 verifier on exchange, and saves tokenEndpoint", async () => {
    tempHome();
    let registeredRedirect = "";
    let seenVerifier = "";
    let seenCode = "";
    const fakeFetch: Fetch = async (url, init) => {
      if (url == accessMeta.registration_endpoint) {
        const body = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
        registeredRedirect = body.redirect_uris[0];
        return Response.json({ client_id: "cf-dcr-local-1" }, { status: 201 });
      }
      if (url == accessMeta.token_endpoint) {
        const params = new URLSearchParams(String(init?.body));
        seenVerifier = params.get("code_verifier") ?? "";
        seenCode = params.get("code") ?? "";
        expect(params.get("redirect_uri")).toBe(registeredRedirect);
        expect(params.get("client_id")).toBe("cf-dcr-local-1");
        return Response.json({
          access_token: "cf-access-tok-1",
          refresh_token: "cf-refresh-tok-1",
          expires_in: 900,
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const pending = await startAccessLoopback("https://erga.example.com", "erga-bridge", accessMeta, { fetch: fakeFetch });
    try {
      const authUrl = new URL(pending.authUrl);
      const redirectUri = authUrl.searchParams.get("redirect_uri")!;
      const state = authUrl.searchParams.get("state")!;
      const challenge = authUrl.searchParams.get("code_challenge")!;
      expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      expect(registeredRedirect).toBe(redirectUri);
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

      // Bad state is rejected with 400 and does not settle the login promise.
      const bad = await fetch(`${redirectUri}?code=x&state=wrong-state`);
      expect(bad.status).toBe(400);

      // Valid callback exchanges code + PKCE verifier and returns 200 HTML.
      const good = await fetch(`${redirectUri}?code=cf-code-777&state=${encodeURIComponent(state)}`);
      expect(good.status).toBe(200);
      expect(await good.text()).toContain("Connected");

      const saved = await pending.wait();
      expect(seenCode).toBe("cf-code-777");
      expect(s256(seenVerifier)).toBe(challenge);
      expect(saved).toMatchObject({
        origin: "https://erga.example.com",
        accessToken: "cf-access-tok-1",
        refreshToken: "cf-refresh-tok-1",
        clientId: "cf-dcr-local-1",
        tokenEndpoint: accessMeta.token_endpoint,
        authKind: "access",
      });
      expect(cachedToken("https://erga.example.com", "erga-bridge")).toEqual(saved);
    } finally {
      pending.close();
    }
  });

  test("local loopback rejects cleanly when user denies consent", async () => {
    tempHome();
    const fakeFetch: Fetch = async () => Response.json({ client_id: "cf-dcr-deny" }, { status: 201 });
    const pending = await startAccessLoopback("https://erga.example.com", "erga-bridge", accessMeta, { fetch: fakeFetch });
    try {
      const wait = pending.wait();
      const authUrl = new URL(pending.authUrl);
      const redirectUri = authUrl.searchParams.get("redirect_uri")!;
      const state = authUrl.searchParams.get("state")!;
      const res = await fetch(`${redirectUri}?error=access_denied&error_description=User+clicked+deny&state=${encodeURIComponent(state)}`);
      expect(res.status).toBe(200);
      await expect(wait).rejects.toThrow("Denied on the page");
    } finally {
      pending.close();
    }
  });

  test("remote code paste registers /oauth/device/done redirect_uri, keeps PKCE verifier local, and exchanges pasted code", async () => {
    tempHome();
    let seenUrl = "";
    let seenVerifier = "";
    const fakeFetch: Fetch = async (url, init) => {
      if (url == accessMeta.registration_endpoint) {
        const body = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
        expect(body.redirect_uris).toEqual(["https://erga.example.com/oauth/device/done"]);
        return Response.json({ client_id: "cf-dcr-remote-1" }, { status: 201 });
      }
      if (url == accessMeta.token_endpoint) {
        const params = new URLSearchParams(String(init?.body));
        seenVerifier = params.get("code_verifier") ?? "";
        expect(params.get("code")).toBe("REMOTE-CODE-99");
        expect(params.get("redirect_uri")).toBe("https://erga.example.com/oauth/device/done");
        return Response.json({ access_token: "cf-remote-tok", refresh_token: "cf-remote-ref", expires_in: 900 });
      }
      return new Response("Not found", { status: 404 });
    };

    const saved = await oauthAccessRemote("https://erga.example.com", "erga-bridge", accessMeta, {
      fetch: fakeFetch,
      show: (url) => {
        seenUrl = url;
      },
      readCode: async () => "REMOTE-CODE-99",
    });
    const authUrl = new URL(seenUrl);
    expect(authUrl.searchParams.get("redirect_uri")).toBe("https://erga.example.com/oauth/device/done");
    expect(s256(seenVerifier)).toBe(authUrl.searchParams.get("code_challenge")!);
    expect(seenUrl).not.toContain(seenVerifier);
    expect(saved).toMatchObject({
      accessToken: "cf-remote-tok",
      refreshToken: "cf-remote-ref",
      tokenEndpoint: accessMeta.token_endpoint,
      authKind: "access",
    });
  });

  test("oauthRefresh uses stored tokenEndpoint and persists rotated refresh_token; ergaFetch recovers when revoked grant stays 401", async () => {
    tempHome();
    const refreshed = await oauthRefresh("https://erga.example.com", "cf-client-rot", "ref-v1", {
      tokenEndpoint: accessMeta.token_endpoint,
      fetch: async (url, init) => {
        expect(url).toBe(accessMeta.token_endpoint);
        const params = new URLSearchParams(String(init?.body));
        expect(params.get("grant_type")).toBe("refresh_token");
        expect(params.get("refresh_token")).toBe("ref-v1");
        expect(params.get("client_id")).toBe("cf-client-rot");
        return Response.json({ access_token: "fresh-tok-v2", refresh_token: "ref-v2", expires_in: 900 });
      },
    });
    expect(refreshed).toEqual({
      status: 200,
      tokens: { clientId: "cf-client-rot", accessToken: "fresh-tok-v2", refreshToken: "ref-v2", expiresIn: 900 },
    });

    // ergaFetch sends User-Agent: erga-bridge, tries refresh on 401, and if the server STILL returns 401
    // (revoked grant in Erga Settings), clears the dead token instead of looping forever.
    saveToken({
      origin: "https://erga.example.com",
      clientName: "erga-bridge",
      accessToken: "revoked-tok",
      refreshToken: "ref-revoked",
      clientId: "cf-client-revoked",
      expiresAt: Date.now() + 600_000,
      tokenEndpoint: accessMeta.token_endpoint,
      authKind: "access",
    });
    const seenUa: string[] = [];
    const revokedFetch: Fetch = async (url, init) => {
      if (url == accessMeta.token_endpoint) {
        return Response.json({ access_token: "refreshed-still-revoked", refresh_token: "ref-rot-2", expires_in: 900 });
      }
      seenUa.push(new Headers(init?.headers).get("user-agent") ?? "");
      return new Response("Unauthorized", { status: 401 });
    };
    const res = await ergaFetch(
      "https://erga.example.com",
      "erga-bridge",
      "/api/tools/whoami",
      {},
      { fetch: revokedFetch, interactive: false }
    );
    expect(res.status).toBe(401);
    expect(seenUa.every((ua) => ua == "erga-bridge")).toBe(true);
    // Dead token was cleared so the next interactive login registers a fresh client_id cleanly.
    expect(cachedToken("https://erga.example.com", "erga-bridge")).toBeNull();
  });
});

describe("GitHub Releases installer, updater pinning, release packer, and connect dialog prompt", () => {
  test("bridgeInstallUrl, bridgeAssetUrl, and installerScript resolve GitHub Releases and verify SHA-256", () => {
    const base = bridgeReleaseBase("example/erga");
    expect(base).toBe("https://github.com/example/erga/releases/download/bridge-latest");
    expect(bridgeInstallUrl("https://erga.example.com", "example/erga")).toBe(`${base}/install.sh`);
    expect(bridgeInstallUrl("https://erga.example.com", null)).toBe("https://erga.example.com/bridge/install.sh");
    expect(bridgeAssetUrl(base, "latest.json")).toBe(`${base}/latest.json`);
    expect(bridgeAssetUrl("https://erga.example.com", "latest.json")).toBe("https://erga.example.com/bridge/latest.json");

    const script = installerScript(base);
    expect(script).toContain(`SOURCE="${base}"`);
    expect(script).toContain(`LATEST_URL="${base}/latest.json"`);
    expect(script).toContain(`BUNDLE_URL="${base}/bridge.js"`);
    expect(script).toContain("shasum");
    expect(script).toContain("sha256sum");
  });

  test("bridge registers '<client> · <host>' grant names, logs device-flow deprecation notice while keeping it working, and supports pasted tokens", async () => {
    tempHome();
    const label = grantLabelFor("Erga Bridge", { host: "dev-box.example.local" });
    expect(label).toBe("Erga Bridge · dev-box");
    expect(clientLabel(clientIdFromLabel(label))).toBe("Erga Bridge · dev-box");
    expect(grantLabelFor("Erga Bridge", { grantName: "Custom Laptop" })).toBe("Custom Laptop");

    // Pasted token login saves directly with authKind: "pasted".
    const pasted = await login("https://bridge-only.example.com", "Erga Bridge", {
      token: "a.pasted.token",
      grantName: "Erga Bridge · work-mac",
    });
    expect(pasted).toMatchObject({
      origin: "https://bridge-only.example.com",
      clientName: "Erga Bridge",
      grantName: "Erga Bridge · work-mac",
      accessToken: "a.pasted.token",
      authKind: "pasted",
    });

    // Device flow still succeeds for one release, registers `<client>~<host>`, and logs a deprecation notice.
    const logs: string[] = [];
    let seenClientId = "";
    const deviceFetch: Fetch = async (url, init) => {
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer: "https://oauth.example.com",
          authorization_endpoint: "https://oauth.example.com/oauth/authorize",
          device_authorization_endpoint: "https://oauth.example.com/oauth/device_authorization",
          token_endpoint: "https://oauth.example.com/oauth/token",
          registration_endpoint: "https://oauth.example.com/oauth/register",
        });
      }
      if (url.endsWith("/oauth/device_authorization")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { client_id?: string };
        seenClientId = body.client_id ?? "";
        return Response.json({
          device_code: "dc-1",
          user_code: "BCDF-GHJK",
          verification_uri: "https://oauth.example.com/oauth/device",
          verification_uri_complete: "https://oauth.example.com/oauth/device?code=v1",
          expires_in: 600,
          interval: 1,
        });
      }
      if (url.endsWith("/oauth/device_authorization/poll")) {
        return Response.json({ code: "code-1", redirect_uri: "https://oauth.example.com/oauth/device/done" });
      }
      if (url.endsWith("/oauth/token")) {
        return Response.json({ access_token: "a.dev.tok", refresh_token: "r.dev.tok", expires_in: 3600 });
      }
      return new Response("not found", { status: 404 });
    };
    const logged = await login("https://oauth.example.com", "Erga Bridge", {
      open: false,
      host: "work-mac.local",
      pollMs: 10,
      fetch: deviceFetch,
      log: (line) => logs.push(line),
    });
    expect(seenClientId).toBe("Erga-Bridge~work-mac");
    expect(clientLabel(seenClientId)).toBe("Erga Bridge · work-mac");
    expect(logged.grantName).toBe("Erga Bridge · work-mac");
    expect(logged.authKind).toBe("device");
    expect(logs).toContain(DEVICE_FLOW_DEPRECATION);
  });

  test("updater preserves full HTTPS GitHub Releases path and refuses non-HTTPS remote origins", () => {
    const home = tempHome();
    const gh = "https://github.com/example/erga/releases/download/bridge-latest/";
    expect(normalizeUpdateSource(gh)).toBe("https://github.com/example/erga/releases/download/bridge-latest");
    writePinnedOrigin(gh, home);
    expect(readPinnedOrigin(home)).toBe("https://github.com/example/erga/releases/download/bridge-latest");
    expect(pinnedUrl(readPinnedOrigin(home)!, "/bridge/latest.json")).toBe(
      "https://github.com/example/erga/releases/download/bridge-latest/latest.json"
    );
    expect(pinnedUrl(readPinnedOrigin(home)!, "/bridge/bridge.js")).toBe(
      "https://github.com/example/erga/releases/download/bridge-latest/bridge.js"
    );
    expect(pinnedUrl("https://erga.example.com", "/bridge/latest.json")).toBe("https://erga.example.com/bridge/latest.json");
    expect(pinnedUrl("http://localhost:4400", "/bridge/latest.json")).toBe("http://localhost:4400/bridge/latest.json");
    expect(() => pinnedUrl("http://evil.example.com", "/bridge/latest.json")).toThrow(/Refusing non-HTTPS/);
  });

  test("packBridgeRelease writes bridge.js, matching SHA-256 latest.json, and GitHub Releases install.sh", () => {
    const root = mkdtempSync(join(tmpdir(), "erga-pack-bridge-"));
    tmps.push(root);
    const buildDir = join(root, "build");
    const outDir = join(root, "out");
    mkdirSync(join(buildDir, "bridge"), { recursive: true });
    const fakeBundle = "console.log('erga-bridge-bundle');\n";
    const expectedSha = sha256Hex(new TextEncoder().encode(fakeBundle));
    const expectedSize = Buffer.byteLength(fakeBundle);
    writeFileSync(join(buildDir, "bridge/bridge.js"), fakeBundle);
    writeFileSync(
      join(buildDir, "manifest.json"),
      JSON.stringify({ bridge: { file: "/bridge/bridge.js", version: "0.9.0", sha256: expectedSha, size: expectedSize } })
    );

    const result = packBridgeRelease("example/erga", outDir, buildDir);
    expect(result).toEqual({ version: "0.9.0", sha256: expectedSha, size: expectedSize });
    expect(JSON.parse(readFileSync(join(outDir, "latest.json"), "utf8"))).toEqual({
      version: "0.9.0",
      sha256: expectedSha,
      size: expectedSize,
    });
    expect(readFileSync(join(outDir, "bridge.js"), "utf8")).toBe(fakeBundle);
    expect(readFileSync(join(outDir, "install.sh"), "utf8")).toContain(
      'SOURCE="https://github.com/example/erga/releases/download/bridge-latest"'
    );
  });

  test("bridgePrompt uses custom GitHub Releases installUrl when provided", () => {
    const custom = "https://github.com/example/erga/releases/download/bridge-latest/install.sh";
    expect(bridgePrompt("https://erga.example.com", "/ada/notes", custom)).toContain(`curl -fsSL ${custom} | sh`);
    expect(bridgePrompt("https://erga.example.com", "/ada/notes")).toContain("curl -fsSL https://erga.example.com/bridge/install.sh | sh");
  });
});
