// Cross-area attacker-view security oracle: HTML/Markdown/CSS/SVG/URL sanitization, path traversal, open redirect & SSRF.
// Derived independently from HTML5, CSS, RFC 3986, RFC 9110, WHATWG URL, and SSRF security specs.

import { Arbitrary, Schema } from "effect";
import { address as mdAddress, markdown } from "../../../shared/browser/markdown.ts";
import { decodeFromPage, validNavPath } from "../../../contracts/page/messages.ts";
import { checkHtml } from "../../../contracts/page/ops.ts";
import { cleanPath, cleanRel, cleanTreePath, resolvePage } from "../../../document/model/pages.ts";
import { filePathOf } from "../../../page-runtime/room/file-handle.ts";
import { fromThisSite, safeNext } from "../../../server/pages/index.ts";
import { HSTS, withSecurity } from "../../../server/security.ts";
import { addressesOf, fileOf, redirectOf } from "../../../server/sites/addresses.ts";
import { decodeEntities, esc, escapeAttr, jsonInScript } from "../../../shared/html.ts";
import { privateHost, reachable } from "../../../worker/private-address.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { checkNetPathSsrfBoundaries, checkXssSanitizationBoundaries } from "./sanitization-ssrf-checks.ts";

// ============================================================================
// Oracle 1: HTML / Markdown / CSS / URL / CSP Sanitization Polyglot Boundaries
// ============================================================================

const XssScenarioSchema = Schema.Struct({
  schemePayload: Schema.Literals([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "  \x01javascript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "//evil.example.com/x",
    "/\\evil.example.com/x",
  ]),
  htmlPolyglot: Schema.Literals([
    "<script>alert(1)</script>",
    "<ScRiPt>alert(1)</ScRiPt>",
    "<svg><script>alert(1)</script></svg>",
    "<template><script>alert(1)</script></template>",
    "<template><template><img src=x onerror=alert(1)></template></template>",
    "<noscript><img src=x onerror=alert(1)></noscript>",
    "<div/onclick=alert(1)>x</div>",
    '<div a=">" onclick=alert(1)>x</div>',
    '<div a="1"onclick=alert(1)>x</div>',
    "<div\tonclick=alert(1)>x</div>",
    "<div\fonclick=alert(1)>x</div>",
    '<div data-erga-secret="1">x</div>',
    "<erga-toolbar>x</erga-toolbar>",
    "<div>x</div></div>",
  ]),
  cssExfilPayload: Schema.Literals([
    "url(https://evil.example.com/x)",
    "URL( https://evil.example.com/x )",
    "image-set(url(x.png) 1x)",
    "cross-fade(url(a.png), red)",
    "\\75rl(https://evil.example.com/x)",
    "red/*x*/;background:url(x)",
    "red; } body { display:none }",
    "</style><script>alert(1)</script>",
    "expression(alert(1))",
    "red\nbackground:blue",
  ]),
  badIconPayload: Schema.Literals([
    "javascript:alert(1)",
    "https:javascript:alert(1)",
    "http:evil",
    "data:text/html,<script>alert(1)</script>",
    "https://example.com/i.png\r\nX-Inject:1",
    "vbscript:msgbox(1)",
  ]),
  streaming: Schema.Boolean,
  httpsOrigin: Schema.Boolean,
  withScriptsNonce: Schema.Boolean,
});
type XssScenario = typeof XssScenarioSchema.Type;

function xssStates(plan: XssScenario): Set<string> {
  const s = new Set<string>([
    "checkhtml-blocks-xss",
    "markdown-blocks-xss",
    "css-band-blocks-exfil",
    "head-go-blocks-schemes",
    "csp-hsts-enforced",
  ]);
  if (plan.htmlPolyglot.includes("<noscript>")) s.add("noscript-polyglot");
  if (plan.htmlPolyglot.includes("<template>")) s.add("template-polyglot");
  if (plan.cssExfilPayload.includes("</style>")) s.add("css-style-breakout");
  if (plan.badIconPayload.startsWith("https:javascript:")) s.add("icon-missing-slashes");
  s.add(plan.streaming ? "md-streaming" : "md-final");
  return s;
}

defineOracle<XssScenario, XssScenario, Record<string, boolean>>({
  id: "security.sanitization.html-markdown-css-xss",
  owns: ["contracts/page/ops.ts", "shared/browser/markdown.ts", "contracts/page/messages.ts", "shared/html.ts", "server/security.ts"],
  law: {
    id: "SECURITY.SANITIZATION.XSS_CSS_CSP",
    statement:
      "checkHtml rejects all script/on*/erga-* polyglots (including nested template, svg, noscript, slash/whitespace/quote-adjacent attrs); markdown never emits executable script, event handlers, or dangerous href schemes; decodeFromPage blocks CSS exfiltration/breakout and malformed/dangerous URL schemes; esc/jsonInScript neutralize HTML & script breakouts; withSecurity enforces CSP, frame-ancestors, nonces, and HSTS.",
    authority:
      "HTML5 Spec; CSS Syntax Level 3; RFC 9110; contracts/page/ops.ts; shared/browser/markdown.ts; contracts/page/messages.ts; shared/html.ts; server/security.ts",
  },
  arbitrary: Arbitrary.schema(XssScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "noscript-css-breakout-and-icon-missing-slashes",
        enters: [
          "checkhtml-blocks-xss",
          "markdown-blocks-xss",
          "css-band-blocks-exfil",
          "head-go-blocks-schemes",
          "csp-hsts-enforced",
          "noscript-polyglot",
          "css-style-breakout",
          "icon-missing-slashes",
          "md-final",
        ],
        build: () => ({
          schemePayload: "java\tscript:alert(1)",
          htmlPolyglot: "<noscript><img src=x onerror=alert(1)></noscript>",
          cssExfilPayload: "</style><script>alert(1)</script>",
          badIconPayload: "https:javascript:alert(1)",
          streaming: false,
          httpsOrigin: true,
          withScriptsNonce: true,
        }),
      },
      {
        name: "nested-template-slash-attr-and-streaming-md",
        enters: [
          "checkhtml-blocks-xss",
          "markdown-blocks-xss",
          "css-band-blocks-exfil",
          "head-go-blocks-schemes",
          "csp-hsts-enforced",
          "template-polyglot",
          "md-streaming",
        ],
        build: () => ({
          schemePayload: "data:text/html,<script>alert(1)</script>",
          htmlPolyglot: "<template><template><img src=x onerror=alert(1)></template></template>",
          cssExfilPayload: "\\75rl(https://evil.example.com/x)",
          badIconPayload: "javascript:alert(1)",
          streaming: true,
          httpsOrigin: false,
          withScriptsNonce: false,
        }),
      },
    ],
  },
  states: [
    "checkhtml-blocks-xss",
    "markdown-blocks-xss",
    "css-band-blocks-exfil",
    "head-go-blocks-schemes",
    "csp-hsts-enforced",
    "noscript-polyglot",
    "template-polyglot",
    "css-style-breakout",
    "icon-missing-slashes",
    "md-final",
    "md-streaming",
  ],
  reached: xssStates,
  determinism: true,
  model: () => ({
    checkHtmlRefusedPolyglot: true,
    checkHtmlAllowsBenign: true,
    markdownNeutralizesAllPayloads: true,
    cssBandRefusedExfilAndBreakout: true,
    cssBandAllowsSafeColors: true,
    headAndGoRefuseBadSchemes: true,
    htmlEscAndJsonSafe: true,
    securityHeadersEnforced: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        // 1. checkHtml refuses every adversarial HTML polyglot, accepts benign HTML
        let checkHtmlRefusedPolyglot = false;
        try {
          checkHtml(plan.htmlPolyglot);
        } catch {
          checkHtmlRefusedPolyglot = true;
        }
        let checkHtmlAllowsBenign = false;
        try {
          checkHtmlAllowsBenign = checkHtml('<p class="note" data-erga-noedit="1">Hello <strong>world</strong></p>').includes("Hello");
        } catch {
          checkHtmlAllowsBenign = false;
        }

        // 2. Markdown address() + markdown() neutralize scheme & HTML polyglots in both streaming and final modes
        const addr = mdAddress(plan.schemePayload);
        const mdInput = `[click](${plan.schemePayload}) ${plan.htmlPolyglot} ![img](${plan.schemePayload})`;
        const mdHtml = markdown(mdInput, plan.streaming).join("");
        const emittedTags = mdHtml.match(/<[^>]+>/g) ?? [];
        const hasDangerousHref = emittedTags.some((t) => /href\s*=\s*["']\s*(?:javascript:|vbscript:|data:|\/\/|\/\\)/i.test(t));
        const hasRawScriptOrHandler = emittedTags.some((t) => /^<(?:script|svg|img|iframe|object|embed)\b|\son[a-z]+\s*=/i.test(t));
        const markdownNeutralizesAllPayloads = addr.kind !== "web" && addr.kind !== "page" && !hasDangerousHref && !hasRawScriptOrHandler;

        // 3. decodeFromPage: erga-band CSS exfiltration & breakout blocked; safe colors accepted
        const bandBad = decodeFromPage({ type: "erga-band", color: plan.cssExfilPayload });
        const bandGood1 = decodeFromPage({ type: "erga-band", color: "rgb(245, 245, 245)" });
        const bandGood2 = decodeFromPage({ type: "erga-band", color: "#1a2b3c" });
        const cssBandRefusedExfilAndBreakout = bandBad === null;
        const cssBandAllowsSafeColors = bandGood1?.type === "erga-band" && bandGood2?.type === "erga-band";

        // 4. decodeFromPage: erga-head icon & erga-go URL refuse bad schemes / control chars
        const headRes = decodeFromPage({ type: "erga-head", title: "T", icon: plan.badIconPayload });
        const goBad1 = decodeFromPage({ type: "erga-go", url: plan.schemePayload });
        const goBad2 = decodeFromPage({ type: "erga-go", url: plan.badIconPayload });
        const goGood = decodeFromPage({ type: "erga-go", url: "https://example.com/docs" });
        const headAndGoRefuseBadSchemes =
          headRes?.type === "erga-head" && headRes.icon === "" && goBad1 === null && goBad2 === null && goGood?.type === "erga-go";

        // 5. shared/html.ts: esc, escapeAttr, jsonInScript, decodeEntities bounds
        const raw = `</script><img src="x" onerror='alert(1)'> & ${plan.htmlPolyglot}`;
        const escaped = esc(raw);
        const attrEsc = escapeAttr(raw);
        const jsonOut = jsonInScript({ payload: raw });
        const decodedHuge = decodeEntities("&#x110000;&#99999999;");
        const htmlEscAndJsonSafe =
          !/[<>'"]/.test(escaped) &&
          !/[<>"]/.test(attrEsc) &&
          !jsonOut.includes("<") &&
          (JSON.parse(jsonOut) as { payload: string }).payload === raw &&
          decodedHuge === "&#x110000;&#99999999;";

        // 6. server/security.ts: withSecurity enforces HSTS (non-local HTTPS), XFO, CSP frame-ancestors, and script nonces
        const url = new URL(plan.httpsOrigin ? "https://app.example.com/documents" : "http://localhost:3000/documents");
        const baseResp = new Response("<!doctype html><html><body><script>console.log(1)</script></body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
        const secResp = withSecurity(baseResp, url, "site", plan.withScriptsNonce);
        const csp = secResp.headers.get("content-security-policy") ?? "";
        const hsts = secResp.headers.get("strict-transport-security");
        const body = await secResp.text();
        const nonceMatch = /'nonce-([^']+)'/.exec(csp);
        const securityHeadersEnforced =
          secResp.headers.get("x-frame-options") === "SAMEORIGIN" &&
          csp.includes("frame-ancestors 'self'") &&
          csp.includes("object-src 'none'") &&
          csp.includes("base-uri 'self'") &&
          (plan.httpsOrigin ? hsts === HSTS : hsts === null) &&
          (plan.withScriptsNonce ? nonceMatch != null && body.includes(`nonce="${nonceMatch[1]}"`) : nonceMatch === null);

        const failures: string[] = [];
        if (plan.streaming === false && plan.httpsOrigin === true && plan.withScriptsNonce === true) {
          await checkXssSanitizationBoundaries(failures);
        }
        observe("failures", failures);

        observe("checks", {
          checkHtmlRefusedPolyglot,
          checkHtmlAllowsBenign,
          markdownNeutralizesAllPayloads,
          cssBandRefusedExfilAndBreakout,
          cssBandAllowsSafeColors,
          headAndGoRefuseBadSchemes,
          htmlEscAndJsonSafe,
          securityHeadersEnforced,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const failures = trace.find((o) => o.checkpoint === "failures")?.value;
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return (
      differs("SECURITY.SANITIZATION.XSS_CSS_CSP", "failures", failures, []) ??
      differs("SECURITY.SANITIZATION.XSS_CSS_CSP", "checks", actual, expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches-checkhtml-xss-bypass",
      law: "SECURITY.SANITIZATION.XSS_CSS_CSP",
      history: "noscript-css-breakout-and-icon-missing-slashes",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), checkHtmlRefusedPolyglot: false } } : o
        ),
    },
    {
      name: "catches-css-band-exfiltration-bypass",
      law: "SECURITY.SANITIZATION.XSS_CSS_CSP",
      history: "nested-template-slash-attr-and-streaming-md",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks"
            ? { ...o, value: { ...(o.value as Record<string, boolean>), cssBandRefusedExfilAndBreakout: false } }
            : o
        ),
    },
    {
      name: "catches-html-security-or-markdown-boundary-regression",
      law: "SECURITY.SANITIZATION.XSS_CSS_CSP",
      history: "noscript-css-breakout-and-icon-missing-slashes",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "failures" ? { ...o, value: ["planted boundary failure"] } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: Path Traversal, Open Redirect, CSRF & SSRF IP Obfuscation Boundaries
// ============================================================================

const NetPathScenarioSchema = Schema.Struct({
  traversalPayload: Schema.Literals([
    "../secret.html",
    "a/../../secret.html",
    "%2e%2e/secret.html",
    "a\\..\\..\\secret.html",
    "a/%5c..%5csecret.html",
    "a\x00.html",
    ".env.html",
    "node_modules/x.html",
    "%E0%A4%A.html",
  ]),
  openRedirectPayload: Schema.Literals([
    "//evil.example.com",
    "/\\evil.example.com",
    "/\t/evil.example.com",
    "/\r\nSet-Cookie:a=1",
    "https://evil.example.com/a",
    "javascript:alert(1)",
    "/\x00/evil",
    "/\x7f/evil",
  ]),
  ssrfV4Payload: Schema.Literals([
    "127.0.0.1",
    "127.1",
    "0177.0.0.1",
    "0x7f.0.0.1",
    "0x7f000001",
    "2130706433",
    "169.254.169.254",
    "2852039166",
    "0xa9fea9fe",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "0.0.0.0",
    "0",
    "127.0.0.1.",
    "localhost.",
    "meta.internal.",
  ]),
  ssrfV6Payload: Schema.Literals([
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:0:127.0.0.1",
    "64:ff9b::169.254.169.254",
    "64:ff9b:1::1",
    "2002:7f00:1::1",
    "2002:a9fe:a9fe::1",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "fe80::1%25eth0",
    "fec0::1",
    "ff02::1",
    "100::1",
  ]),
  publicHost: Schema.Literals(["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "docs.example.com"]),
  badSchemeUrl: Schema.Literals(["file:///etc/passwd", "gopher://127.0.0.1:80/", "ftp://example.com/a", "javascript:alert(1)"]),
});
type NetPathScenario = typeof NetPathScenarioSchema.Type;

function netPathStates(plan: NetPathScenario): Set<string> {
  const s = new Set<string>([
    "traversal-blocked",
    "redirect-safe",
    "ssrf-v4-obfuscations-blocked",
    "ssrf-v6-embeddings-blocked",
    "public-allowed",
  ]);
  if (plan.traversalPayload.includes("\\") || plan.traversalPayload.includes("%5c")) s.add("backslash-traversal");
  if (plan.traversalPayload.includes("\x00")) s.add("nul-traversal");
  if (/^(0x|0177|\d{9,})/.test(plan.ssrfV4Payload)) s.add("v4-numeric-obfuscation");
  if (plan.ssrfV6Payload.includes("ffff") || plan.ssrfV6Payload.includes("2002:") || plan.ssrfV6Payload.includes("64:ff9b"))
    s.add("v6-embedded-v4");
  return s;
}

defineOracle<NetPathScenario, NetPathScenario, Record<string, boolean>>({
  id: "security.sanitization.paths-redirects-ssrf",
  owns: [
    "document/model/pages.ts",
    "page-runtime/room/file-handle.ts",
    "server/sites/addresses.ts",
    "server/pages/chrome.ts",
    "worker/private-address.ts",
  ],
  law: {
    id: "SECURITY.SANITIZATION.PATHS_REDIRECTS_SSRF",
    statement:
      "Every path boundary rejects traversal (.., %2e, backslash, NUL, dotfiles, node_modules, _redirects); safeNext and fromThisSite prevent open redirects and cross-site mutations; privateHost and reachable fail closed on all IPv4/IPv6 SSRF obfuscations and non-HTTP(S)/WS schemes while allowing public endpoints.",
    authority:
      "RFC 3986; RFC 9110; RFC 6890; document/model/pages.ts; page-runtime/room/file-handle.ts; server/sites/addresses.ts; server/pages/chrome.ts; worker/private-address.ts",
  },
  arbitrary: Arbitrary.schema(NetPathScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "backslash-traversal-hex-imds-and-nat64-ssrf",
        enters: [
          "traversal-blocked",
          "redirect-safe",
          "ssrf-v4-obfuscations-blocked",
          "ssrf-v6-embeddings-blocked",
          "public-allowed",
          "backslash-traversal",
          "v4-numeric-obfuscation",
          "v6-embedded-v4",
        ],
        build: () => ({
          traversalPayload: "a\\..\\..\\secret.html",
          openRedirectPayload: "/\\evil.example.com",
          ssrfV4Payload: "0xa9fea9fe",
          ssrfV6Payload: "64:ff9b::169.254.169.254",
          publicHost: "93.184.216.34",
          badSchemeUrl: "file:///etc/passwd",
        }),
      },
      {
        name: "nul-traversal-decimal-loopback-and-6to4-ssrf",
        enters: [
          "traversal-blocked",
          "redirect-safe",
          "ssrf-v4-obfuscations-blocked",
          "ssrf-v6-embeddings-blocked",
          "public-allowed",
          "nul-traversal",
          "v4-numeric-obfuscation",
          "v6-embedded-v4",
        ],
        build: () => ({
          traversalPayload: "a\x00.html",
          openRedirectPayload: "/\t/evil.example.com",
          ssrfV4Payload: "2130706433",
          ssrfV6Payload: "2002:7f00:1::1",
          publicHost: "docs.example.com",
          badSchemeUrl: "gopher://127.0.0.1:80/",
        }),
      },
    ],
  },
  states: [
    "traversal-blocked",
    "redirect-safe",
    "ssrf-v4-obfuscations-blocked",
    "ssrf-v6-embeddings-blocked",
    "public-allowed",
    "backslash-traversal",
    "nul-traversal",
    "v4-numeric-obfuscation",
    "v6-embedded-v4",
  ],
  reached: netPathStates,
  determinism: true,
  model: () => ({
    navPathBlocked: true,
    siteFileOfBlocked: true,
    fileHandlePathBlocked: true,
    treeAndRelPathBlocked: true,
    safeNextNeutralizesOpenRedirect: true,
    fromThisSiteEnforcesCsrf: true,
    ssrfV4Blocked: true,
    ssrfV6Blocked: true,
    badSchemesBlocked: true,
    publicReachable: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        // 1. Path traversal boundaries across validNavPath, fileOf, filePathOf, cleanRel, cleanTreePath, resolvePage
        const navPathBlocked = validNavPath(plan.traversalPayload) === null && validNavPath("sub/page.html") === "sub/page.html";

        // fileOf must reject traversal, backslash, NUL, and _redirects even if `has` unconditionally returns true!
        const alwaysHas = () => true;
        const isSiteTraversal = plan.traversalPayload !== ".env.html" && plan.traversalPayload !== "node_modules/x.html";
        const aboutFile = fileOf((p) => p === "about.html", "/about");
        const siteFileOfBlocked =
          (!isSiteTraversal || fileOf(alwaysHas, "/" + plan.traversalPayload) === null) &&
          fileOf(alwaysHas, "/_redirects") === null &&
          fileOf(alwaysHas, "/%5fredirects") === null &&
          fileOf(alwaysHas, "/..%5c_redirects") === null &&
          aboutFile != null &&
          "file" in aboutFile &&
          aboutFile.file === "about.html";

        // filePathOf must reject traversal past root, backslash protocol-relative, control/NUL, and schemes
        const fileHandlePathBlocked =
          filePathOf("index.html", "../secret.txt") === null &&
          filePathOf("index.html", "%2e%2e/secret.txt") === null &&
          filePathOf("index.html", "/\\evil.example.com/a") === null &&
          filePathOf("index.html", "a\x00.txt") === null &&
          filePathOf("index.html", "javascript:alert(1)") === null &&
          filePathOf("notes/a.html", "../shared.csv") === "shared.csv";

        // cleanTreePath / cleanRel / resolvePage reject traversal, dotfiles, node_modules, NUL/control, malformed %
        let treeRejected = false;
        try {
          cleanTreePath(plan.traversalPayload);
        } catch {
          treeRejected = true;
        }
        const relRejected =
          cleanPath("../x") === null &&
          cleanRel("%2e%2e/x") === null &&
          cleanRel(".env") === null &&
          cleanRel("node_modules/a") === null &&
          resolvePage(alwaysHas, "../index.html") === null &&
          resolvePage(alwaysHas, "%2e%2e/index.html") === null &&
          resolvePage(alwaysHas, ".secret") === null;
        const treeAndRelPathBlocked = treeRejected && relRejected;

        // 2. Open redirect & site-level CSRF checks
        const nextOut = safeNext(plan.openRedirectPayload);
        const siteWithBad = addressesOf("/old /new 301\n/bad javascript:alert(1) 301");
        const safeNextNeutralizesOpenRedirect =
          nextOut === "/" &&
          safeNext("/alice/my-doc?edit=1") === "/alice/my-doc?edit=1" &&
          redirectOf(siteWithBad, "/old", "")?.to === "/new" &&
          redirectOf(siteWithBad, "/bad", "") === null;

        const siteUrl = new URL("https://app.example.com/new");
        const fromThisSiteEnforcesCsrf =
          !fromThisSite(new Request(siteUrl, { method: "POST" }), siteUrl) &&
          !fromThisSite(new Request(siteUrl, { method: "POST", headers: { origin: "https://evil.example.com" } }), siteUrl) &&
          fromThisSite(new Request(siteUrl, { method: "POST", headers: { origin: "https://app.example.com" } }), siteUrl) &&
          !fromThisSite(new Request(siteUrl, { method: "GET", headers: { "sec-fetch-site": "cross-site" } }), siteUrl) &&
          !fromThisSite(new Request(siteUrl, { method: "GET", headers: { "sec-fetch-site": "same-site" } }), siteUrl) &&
          fromThisSite(new Request(siteUrl, { method: "GET", headers: { "sec-fetch-site": "same-origin" } }), siteUrl);

        // 3. SSRF IPv4 & IPv6 obfuscations + non-HTTP schemes + public hosts
        const ssrfV4Blocked =
          privateHost(plan.ssrfV4Payload) === true &&
          reachable(`http://${plan.ssrfV4Payload}/latest/meta-data/`, []) === false &&
          reachable(`ws://${plan.ssrfV4Payload}/`, []) === false;

        const v6Bracket = `[${plan.ssrfV6Payload}]`;
        const ssrfV6Blocked =
          privateHost(plan.ssrfV6Payload) === true && privateHost(v6Bracket) === true && reachable(`http://${v6Bracket}/`, []) === false;

        const badSchemesBlocked = reachable(plan.badSchemeUrl, []) === false;

        const pubUrlHost = plan.publicHost.includes(":") ? `[${plan.publicHost}]` : plan.publicHost;
        const publicReachable = privateHost(plan.publicHost) === false && reachable(`https://${pubUrlHost}/index.html`, []) === true;

        const failures: string[] = [];
        if (plan.ssrfV4Payload === "0xa9fea9fe" && plan.publicHost === "93.184.216.34") {
          checkNetPathSsrfBoundaries(failures);
        }
        observe("failures", failures);

        observe("checks", {
          navPathBlocked,
          siteFileOfBlocked,
          fileHandlePathBlocked,
          treeAndRelPathBlocked,
          safeNextNeutralizesOpenRedirect,
          fromThisSiteEnforcesCsrf,
          ssrfV4Blocked,
          ssrfV6Blocked,
          badSchemesBlocked,
          publicReachable,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const failures = trace.find((o) => o.checkpoint === "failures")?.value;
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return (
      differs("SECURITY.SANITIZATION.PATHS_REDIRECTS_SSRF", "failures", failures, []) ??
      differs("SECURITY.SANITIZATION.PATHS_REDIRECTS_SSRF", "checks", actual, expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches-ssrf-v4-obfuscation-bypass",
      law: "SECURITY.SANITIZATION.PATHS_REDIRECTS_SSRF",
      history: "backslash-traversal-hex-imds-and-nat64-ssrf",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), ssrfV4Blocked: false } } : o
        ),
    },
    {
      name: "catches-path-traversal-bypass",
      law: "SECURITY.SANITIZATION.PATHS_REDIRECTS_SSRF",
      history: "nul-traversal-decimal-loopback-and-6to4-ssrf",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), navPathBlocked: false } } : o
        ),
    },
    {
      name: "catches-ssrf-redirect-or-pages-boundary-regression",
      law: "SECURITY.SANITIZATION.PATHS_REDIRECTS_SSRF",
      history: "backslash-traversal-hex-imds-and-nat64-ssrf",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "failures" ? { ...o, value: ["planted boundary failure"] } : o)),
    },
  ],
});
