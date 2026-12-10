// The Gate oracle's laws for the shared code of signing in: the list of redirect addresses an OAuth client may use
// (shared/oauth-redirects.ts) and the sign-in providers and their buttons (shared/sign-in.ts). (They were among the
// laws of the shared pure logic, with the Edits oracle.)
//
// Survivors: all 35 faults that gaps.ts plants in shared/sign-in.ts are caught.

import { Arbitrary, Schema } from "effect";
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
