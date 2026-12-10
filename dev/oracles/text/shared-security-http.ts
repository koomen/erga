// Oracles for shared security, HTTP, sign-in providers, and row-driven state machines:
//   - shared/oauth-redirects.ts
//   - shared/http.ts
//   - shared/sign-in.ts
//   - shared/machine.ts
//
// Survivors: all 35 faults that gaps.ts plants in shared/sign-in.ts are caught.

import { Arbitrary, Schema } from "effect";
import { callerAddress, isLocal, overHttps } from "../../../shared/http.ts";
import { fits, machine, type Rows } from "../../../shared/machine.ts";
import { parsePrivateHost, parseRedirectList, validRedirectUri } from "../../../shared/oauth-redirects.ts";
import {
  OAUTH_PROVIDERS,
  OIDC,
  PROVIDER_CSS,
  providerButtons,
  providerLabel,
  providerName,
  SIGN_IN_PROVIDERS,
  SSO,
  signedInWith,
} from "../../../shared/sign-in.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 1: OAuth Redirect & Private Host Parsers (`shared/oauth-redirects.ts`)
// ============================================================================

const RedirectCaseSchema = Schema.Struct({
  scheme: Schema.Literals(["https", "http", "ftp", "javascript"]),
  host: Schema.Literals(["app.example.com", "localhost", "127.0.0.1", "[::1]", "sub.localhost", "evil.example.com"]),
  port: Schema.Literals(["", ":8080", ":3000"]),
  path: Schema.Literals(["/cb", "/auth/callback?x=1", "/a b", "/cb#frag"]),
  pad: Schema.Boolean,
});
type RedirectCase = typeof RedirectCaseSchema.Type;

function buildRawRedirect(c: RedirectCase): string {
  const core = c.scheme === "javascript" ? "javascript:alert(1)" : `${c.scheme}://${c.host}${c.port}${c.path}`;
  return c.pad ? `  ${core}  ` : core;
}

function modelValidRedirect(raw: string): string | null {
  const u = raw.trim();
  if (!u || u.length > 500 || u.includes("#") || /\s/.test(u) || !URL.canParse(u)) return null;
  const parsed = new URL(u);
  if (parsed.protocol === "https:") return u;
  if (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]")) {
    return u;
  }
  return null;
}

function captureErr(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

defineOracle({
  id: "shared.oauth-redirects",
  owns: ["shared/oauth-redirects.ts"],
  law: {
    id: "SHARED.OAUTH_REDIRECTS_AND_PRIVATE_HOST",
    statement:
      "validRedirectUri trims input, enforces <=500 chars with no fragment/whitespace, and accepts only https:// or exact http:// loopback (localhost, 127.0.0.1, [::1]); parseRedirectList parses JSON arrays or delimited lists with deduplication and descriptive errors; parsePrivateHost validates and lowercases FQDN hostnames.",
    authority: "shared/oauth-redirects.ts",
  },
  arbitrary: Arbitrary.schema(RedirectCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "loopback-and-boundaries",
        enters: ["valid-loopback"],
        history: { scheme: "http", host: "localhost", port: ":8080", path: "/cb", pad: true },
      },
      {
        name: "https-valid",
        enters: ["valid-https"],
        history: { scheme: "https", host: "app.example.com", port: "", path: "/auth/callback?x=1", pad: false },
      },
      {
        name: "rejected-fragment",
        enters: ["rejected-uri"],
        history: { scheme: "https", host: "app.example.com", port: "", path: "/cb#frag", pad: false },
      },
    ],
  },
  states: ["valid-loopback", "valid-https", "rejected-uri"],
  reached(c: RedirectCase) {
    const r = new Set<string>();
    const valid = modelValidRedirect(buildRawRedirect(c));
    if (valid && c.scheme === "http") r.add("valid-loopback");
    if (valid && c.scheme === "https") r.add("valid-https");
    if (!valid) r.add("rejected-uri");
    return r;
  },
  model(c: RedirectCase) {
    return {
      uri: modelValidRedirect(buildRawRedirect(c)),
      uriBoundaries: {
        empty: null,
        spacesOnly: null,
        exact500: true,
        over500: null,
        hashFrag: null,
        innerTab: null,
        innerSpace: null,
        badUrl: null,
        httpsOk: "https://app.example.com/cb?a=1",
        httpLocalhost: "http://localhost:8787/cb",
        httpIp4: "http://127.0.0.1/cb",
        httpIp6: "http://[::1]:3000/cb",
        httpSubLocalhost: null,
        httpRemote: null,
        ftpLocalhost: null,
        dataUri: null,
      },
      listResults: {
        undef: [] as string[],
        blank: [] as string[],
        emptyJson: [] as string[],
        jsonDedup: ["https://a.example.com/cb", "http://localhost:9/cb", "http://127.0.0.1/x"],
        delimitedDedup: ["https://a.example.com/1", "http://[::1]:4/2", "http://localhost/3"],
        badJsonErr: "MY_VAR must be a JSON array of redirect URIs or a comma/space-separated list.",
        nonStringJsonErr: "MY_VAR must be a JSON array of strings.",
        invalidUriJsonErr:
          'MY_VAR has an invalid redirect URI ("http://evil.example.com/cb"): use https:// or http://localhost, with no # fragment.',
        invalidUriListErr:
          'MY_VAR has an invalid redirect URI ("https://b.example.com/#x"): use https:// or http://localhost, with no # fragment.',
      },
      hostResults: {
        undef: null,
        blank: null,
        validLower: "agent-1.sub.example.com",
        min4: "a.co",
        exact253: true,
        over253Rejected: true,
        label63Ok: true,
        label64Rejected: true,
        singleLabelRejected: true,
        ipRejected: true,
        leadHyphenRejected: true,
        trailHyphenRejected: true,
        shortTldRejected: true,
        schemeRejected: true,
        portRejected: true,
        exactMsg: 'PRIVATE_AGENT_HOST isn\'t a hostname (got "BAD HOST").',
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: RedirectCase, observe) {
        const uri = validRedirectUri(buildRawRedirect(c));

        const base = "https://a.example.com/";
        const len500 = base + "x".repeat(500 - base.length);
        const len501 = base + "x".repeat(501 - base.length);
        const uriBoundaries = {
          empty: validRedirectUri(""),
          spacesOnly: validRedirectUri("   \t\n "),
          exact500: validRedirectUri(len500) === len500,
          over500: validRedirectUri(len501),
          hashFrag: validRedirectUri("https://a.example.com/cb#tok"),
          innerTab: validRedirectUri("https://a.example.com/a\tb"),
          innerSpace: validRedirectUri("https://a.example.com/a b"),
          badUrl: validRedirectUri("://not-a-url"),
          httpsOk: validRedirectUri("  https://app.example.com/cb?a=1  "),
          httpLocalhost: validRedirectUri("http://localhost:8787/cb"),
          httpIp4: validRedirectUri("http://127.0.0.1/cb"),
          httpIp6: validRedirectUri("http://[::1]:3000/cb"),
          httpSubLocalhost: validRedirectUri("http://sub.localhost/cb"),
          httpRemote: validRedirectUri("http://app.example.com/cb"),
          ftpLocalhost: validRedirectUri("ftp://localhost/cb"),
          dataUri: validRedirectUri("data:text/plain,hi"),
        };

        const listResults = {
          undef: parseRedirectList(undefined, "REDIRS"),
          blank: parseRedirectList("   ", "REDIRS"),
          emptyJson: parseRedirectList("[]", "REDIRS"),
          jsonDedup: parseRedirectList(
            '  [" https://a.example.com/cb ", "http://localhost:9/cb", "https://a.example.com/cb", "http://127.0.0.1/x"]  ',
            "REDIRS"
          ),
          delimitedDedup: parseRedirectList(
            " , https://a.example.com/1, http://[::1]:4/2\n\thttps://a.example.com/1 , http://localhost/3 , ",
            "REDIRS"
          ),
          badJsonErr: captureErr(() => parseRedirectList("[bad-json", "MY_VAR")),
          nonStringJsonErr: captureErr(() => parseRedirectList('["https://a.example.com", 42]', "MY_VAR")),
          invalidUriJsonErr: captureErr(() => parseRedirectList('["http://evil.example.com/cb"]', "MY_VAR")),
          invalidUriListErr: captureErr(() => parseRedirectList("https://a.example.com/ok https://b.example.com/#x", "MY_VAR")),
        };

        const label63 = "a".repeat(63);
        const label64 = "a".repeat(64);
        const host253 = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(57)}.com`;
        const host254 = `${host253}x`;
        const hostResults = {
          undef: parsePrivateHost(undefined),
          blank: parsePrivateHost("  \n "),
          validLower: parsePrivateHost("  Agent-1.Sub.Example.COM  "),
          min4: parsePrivateHost("a.co"),
          exact253: parsePrivateHost(host253) === host253,
          over253Rejected: captureErr(() => parsePrivateHost(host254)) !== null,
          label63Ok: parsePrivateHost(`${label63}.com`) === `${label63}.com`,
          label64Rejected: captureErr(() => parsePrivateHost(`${label64}.com`)) !== null,
          singleLabelRejected: captureErr(() => parsePrivateHost("localhost")) !== null,
          ipRejected: captureErr(() => parsePrivateHost("127.0.0.1")) !== null,
          leadHyphenRejected: captureErr(() => parsePrivateHost("-bad.example.com")) !== null,
          trailHyphenRejected: captureErr(() => parsePrivateHost("bad-.example.com")) !== null,
          shortTldRejected: captureErr(() => parsePrivateHost("host.a")) !== null,
          schemeRejected: captureErr(() => parsePrivateHost("https://a.example.com")) !== null,
          portRejected: captureErr(() => parsePrivateHost("a.example.com:443")) !== null,
          exactMsg: captureErr(() => parsePrivateHost("BAD HOST")),
        };

        observe("result", { uri, uriBoundaries, listResults, hostResults });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.OAUTH_REDIRECTS_AND_PRIVATE_HOST", "result", obsOf(trace, "result"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-over-500-redirect-accepted",
      law: "SHARED.OAUTH_REDIRECTS_AND_PRIVATE_HOST",
      history: "loopback-and-boundaries",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  uriBoundaries: {
                    ...((o.value as Record<string, unknown>).uriBoundaries as Record<string, unknown>),
                    over500: "https://accepted",
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Shared HTTP Helpers (`shared/http.ts`)
// ============================================================================

const HttpCaseSchema = Schema.Struct({
  scheme: Schema.Literals(["http", "https", "ftp"]),
  host: Schema.Literals(["localhost", "doc.localhost", "127.0.0.1", "[::1]", "notlocalhost", "localhost.example.com", "example.com"]),
  cloudflare: Schema.Boolean,
  cfIp: Schema.Literals(["", "203.0.113.5"]),
  xff: Schema.Literals(["", "198.51.100.1", "198.51.100.1, 198.51.100.2 ", "198.51.100.1,   "]),
});
type HttpCase = typeof HttpCaseSchema.Type;

function modelIsLocal(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]";
}

defineOracle({
  id: "shared.http-edge",
  owns: ["shared/http.ts"],
  law: {
    id: "SHARED.HTTP_LOCAL_HTTPS_AND_CALLER",
    statement:
      "isLocal recognizes localhost, *.localhost, 127.0.0.1, and [::1] only; overHttps upgrades non-local http:// URLs to https:// and returns null otherwise; callerAddress reads cf-connecting-ip only where Cloudflare is the server's front (a caller writes it elsewhere), and there nothing else; elsewhere the trimmed last entry of x-forwarded-for.",
    authority: "shared/http.ts",
  },
  arbitrary: Arbitrary.schema(HttpCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      {
        name: "remote-http-and-xff-tail",
        enters: ["remote-upgrade", "xff-last"],
        history: { scheme: "http", host: "example.com", cloudflare: false, cfIp: "", xff: "198.51.100.1, 198.51.100.2 " },
      },
      {
        name: "local-cf-ip",
        enters: ["local", "cf-ip"],
        history: { scheme: "http", host: "doc.localhost", cloudflare: true, cfIp: "203.0.113.5", xff: "198.51.100.1" },
      },
      {
        name: "https-no-ip",
        enters: ["no-ip"],
        history: { scheme: "https", host: "example.com", cloudflare: false, cfIp: "", xff: "" },
      },
      {
        name: "a-callers-own-cf-ip-behind-another-front",
        enters: ["cf-ip-not-read", "xff-last"],
        history: { scheme: "https", host: "example.com", cloudflare: false, cfIp: "203.0.113.5", xff: "198.51.100.1" },
      },
      {
        name: "cloudflare-reads-no-xff",
        enters: ["xff-not-read", "no-ip"],
        history: { scheme: "https", host: "example.com", cloudflare: true, cfIp: "", xff: "198.51.100.1" },
      },
    ],
  },
  states: ["local", "remote-upgrade", "cf-ip", "xff-last", "no-ip", "cf-ip-not-read", "xff-not-read"],
  reached(c: HttpCase) {
    const r = new Set<string>();
    if (modelIsLocal(c.host)) r.add("local");
    if (c.scheme === "http" && !modelIsLocal(c.host)) r.add("remote-upgrade");
    const last = c.xff.split(",").at(-1)?.trim();
    if (c.cloudflare ? c.cfIp : last) r.add(c.cloudflare ? "cf-ip" : "xff-last");
    else r.add("no-ip");
    if (!c.cloudflare && c.cfIp) r.add("cf-ip-not-read");
    if (c.cloudflare && last) r.add("xff-not-read");
    return r;
  },
  model(c: HttpCase) {
    const local = modelIsLocal(c.host);
    return {
      local,
      https: c.scheme === "http" && !local ? `https://${c.host}/p?a=1#h` : null,
      caller: (c.cloudflare ? c.cfIp : c.xff.split(",").at(-1)?.trim()) || null,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: HttpCase, observe) {
        const addr = `${c.scheme}://${c.host}/p?a=1#h`;
        const headers = new Headers();
        if (c.cfIp) headers.set("cf-connecting-ip", c.cfIp);
        if (c.xff) headers.set("x-forwarded-for", c.xff);
        observe("http", {
          local: isLocal(new URL(addr)),
          https: overHttps(addr),
          caller: callerAddress(headers, c.cloudflare),
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.HTTP_LOCAL_HTTPS_AND_CALLER", "http", obsOf(trace, "http"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-first-xff-hop-instead-of-last",
      law: "SHARED.HTTP_LOCAL_HTTPS_AND_CALLER",
      history: "remote-http-and-xff-tail",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "http" ? { ...o, value: { ...(o.value as Record<string, unknown>), caller: "198.51.100.1" } } : o
        );
      },
    },
    {
      name: "rejects-a-callers-own-cf-ip-behind-another-front",
      law: "SHARED.HTTP_LOCAL_HTTPS_AND_CALLER",
      history: "a-callers-own-cf-ip-behind-another-front",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "http" ? { ...o, value: { ...(o.value as Record<string, unknown>), caller: "203.0.113.5" } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Sign-In Providers & Buttons (`shared/sign-in.ts`)
// ============================================================================

const SignInCaseSchema = Schema.Struct({
  next: Schema.Literals(["/docs", "/a/b?x=1&y=2", "/<script>"]),
});
type SignInCase = typeof SignInCaseSchema.Type;

defineOracle({
  id: "shared.sign-in-providers",
  owns: ["shared/sign-in.ts"],
  law: {
    id: "SHARED.SIGN_IN_PROVIDERS_AND_BUTTONS",
    statement:
      "SIGN_IN_PROVIDERS defines github, google, oidc, and sso metadata; providerLabel/providerName fall back to id; signedInWith escapes HTML and omits provider name for only-providers with a handle; providerButtons escapes attributes, URL-encodes next, honors base prefix, and embeds SVG logos only for github and google.",
    authority: "shared/sign-in.ts",
  },
  arbitrary: Arbitrary.schema(SignInCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 4,
    fixed: [{ name: "providers-and-buttons", enters: ["table", "buttons"], history: { next: "/a/b?x=1&y=2" } }],
  },
  states: ["table", "buttons"],
  reached: () => new Set(["table", "buttons"]),
  model() {
    return {
      tableCheck: {
        ssoConst: "sso",
        oidcConst: "oidc",
        oauthProviders: ["github", "google"],
        ghName: "GitHub",
        ghLabel: "GitHub",
        ghHandle: "login",
        ghGroup: "github_org",
        ghProfileMatch1: "octo-cat",
        ghProfileMatch2: "ada",
        ghProfileRejectPath: false,
        ghProfileRejectHost: false,
        googleName: "Google",
        googleLabel: "Google",
        googleHandle: "email",
        googleGroup: "workspace",
        oidcName: "OpenID Connect",
        oidcLabel: "OpenID Connect",
        oidcHandle: "email",
        ssoName: "Single sign-on",
        ssoLabel: "your organization's sign-in",
        ssoHandle: "email",
        ssoOnly: true,
        unknownName: "acme",
        unknownLabel: "acme",
        signedInGh: "GitHub as <b>ada</b>",
        signedInGhEmpty: "GitHub",
        signedInXss: "&lt;p&gt; as <b>&lt;a&amp;&quot;b&gt;</b>",
        signedInSsoHandle: "<b>ada@example.com</b>",
        signedInSsoEmpty: "your organization&#39;s sign-in",
        cssHasSelectors: true,
      },
      buttonCheck: {
        emptyBtns: "",
        hasGhHref: true,
        hasGhClass: true,
        hasGhSvg: true,
        hasGhSpan: true,
        hasGoogleHref: true,
        hasGoogleSvg: true,
        hasOidcHref: true,
        hasOidcEscaped: true,
        oidcNoExtraSvg: true,
        prefixedExact: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan: SignInCase, observe) {
        const ghProfile = SIGN_IN_PROVIDERS.github.profile!;
        const tableCheck = {
          ssoConst: SSO,
          oidcConst: OIDC,
          oauthProviders: [...OAUTH_PROVIDERS],
          ghName: providerName("github"),
          ghLabel: providerLabel("github"),
          ghHandle: SIGN_IN_PROVIDERS.github.handle,
          ghGroup: SIGN_IN_PROVIDERS.github.groups?.kind,
          ghProfileMatch1: ghProfile.exec("https://www.github.com/octo-cat/")?.[1] ?? null,
          ghProfileMatch2: ghProfile.exec("github.com/ada")?.[1] ?? null,
          ghProfileRejectPath: ghProfile.test("https://github.com/ada/repo"),
          ghProfileRejectHost: ghProfile.test("https://evil.example.com/ada"),
          googleName: providerName("google"),
          googleLabel: providerLabel("google"),
          googleHandle: SIGN_IN_PROVIDERS.google.handle,
          googleGroup: SIGN_IN_PROVIDERS.google.groups?.kind,
          oidcName: providerName(OIDC),
          oidcLabel: providerLabel(OIDC),
          oidcHandle: SIGN_IN_PROVIDERS[OIDC].handle,
          ssoName: providerName(SSO),
          ssoLabel: providerLabel(SSO),
          ssoHandle: SIGN_IN_PROVIDERS[SSO].handle,
          ssoOnly: SIGN_IN_PROVIDERS[SSO].only === true,
          unknownName: providerName("acme"),
          unknownLabel: providerLabel("acme"),
          signedInGh: signedInWith("github", "ada"),
          signedInGhEmpty: signedInWith("github", ""),
          signedInXss: signedInWith("<p>", '<a&"b>'),
          signedInSsoHandle: signedInWith(SSO, "ada@example.com"),
          signedInSsoEmpty: signedInWith(SSO, ""),
          cssHasSelectors:
            PROVIDER_CSS.includes(".providers") &&
            PROVIDER_CSS.includes(".provider.google") &&
            PROVIDER_CSS.includes(".provider.github") &&
            PROVIDER_CSS.includes("prefers-color-scheme: dark"),
        };

        const encNext = encodeURIComponent(plan.next);
        const defaultBtns = providerButtons(
          [
            { id: "github", label: "GitHub" },
            { id: "google", label: "Google" },
            { id: "oidc", label: "Corp & <SSO>" },
          ],
          plan.next
        );
        const prefixedBtn = providerButtons([{ id: 'x"y', label: "Custom" }], plan.next, "/_erga");
        const emptyBtns = providerButtons([], plan.next);

        const buttonCheck = {
          emptyBtns,
          hasGhHref: defaultBtns.includes(`href="/auth/github?next=${encNext}"`),
          hasGhClass: defaultBtns.includes('class="provider github"'),
          hasGhSvg: defaultBtns.includes('viewBox="0 0 16 16"'),
          hasGhSpan: defaultBtns.includes("<span>Continue with GitHub</span>"),
          hasGoogleHref: defaultBtns.includes(`href="/auth/google?next=${encNext}"`),
          hasGoogleSvg: defaultBtns.includes('viewBox="0 0 48 48"'),
          hasOidcHref: defaultBtns.includes(`href="/auth/oidc?next=${encNext}"`),
          hasOidcEscaped: defaultBtns.includes("<span>Continue with Corp &amp; &lt;SSO&gt;</span>"),
          oidcNoExtraSvg: defaultBtns.split("<svg").length - 1 === 2,
          prefixedExact:
            prefixedBtn ===
            `<a class="provider x&quot;y" href="/_erga/auth/x&quot;y?next=${encNext}"><span>Continue with Custom</span></a>`,
        };

        observe("providers", { tableCheck, buttonCheck });
      },
    },
  ],
  check(_p, trace, expected) {
    return differs("SHARED.SIGN_IN_PROVIDERS_AND_BUTTONS", "providers", obsOf(trace, "providers"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-leaked-sso-provider-name",
      law: "SHARED.SIGN_IN_PROVIDERS_AND_BUTTONS",
      history: "providers-and-buttons",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "providers"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  tableCheck: {
                    ...((o.value as Record<string, unknown>).tableCheck as Record<string, unknown>),
                    signedInSsoHandle: "Single sign-on as <b>ada@example.com</b>",
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Row-Driven State Machine Engine (`shared/machine.ts`)
// ============================================================================

type ToyState = { readonly at: "idle" } | { readonly at: "running"; readonly n: number } | { readonly at: "done" };
type ToyEvent =
  | { readonly on: "start"; readonly force: boolean }
  | { readonly on: "bump"; readonly delta: number }
  | { readonly on: "stop" }
  | { readonly on: "reset" };
type ToyEffect = "log" | "notify" | { readonly do: "emit"; readonly v: number };

const TOY_ROWS = [
  { id: "idle.start.force", at: "idle", on: { on: "start", force: true }, to: "done", do: ["log", "notify"] },
  { id: "idle.start", at: "idle", on: "start", to: "running", do: ["emit"] },
  { id: "running.bump.high", at: "running", on: "bump", when: "sum >= 5", to: "done", do: ["notify"] },
  { id: "running.bump", at: "running", on: "bump", to: "running", do: ["emit"] },
  { id: "any.stop.stay", at: ["idle", "done"], on: "stop" },
  { id: "running.stop", at: "running", on: "stop", to: "idle", do: ["log"] },
  { id: "done.reset", at: "done", on: "reset", to: "idle" },
] as const satisfies Rows<ToyState, ToyEvent, ToyEffect>;

const runToyMachine = machine<ToyState, ToyEvent, ToyEffect>()(TOY_ROWS, {
  "idle.start": {
    go: () => [{ at: "running", n: 1 }, [{ do: "emit", v: 1 }]],
  },
  "running.bump.high": {
    when: (s, e) => s.n + e.delta >= 5,
  },
  "running.bump": {
    go: (s, e) => [{ at: "running", n: s.n + e.delta }, [{ do: "emit", v: s.n + e.delta }]],
  },
});

function modelToyStep(s: ToyState, e: ToyEvent): readonly [ToyState, readonly ToyEffect[]] {
  if (s.at === "idle" && e.on === "start") {
    if (e.force) return [{ at: "done" }, ["log", "notify"]];
    return [{ at: "running", n: 1 }, [{ do: "emit", v: 1 }]];
  }
  if (s.at === "running" && e.on === "bump") {
    if (s.n + e.delta >= 5) return [{ at: "done" }, ["notify"]];
    return [{ at: "running", n: s.n + e.delta }, [{ do: "emit", v: s.n + e.delta }]];
  }
  if ((s.at === "idle" || s.at === "done") && e.on === "stop") return [s, []];
  if (s.at === "running" && e.on === "stop") return [{ at: "idle" }, ["log"]];
  if (s.at === "done" && e.on === "reset") return [{ at: "idle" }, []];
  return [s, []];
}

const ToyEventSchema = Schema.Union([
  Schema.Struct({ on: Schema.Literal("start"), force: Schema.Boolean }),
  Schema.Struct({ on: Schema.Literal("bump"), delta: Schema.Literals([1, 2, 4]) }),
  Schema.Struct({ on: Schema.Literal("stop") }),
  Schema.Struct({ on: Schema.Literal("reset") }),
]);

const ToyHistorySchema = Schema.Struct({
  events: Schema.Array(ToyEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type ToyHistory = typeof ToyHistorySchema.Type;

defineOracle({
  id: "shared.machine-engine",
  owns: ["shared/machine.ts"],
  law: {
    id: "SHARED.MACHINE_FITS_AND_ROW_STEP",
    statement:
      "fits matches undefined universally, arrays disjunctively, objects conjunctively (handling nullish safely), and primitives strictly against value or value[name]; machine picks the first matching row whose when guard passes, executes go or plain transition/effects, and preserves state reference identity when staying or unmatched.",
    authority: "shared/machine.ts",
  },
  arbitrary: Arbitrary.schema(ToyHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "all-rows-and-unmatched",
        enters: ["plain-to", "go-handler", "when-pass", "stay-same-ref", "unmatched-same-ref"],
        history: {
          events: [
            { on: "reset" },
            { on: "stop" },
            { on: "start", force: false },
            { on: "bump", delta: 2 },
            { on: "bump", delta: 4 },
            { on: "stop" },
            { on: "reset" },
            { on: "start", force: true },
            { on: "reset" },
            { on: "start", force: false },
            { on: "stop" },
          ],
        },
      },
    ],
  },
  states: ["plain-to", "go-handler", "when-pass", "stay-same-ref", "unmatched-same-ref"],
  reached(plan: ToyHistory) {
    const r = new Set<string>();
    let s: ToyState = { at: "idle" };
    for (const e of plan.events) {
      const [next, fx] = modelToyStep(s, e);
      if (s.at === "idle" && e.on === "start" && e.force) r.add("plain-to");
      if (s.at === "idle" && e.on === "start" && !e.force) r.add("go-handler");
      if (s.at === "running" && e.on === "bump" && s.n + e.delta >= 5) r.add("when-pass");
      if ((s.at === "idle" || s.at === "done") && e.on === "stop") r.add("stay-same-ref");
      if (next === s && fx.length === 0 && !((s.at === "idle" || s.at === "done") && e.on === "stop")) r.add("unmatched-same-ref");
      s = next;
    }
    return r;
  },
  model(plan: ToyHistory) {
    let s: ToyState = { at: "idle" };
    const steps: Array<{ state: ToyState; effects: readonly ToyEffect[]; sameRefOk: boolean }> = [];
    for (const e of plan.events) {
      const [next, fx] = modelToyStep(s, e);
      steps.push({ state: next, effects: fx, sameRefOk: true });
      s = next;
    }
    return {
      fitsChecks: {
        undefAny: true,
        arrayMatch: true,
        arrayMiss: false,
        objMatch: true,
        objMiss: false,
        objOnNull: false,
        objUndefOnNull: true,
        nestedObj: true,
        primWithName: true,
        primWithNameNull: false,
        primWithNameBare: true,
        primNoName: true,
      },
      steps,
      sameAtStayRef: true,
      sameAtStayFx: ["log"] as readonly ToyEffect[],
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan: ToyHistory, observe) {
        const fitsChecks = {
          undefAny: fits(undefined, null, "at") && fits(undefined, { at: "x" }, "at"),
          arrayMatch: fits(["a", "b"], { at: "b" }, "at"),
          arrayMiss: fits(["a", "b"], { at: "c" }, "at"),
          objMatch: fits({ at: "running", n: [1, 2] }, { at: "running", n: 2 }),
          objMiss: fits({ at: "running", n: 3 }, { at: "running", n: 2 }),
          objOnNull: fits({ a: 1 }, null),
          objUndefOnNull: fits({ a: undefined }, null),
          nestedObj: fits({ a: { b: 2 } }, { a: { b: 2 } }) && !fits({ a: { b: 3 } }, { a: { b: 2 } }),
          primWithName: fits("idle", { at: "idle" }, "at") && !fits("idle", { at: "done" }, "at"),
          primWithNameNull: fits("idle", null, "at"),
          primWithNameBare: fits("idle", "idle", "at"),
          primNoName: fits(1, 1) && !fits(1, "1"),
        };

        let realState: ToyState = { at: "idle" };
        let modelState: ToyState = { at: "idle" };
        const steps: Array<{ state: ToyState; effects: readonly ToyEffect[]; sameRefOk: boolean }> = [];
        for (const e of plan.events) {
          const prevReal = realState;
          const [nr, fr] = runToyMachine(realState, e);
          const [nm] = modelToyStep(modelState, e);
          const expectSameRef = nm === modelState;
          steps.push({ state: nr, effects: fr, sameRefOk: expectSameRef ? nr === prevReal : true });
          realState = nr;
          modelState = nm;
        }

        const stayRows = [{ id: "stay", at: "idle", on: "stop", to: "idle", do: ["log"] }] as const satisfies Rows<
          ToyState,
          ToyEvent,
          ToyEffect
        >;
        const stayStep = machine<ToyState, ToyEvent, ToyEffect>()(stayRows, {});
        const idleObj: ToyState = { at: "idle" };
        const [stayNext, stayFx] = stayStep(idleObj, { on: "stop" });

        observe("machine", {
          fitsChecks,
          steps,
          sameAtStayRef: stayNext === idleObj,
          sameAtStayFx: stayFx,
        });
      },
    },
  ],
  check(_p, trace, expected) {
    return differs("SHARED.MACHINE_FITS_AND_ROW_STEP", "machine", obsOf(trace, "machine"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-broken-stay-identity",
      law: "SHARED.MACHINE_FITS_AND_ROW_STEP",
      history: "all-rows-and-unmatched",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "machine" ? { ...o, value: { ...(o.value as Record<string, unknown>), sameAtStayRef: false } } : o
        );
      },
    },
  ],
  determinism: true,
});
