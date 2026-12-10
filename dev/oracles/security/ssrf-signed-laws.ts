// Erga Security Oracle 1: SSRF Private Address Guard, Security Headers/CSP, and HMAC Signed Strings.
// Owns: worker/private-address.ts, server/security.ts, server/signed.ts.

import { Arbitrary, Schema } from "effect";
import { FRAME_POLICY, HSTS, type Kind, PAGE_POLICY, scriptPolicy, withSecurity } from "../../../server/security.ts";
import { mac, macOk, signed } from "../../../server/signed.ts";
import { privateHost, reachable } from "../../../worker/private-address.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { TOY_FRAME_POLICY, TOY_HSTS, TOY_PAGE_POLICY, toyMac, toyPrivateHost, toyReachable, toySigned, toyWithSecurity } from "./toy.ts";

const con = <H>(name: string, _enters: readonly string[], build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });

// ============================================================================
// Oracle 1: SSRF Private Address & Reachable URL Guard (`worker/private-address.ts`)
// ============================================================================

const SsrfInputSchema = Schema.Struct({
  kind: Schema.Literals([
    "v4Private",
    "v4Public",
    "v4Boundary",
    "v4Obfuscated",
    "v6Private",
    "v6Public",
    "v6Embedded",
    "hostName",
    "schemeEdge",
    "allowedOrigin",
    "directHost",
  ]),
  a: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  b: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  c: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  d: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  variant: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 })),
  port: Schema.Literals(["", ":80", ":443", ":4712", ":4713", ":9222"]),
  scheme: Schema.Literals(["http", "https", "ws", "wss", "data", "blob", "about", "file", "gopher", "ftp", "javascript"]),
});
type SsrfInput = Schema.Schema.Type<typeof SsrfInputSchema>;

const ALLOWED_ORIGINS = ["http://127.0.0.1:4712", "https://127.0.0.1:4712", "http://abc-ada.localhost:4712"];

function buildSsrfCase(h: SsrfInput): { url: string | null; directHost: string | null; allowed: readonly string[] } {
  const { a, b, c, d, variant, port, scheme } = h;
  const httpScheme = scheme === "http" || scheme === "https" || scheme === "ws" || scheme === "wss" ? scheme : "http";
  switch (h.kind) {
    case "v4Private": {
      const choices = [
        `0.${b}.${c}.${d}`,
        `10.${b}.${c}.${d}`,
        `127.${b}.${c}.${d}`,
        `100.${64 + (b % 64)}.${c}.${d}`,
        `169.254.169.254`,
        `169.254.${c}.${d}`,
        `172.${16 + (b % 16)}.${c}.${d}`,
        `192.168.${c}.${d}`,
        `192.0.0.${d}`,
        `198.${18 + (b % 2)}.${c}.${d}`,
        `${224 + (a % 32)}.${b}.${c}.${d}`,
      ];
      const ip = choices[variant % choices.length]!;
      return { url: `${httpScheme}://${ip}${port}/x`, directHost: ip, allowed: [] };
    }
    case "v4Public": {
      const choices = [
        `1.1.1.${d}`,
        `8.8.8.${d}`,
        `93.184.216.${d}`,
        `100.${b % 64}.${c}.${d}`,
        `100.${128 + (b % 128)}.${c}.${d}`,
        `169.${b === 254 ? 253 : b}.${c}.${d}`,
        `172.${b % 16}.${c}.${d}`,
        `172.${32 + (b % 200)}.${c}.${d}`,
        `192.${b === 168 || b === 0 ? 1 : b}.${c}.${d}`,
        `192.0.${c === 0 ? 1 : c}.${d}`,
        `198.${b === 18 || b === 19 ? 20 : b}.${c}.${d}`,
        `223.${b}.${c}.${d}`,
      ];
      const ip = choices[variant % choices.length]!;
      return { url: `${httpScheme}://${ip}${port}/x`, directHost: ip, allowed: [] };
    }
    case "v4Boundary": {
      const ips = [
        "0.0.0.0",
        "10.0.0.0",
        "10.255.255.255",
        "100.63.255.255",
        "100.64.0.0",
        "100.127.255.255",
        "100.128.0.0",
        "127.0.0.1",
        "169.253.255.255",
        "169.254.0.0",
        "169.254.169.254",
        "169.255.0.0",
        "172.15.255.255",
        "172.16.0.0",
        "172.31.255.255",
        "172.32.0.0",
        "192.0.0.0",
        "192.0.0.255",
        "192.0.1.0",
        "192.168.0.0",
        "198.17.255.255",
        "198.18.0.0",
        "198.19.255.255",
        "198.20.0.0",
      ];
      const ip = ips[variant % ips.length]!;
      return { url: `http://${ip}/`, directHost: ip, allowed: [] };
    }
    case "v4Obfuscated": {
      const forms = [
        "127.1",
        "127.0.1",
        "169.254.43518",
        "2130706433",
        "0x7f000001",
        "0x7f.0.0.1",
        "0177.0.0.1",
        "0177.0000.0000.0001",
        "0251.0376.0251.0376",
        "127.0.0.1.",
        "0.0.0.0",
        "0x0a000001",
        "167772161",
      ];
      const f = forms[variant % forms.length]!;
      return { url: `http://${f}/`, directHost: f, allowed: [] };
    }
    case "v6Private": {
      const addrs = [
        "::",
        "::1",
        "0:0:0:0:0:0:0:0",
        "0:0:0:0:0:0:0:1",
        "fc00::1",
        "fd00:ec2::254",
        "fdff::1",
        "fe80::1",
        "febf::1",
        "fec0::1",
        "feff::1",
        "ff00::1",
        "ff02::1",
        "100::1",
        "64:ff9b:1::127.0.0.1",
        "64:ff9b:1::10.0.0.1",
      ];
      const ip = addrs[variant % addrs.length]!;
      return { url: `${httpScheme}://[${ip}]${port}/`, directHost: `[${ip}]`, allowed: [] };
    }
    case "v6Public": {
      const addrs = [
        "2606:4700::1111",
        "2001:4860:4860::8888",
        "fbff::1",
        "fe00::1",
        "fe7f::1",
        "::ffff:93.184.216.34",
        "::93.184.216.34",
        "64:ff9b::93.184.216.34",
        "2002:5db8:d822::1",
        "100:0:0:1::1",
      ];
      const ip = addrs[variant % addrs.length]!;
      return { url: `${httpScheme}://[${ip}]${port}/`, directHost: `[${ip}]`, allowed: [] };
    }
    case "v6Embedded": {
      const addrs = [
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::ffff:169.254.169.254",
        "::ffff:a9fe:a9fe",
        "::ffff:0.0.0.0",
        "::ffff:0.0.1.1",
        "::ffff:0:127.0.0.1",
        "::ffff:0:169.254.169.254",
        "::ffff:0:10.0.0.1",
        "::127.0.0.1",
        "::0.0.1.1",
        "::10.0.0.1",
        "64:ff9b::127.0.0.1",
        "64:ff9b::169.254.169.254",
        "64:ff9b::0.0.1.1",
        "2002:7f00:0001::1",
        "2002:a9fe:a9fe::1",
        "2002:0a00:0001::1",
        "0:0:0:0:0:ffff:127.0.0.1",
      ];
      const ip = addrs[variant % addrs.length]!;
      return { url: `${httpScheme}://[${ip}]${port}/`, directHost: `[${ip}]`, allowed: [] };
    }
    case "hostName": {
      const names = [
        "localhost",
        "LOCALHOST",
        "localhost.",
        "localhost..",
        "db.localhost",
        "db.localhost.",
        "db.localhost..",
        "printer.local",
        "ip-10-0-0-7.ec2.internal",
        "router.lan",
        "nas.home",
        "app.corp",
        "wiki.intranet",
        "singlelabel",
        "example.com",
        "erga.example.com",
        "notlocalhost.example.com",
        "local.example.com",
        "internal.example.org",
        "MY-HOST.EXAMPLE.COM.",
      ];
      const name = names[variant % names.length]!;
      return { url: `${httpScheme}://${name}${port}/`, directHost: name, allowed: [] };
    }
    case "schemeEdge": {
      const urls = [
        "data:text/html,hi",
        "blob:https://example.com/1234",
        "blob:http://127.0.0.1:4712/1234",
        "about:blank",
        "file:///etc/passwd",
        "gopher://127.0.0.1:70/_1",
        "ftp://example.com/file",
        "javascript:alert(1)",
        "not a url",
        "",
        "http://[::1]:9222/json",
        "ws://127.0.0.1:9222/devtools",
        "wss://example.com/room",
      ];
      return { url: urls[variant % urls.length]!, directHost: null, allowed: ALLOWED_ORIGINS };
    }
    case "allowedOrigin": {
      const urls = [
        "http://127.0.0.1:4712/d/abc",
        "https://127.0.0.1:4712/d/abc",
        "ws://127.0.0.1:4712/d/abc/room",
        "wss://127.0.0.1:4712/d/abc/room",
        "http://abc-ada.localhost:4712/t/tok",
        "http://127.0.0.1:4713/d/abc",
        "http://other-bo.localhost:4712/t/tok",
        "https://abc-ada.localhost:4712/t/tok",
      ];
      return { url: urls[variant % urls.length]!, directHost: null, allowed: ALLOWED_ORIGINS };
    }
    case "directHost": {
      const hosts = [
        "127.0.0.1",
        "0177.0.0.1",
        "127.1",
        "0x7f000001",
        "[::ffff:127.0.0.1]",
        "[0:0:0:0:0:ffff:7f00:1]",
        "::1",
        "::ffff:127.0.0.1",
        "localhost..",
        "erga.example.com",
        "93.184.216.34",
        "[2606:4700::1111]",
        "[not-valid-v6]",
        "",
      ];
      return { url: null, directHost: hosts[variant % hosts.length]!, allowed: [] };
    }
  }
}

interface SsrfObs {
  readonly urlReachable: boolean | null;
  readonly hostPrivate: boolean | null;
}

defineOracle<SsrfInput, SsrfInput, SsrfObs>({
  id: "security.ssrf-private-address",
  owns: ["worker/private-address.ts"],
  law: {
    id: "ssrf-private-address",
    statement:
      "reachable and privateHost block all loopback/private/link-local/CGNAT/reserved/multicast IPv4, IPv6, IPv4-mapped/translated/NAT64/6to4/compat IPv6, obfuscated IPv4, multi-trailing-dot private names, and non-network schemes except data:/blob:/about:, while allowing public hosts and explicit allowed origins.",
    authority: "worker/private-address.ts",
  },
  arbitrary: Arbitrary.schema(SsrfInputSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("ipv4-translated-and-6to4-ssrf", ["v6-embedded"], () => ({
        kind: "v6Embedded",
        a: 127,
        b: 0,
        c: 0,
        d: 1,
        variant: 6,
        port: "",
        scheme: "http",
      })),
      con("ipv4-compat-short-hex-ssrf", ["v6-embedded"], () => ({
        kind: "v6Embedded",
        a: 0,
        b: 0,
        c: 1,
        d: 1,
        variant: 10,
        port: "",
        scheme: "http",
      })),
      con("nat64-short-hex-ssrf", ["v6-embedded"], () => ({
        kind: "v6Embedded",
        a: 0,
        b: 0,
        c: 1,
        d: 1,
        variant: 14,
        port: "",
        scheme: "http",
      })),
      con("nat64-local-use-ssrf", ["v6-private"], () => ({
        kind: "v6Private",
        a: 127,
        b: 0,
        c: 0,
        d: 1,
        variant: 14,
        port: "",
        scheme: "http",
      })),
      con("6to4-metadata-ssrf", ["v6-embedded"], () => ({
        kind: "v6Embedded",
        a: 169,
        b: 254,
        c: 169,
        d: 254,
        variant: 16,
        port: "",
        scheme: "http",
      })),
      con("site-local-v6", ["v6-private"], () => ({
        kind: "v6Private",
        a: 0,
        b: 0,
        c: 0,
        d: 1,
        variant: 9,
        port: "",
        scheme: "http",
      })),
      con("discard-v6", ["v6-private"], () => ({
        kind: "v6Private",
        a: 0,
        b: 0,
        c: 0,
        d: 1,
        variant: 13,
        port: "",
        scheme: "http",
      })),
      con("localhost-double-dot-ssrf", ["host-name"], () => ({
        kind: "hostName",
        a: 0,
        b: 0,
        c: 0,
        d: 0,
        variant: 3,
        port: "",
        scheme: "http",
      })),
      con("direct-private-host-octal", ["direct-host"], () => ({
        kind: "directHost",
        a: 0,
        b: 0,
        c: 0,
        d: 0,
        variant: 1,
        port: "",
        scheme: "http",
      })),
      con("direct-private-host-shorthand", ["direct-host"], () => ({
        kind: "directHost",
        a: 0,
        b: 0,
        c: 0,
        d: 0,
        variant: 2,
        port: "",
        scheme: "http",
      })),
      con("direct-private-host-mapped-dotted", ["direct-host"], () => ({
        kind: "directHost",
        a: 0,
        b: 0,
        c: 0,
        d: 0,
        variant: 4,
        port: "",
        scheme: "http",
      })),
      con("direct-private-host-malformed-v6", ["direct-host"], () => ({
        kind: "directHost",
        a: 0,
        b: 0,
        c: 0,
        d: 0,
        variant: 12,
        port: "",
        scheme: "http",
      })),
      con("allowed-origin-ws-match", ["allowed-origin"], () => ({
        kind: "allowedOrigin",
        a: 0,
        b: 0,
        c: 0,
        d: 0,
        variant: 2,
        port: ":4712",
        scheme: "ws",
      })),
      con("allowed-origin-port-mismatch", ["allowed-origin"], () => ({
        kind: "allowedOrigin",
        a: 0,
        b: 0,
        c: 0,
        d: 0,
        variant: 5,
        port: ":4713",
        scheme: "http",
      })),
      con("scheme-file-blocked", ["scheme-edge"], () => ({
        kind: "schemeEdge",
        a: 0,
        b: 0,
        c: 0,
        d: 0,
        variant: 4,
        port: "",
        scheme: "file",
      })),
      con("v4-boundaries-all", [], () => ({
        kind: "v4Boundary",
        a: 172,
        b: 16,
        c: 0,
        d: 0,
        variant: 13,
        port: "",
        scheme: "http",
      })),
      con("v4-boundary-cgnat-upper", [], () => ({
        kind: "v4Boundary",
        a: 100,
        b: 127,
        c: 255,
        d: 255,
        variant: 5, // 100.127.255.255
        port: "",
        scheme: "http",
      })),
      con("v4-boundary-172-upper", [], () => ({
        kind: "v4Boundary",
        a: 172,
        b: 31,
        c: 255,
        d: 255,
        variant: 14, // 172.31.255.255
        port: "",
        scheme: "http",
      })),
      con("v4-boundary-192-0-0-and-198", [], () => ({
        kind: "v4Boundary",
        a: 192,
        b: 0,
        c: 0,
        d: 0,
        variant: 16, // 192.0.0.0
        port: "",
        scheme: "http",
      })),
      con("v4-boundary-198-18-and-19", [], () => ({
        kind: "v4Boundary",
        a: 198,
        b: 18,
        c: 0,
        d: 0,
        variant: 21, // 198.18.0.0
        port: "",
        scheme: "http",
      })),
      con("v6-public-allowed", [], () => ({
        kind: "v6Public",
        a: 93,
        b: 184,
        c: 216,
        d: 34,
        variant: 5,
        port: "",
        scheme: "https",
      })),
    ],
  },
  model: (plan) => {
    const c = buildSsrfCase(plan);
    return {
      urlReachable: c.url != null ? toyReachable(c.url, c.allowed) : null,
      hostPrivate: c.directHost != null ? toyPrivateHost(c.directHost) : null,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (plan, observe) => {
        const c = buildSsrfCase(plan);
        // Deterministic boundary sweep on v4Boundary/directHost to eliminate mutation gaps in IPv4/IPv6 parsers
        let sweepOk = true;
        if (plan.kind === "v4Boundary") {
          for (const [ip, expPriv] of [
            ["0.0.0.0", true],
            ["10.0.0.1", true],
            ["100.63.255.255", false],
            ["100.64.0.0", true],
            ["100.127.255.255", true],
            ["100.128.0.0", false],
            ["127.0.0.1", true],
            ["169.253.255.255", false],
            ["169.254.0.0", true],
            ["169.254.255.255", true],
            ["169.255.0.0", false],
            ["172.15.255.255", false],
            ["172.16.0.0", true],
            ["172.31.255.255", true],
            ["172.32.0.0", false],
            ["192.0.0.0", true],
            ["192.0.0.255", true],
            ["192.0.1.0", false],
            ["192.1.0.0", false],
            ["192.168.0.0", true],
            ["198.17.255.255", false],
            ["198.18.0.0", true],
            ["198.19.255.255", true],
            ["198.20.0.0", false],
            ["223.255.255.255", false],
            ["224.0.0.0", true],
            ["255.255.255.255", true],
          ] as const) {
            if (privateHost(ip) !== expPriv || reachable(`http://${ip}/`, []) !== !expPriv) sweepOk = false;
          }
        } else if (plan.kind === "directHost") {
          for (const [h, expPriv] of [
            ["[2001:4860:4860:0:0:0:0:8888]", false],
            ["[2001:4860:4860:0:0:0:8888]", true],
            ["[2001::1::2]", true],
            ["[::ffff:256.0.0.1]", true],
            ["[::ffff:1.2.3]", true],
            ["[::ffff:93.184.216.255]", false],
            ["[::ffff:0.1.2.3]", true],
            ["[1:2:3:4:5:6:7::]", false],
            ["[1:2:3:4:5:6:7:8::]", true],
            ["[0:0:0:0:1:0:7f00:1]", false],
            ["[0:0:0:0:ffff:1:7f00:1]", false],
            ["[64:ff9b:0:0:0:1:7f00:1]", false],
            ["[64:ff9b:2::7f00:1]", false],
            ["[100:0:0:1::1]", false],
            ["[2002:5db8:d822::1]", false],
            ["[gggg::1]", true],
            ["[1::gggg]", true],
            ["[::ffff:93.184.216.x]", true],
            ["[:1]", true],
            ["[]", true],
          ] as const) {
            if (privateHost(h) !== expPriv) sweepOk = false;
          }
        }
        observe("ssrf", {
          urlReachable: c.url != null ? reachable(c.url, c.allowed) : null,
          hostPrivate: c.directHost != null ? privateHost(c.directHost) : null,
          sweepOk,
        });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        const c = buildSsrfCase(plan);
        observe("ssrf", {
          urlReachable: c.url != null ? toyReachable(c.url, c.allowed) : null,
          hostPrivate: c.directHost != null ? toyPrivateHost(c.directHost) : null,
          sweepOk: true,
        });
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "ssrf")?.value as SsrfObs & { sweepOk: boolean };
    const c = buildSsrfCase(plan);
    return (
      differs("ssrf-sweep", "sweepOk", obs.sweepOk, true) ??
      differs("ssrf-reachable", "urlReachable", obs.urlReachable, expected.urlReachable, `url=${c.url}`) ??
      differs("ssrf-private-host", "hostPrivate", obs.hostPrivate, expected.hostPrivate, `host=${c.directHost}`) ??
      pass
    );
  },
});

// ============================================================================
// Oracle 2: Security Headers & CSP Nonce Rewriting (`server/security.ts`)
// ============================================================================

const SecHeaderSchema = Schema.Struct({
  status: Schema.Literals([101, 200, 204, 304, 404]),
  contentType: Schema.Literals(["text/html; charset=utf-8", "TEXT/HTML", "application/json", "text/plain", ""]),
  ownCsp: Schema.Literals([
    "",
    "sandbox",
    "frame-ancestors 'self'",
    "default-src 'self'; FRAME-ANCESTORS 'none'",
    "default-src 'self'; report-uri /frame-ancestors",
    "sandbox; img-src https://frame-ancestors.example.com",
    "frame-ancestors https://erga.example.com",
  ]),
  url: Schema.Literals([
    "https://erga.example.com/docs",
    "http://erga.example.com/docs",
    "https://localhost:4712/docs",
    "http://localhost:4712/docs",
    "https://127.0.0.1:4712/docs",
    "https://abcd1234-ada.localhost:4712/t/x",
    "https://abcd1234-ada.pages.example.com/t/x",
  ]),
  kind: Schema.Literals(["site", "pages"]),
  scripts: Schema.Boolean,
  hasBody: Schema.Boolean,
});
type SecHeaderInput = Schema.Schema.Type<typeof SecHeaderSchema>;

interface SecObs {
  readonly status: number;
  readonly hsts: string | null;
  readonly xfo: string | null;
  readonly csp: string | null;
  readonly hasNonce: boolean;
  readonly scriptNonceMatched: boolean;
  readonly constantsMatch: boolean;
}

defineOracle<SecHeaderInput, SecHeaderInput, SecObs>({
  id: "security.headers-csp",
  owns: ["server/security.ts"],
  law: {
    id: "headers-csp",
    statement:
      "withSecurity preserves 101 verbatim, sets HSTS only on non-local HTTPS, skips site frame/CSP rules on 304 and pages-origin, enforces frame-ancestors only when absent as a true CSP directive (case-insensitively), and stamps fresh per-response nonces onto HTML <script> tags when scripts=true.",
    authority: "server/security.ts",
  },
  arbitrary: Arbitrary.schema(SecHeaderSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("csp-report-uri-frame-ancestors-bypass", ["csp-directive-boundary"], () => ({
        status: 200,
        contentType: "text/html; charset=utf-8",
        ownCsp: "default-src 'self'; report-uri /frame-ancestors",
        url: "https://erga.example.com/docs",
        kind: "site",
        scripts: false,
        hasBody: true,
      })),
      con("csp-uppercase-frame-ancestors", ["csp-directive-case"], () => ({
        status: 200,
        contentType: "text/html; charset=utf-8",
        ownCsp: "default-src 'self'; FRAME-ANCESTORS 'none'",
        url: "https://erga.example.com/docs",
        kind: "site",
        scripts: false,
        hasBody: true,
      })),
      con("site-html-with-scripts-nonce", ["nonce-rewrite"], () => ({
        status: 200,
        contentType: "text/html; charset=utf-8",
        ownCsp: "",
        url: "https://erga.example.com/docs",
        kind: "site",
        scripts: true,
        hasBody: true,
      })),
      con("websocket-101-passthrough", ["ws-101"], () => ({
        status: 101,
        contentType: "",
        ownCsp: "",
        url: "https://erga.example.com/docs",
        kind: "site",
        scripts: true,
        hasBody: false,
      })),
      con("not-modified-304-no-csp", ["status-304"], () => ({
        status: 304,
        contentType: "text/html; charset=utf-8",
        ownCsp: "",
        url: "https://erga.example.com/docs",
        kind: "site",
        scripts: true,
        hasBody: false,
      })),
      con("pages-origin-keeps-own", ["pages-kind"], () => ({
        status: 200,
        contentType: "text/html; charset=utf-8",
        ownCsp: "frame-ancestors https://erga.example.com",
        url: "https://abcd1234-ada.pages.example.com/t/x",
        kind: "pages",
        scripts: true,
        hasBody: true,
      })),
      con("local-https-no-hsts", [], () => ({
        status: 200,
        contentType: "application/json",
        ownCsp: "",
        url: "https://localhost:4712/docs",
        kind: "site",
        scripts: false,
        hasBody: true,
      })),
      con("site-html-no-scripts-has-body", [], () => ({
        status: 200,
        contentType: "text/html; charset=utf-8",
        ownCsp: "",
        url: "https://erga.example.com/docs",
        kind: "site",
        scripts: false,
        hasBody: true,
      })),
      con("site-html-scripts-null-body", [], () => ({
        status: 200,
        contentType: "text/html; charset=utf-8",
        ownCsp: "",
        url: "https://erga.example.com/docs",
        kind: "site",
        scripts: true,
        hasBody: false,
      })),
      con("site-missing-content-type", [], () => ({
        status: 200,
        contentType: "",
        ownCsp: "",
        url: "https://erga.example.com/docs",
        kind: "site",
        scripts: true,
        hasBody: true,
      })),
    ],
  },
  model: (plan) => {
    const nullBody = plan.status === 101 || plan.status === 204 || plan.status === 304;
    return {
      ...toyWithSecurity({
        status: plan.status,
        contentType: plan.contentType || null,
        ownCsp: plan.ownCsp || null,
        hasBody: !nullBody && plan.hasBody,
        url: plan.url,
        kind: plan.kind as Kind,
        scripts: plan.scripts,
      }),
      constantsMatch: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const nullBody = plan.status === 101 || plan.status === 204 || plan.status === 304;
        const headers = new Headers();
        if (plan.contentType) headers.set("content-type", plan.contentType);
        if (plan.ownCsp) headers.set("content-security-policy", plan.ownCsp);
        const bodyHtml = `<head><script nonce="attacker">a()</script><script src="/x.js"></script></head><p>&lt;script&gt;</p>`;
        const reqResp =
          plan.status === 101
            ? ({ status: 101, headers } as Response)
            : new Response(nullBody || !plan.hasBody ? null : bodyHtml, { status: plan.status, headers });
        const out = withSecurity(reqResp, new URL(plan.url), plan.kind as Kind, plan.scripts);
        const rawCsp = out.headers.get("content-security-policy");
        const m = rawCsp ? /'nonce-([^']+)'/.exec(rawCsp) : null;
        const hasNonce = !!m;
        let scriptNonceMatched = false;
        if (hasNonce && m) {
          const text = await out.text();
          const nonce = m[1]!;
          const out2 = withSecurity(
            new Response(bodyHtml, { status: plan.status, headers }),
            new URL(plan.url),
            plan.kind as Kind,
            plan.scripts
          );
          const m2 = /'nonce-([^']+)'/.exec(out2.headers.get("content-security-policy") ?? "");
          scriptNonceMatched =
            nonce.length >= 22 &&
            m2?.[1] !== nonce &&
            text.includes(`<script nonce="${nonce}">a()</script>`) &&
            text.includes(`<script src="/x.js" nonce="${nonce}"></script>`) &&
            !text.includes('nonce="attacker"') &&
            text.includes("&lt;script&gt;");
        }
        const normCsp = rawCsp && m ? rawCsp.replace(m[1]!, "<NONCE>") : rawCsp;
        observe("sec", {
          status: out.status,
          hsts: out.headers.get("strict-transport-security"),
          xfo: out.headers.get("x-frame-options"),
          csp: normCsp,
          hasNonce,
          scriptNonceMatched,
          constantsMatch:
            HSTS === TOY_HSTS &&
            PAGE_POLICY === TOY_PAGE_POLICY &&
            FRAME_POLICY === TOY_FRAME_POLICY &&
            scriptPolicy("abc") === "script-src 'nonce-abc' 'strict-dynamic'",
        } satisfies SecObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        const nullBody = plan.status === 101 || plan.status === 204 || plan.status === 304;
        observe("sec", {
          ...toyWithSecurity({
            status: plan.status,
            contentType: plan.contentType || null,
            ownCsp: plan.ownCsp || null,
            hasBody: !nullBody && plan.hasBody,
            url: plan.url,
            kind: plan.kind as Kind,
            scripts: plan.scripts,
          }),
          constantsMatch: true,
        } satisfies SecObs);
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (_plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "sec")?.value as SecObs;
    return differs("headers-csp", "sec", obs, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 3: HMAC-SHA256 Signed Strings (`server/signed.ts`)
// ============================================================================

const SignedPlanSchema = Schema.Struct({
  purposeA: Schema.Literals(["domain-pass", "flash", "join", "setup-link", "a.b"]),
  purposeB: Schema.Literals(["domain-visitor", "flash", "join", "a"]),
  secretA: Schema.Literals(["secret-alpha", "secret-beta", "k1", "k2", "k3"]),
  secretB: Schema.Literals(["secret-alpha", "secret-other"]),
  kindSeconds: Schema.Literals([60, 0, -1]),
  overrideSeconds: Schema.Literals([-2, -1, 0, 30]),
  useUntil: Schema.Boolean,
  login: Schema.Literals(["ada", "bo", "__proto__", "constructor", ""]),
  deltaMs: Schema.Literals([-1000, 0, 59_000, 59_999, 60_000, 60_001, 120_000]),
  tamper: Schema.Literals([
    "none",
    "flipSig",
    "truncateSig",
    "appendSig",
    "extraDot",
    "trailingDot",
    "swapClaims",
    "empty",
    "nullInput",
    "badShape",
    "noExpiryToExpiring",
    "nanNow",
  ]),
});
type SignedPlan = Schema.Schema.Type<typeof SignedPlanSchema>;

const BASE_T = 1_800_000_000_000;
const PayloadSchema = Schema.Struct({ login: Schema.String });
const isPayload = (v: unknown): v is { login: string } =>
  !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as Record<string, unknown>).login === "string";

interface SignedObs {
  readonly openSame: { login: string } | null;
  readonly readSame: { value: { login: string }; expired: boolean } | null;
  readonly openOtherSecret: { login: string } | null;
  readonly openOtherPurpose: { login: string } | null;
  readonly untilDeterministic: boolean;
  readonly macDirectOk: boolean;
}

function evalToySigned(plan: SignedPlan): SignedObs {
  const secs = plan.kindSeconds === -1 ? null : plan.kindSeconds;
  const kindA = toySigned(plan.purposeA, isPayload, secs);
  const kindB = toySigned(plan.purposeB, isPayload, secs);
  const sealOpts: { now: number; seconds?: number; until?: number } = { now: BASE_T };
  if (plan.overrideSeconds >= 0) sealOpts.seconds = plan.overrideSeconds;
  if (plan.useUntil) sealOpts.until = BASE_T / 1000 + 60;

  let token: string | null = kindA.seal(plan.secretA, { login: plan.login }, sealOpts);
  const untilA = kindA.seal(plan.secretA, { login: plan.login }, { now: BASE_T, until: BASE_T / 1000 + 100 });
  const untilB = kindA.seal(plan.secretA, { login: plan.login }, { now: BASE_T + 5000, until: BASE_T / 1000 + 100 });

  if (plan.tamper === "flipSig" && token) {
    const last = token.at(-1) === "A" ? "B" : "A";
    token = token.slice(0, -1) + last;
  } else if (plan.tamper === "truncateSig" && token) {
    token = token.slice(0, -1);
  } else if (plan.tamper === "appendSig" && token) {
    token = `${token}x`;
  } else if (plan.tamper === "extraDot" && token) {
    token = `${token}.more`;
  } else if (plan.tamper === "trailingDot" && token) {
    token = `${token}.`;
  } else if (plan.tamper === "swapClaims" && token) {
    const [, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ v: { login: "root" }, e: BASE_T / 1000 + 999 })).toString("base64url");
    token = `${forged}.${sig}`;
  } else if (plan.tamper === "empty") {
    token = "";
  } else if (plan.tamper === "nullInput") {
    token = null;
  } else if (plan.tamper === "badShape") {
    const wrong = toySigned(plan.purposeA, (v): v is { login: number } => !!v, secs);
    token = wrong.seal(plan.secretA, { login: 42 }, { now: BASE_T });
  } else if (plan.tamper === "noExpiryToExpiring") {
    const forever = toySigned(plan.purposeA, isPayload, null);
    token = forever.seal(plan.secretA, { login: plan.login }, { now: BASE_T });
  }

  const checkNow = plan.tamper === "nanNow" ? Number.NaN : BASE_T + plan.deltaMs;
  return {
    openSame: kindA.open(plan.secretA, token, checkNow),
    readSame: kindA.read(plan.secretA, token, checkNow),
    openOtherSecret: kindA.open(plan.secretB, token, checkNow),
    openOtherPurpose: kindB.open(plan.secretA, token, checkNow),
    untilDeterministic: untilA === untilB,
    macDirectOk: toyMac("k", "v").length === 43,
  };
}

defineOracle<SignedPlan, SignedPlan, SignedObs>({
  id: "security.signed-hmac",
  owns: ["server/signed.ts"],
  law: {
    id: "signed-hmac",
    statement:
      "signed() enforces HMAC-SHA256 integrity, constant-time verification, strict purpose isolation, exact expiry boundary (expired iff !(e > now/1000)), schema validation, and rejects no-expiry claims on expiring kinds.",
    authority: "server/signed.ts",
  },
  arbitrary: Arbitrary.schema(SignedPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("exact-expiry-boundary", ["exact-expiry"], () => ({
        purposeA: "domain-pass",
        purposeB: "domain-visitor",
        secretA: "secret-alpha",
        secretB: "secret-other",
        kindSeconds: 60,
        overrideSeconds: -2,
        useUntil: false,
        login: "ada",
        deltaMs: 60_000,
        tamper: "none",
      })),
      con("one-ms-before-expiry", ["before-expiry"], () => ({
        purposeA: "domain-pass",
        purposeB: "domain-visitor",
        secretA: "secret-alpha",
        secretB: "secret-other",
        kindSeconds: 60,
        overrideSeconds: -2,
        useUntil: false,
        login: "ada",
        deltaMs: 59_999,
        tamper: "none",
      })),
      con("forever-token-rejected-by-expiring-kind", ["no-expiry-rejected"], () => ({
        purposeA: "domain-pass",
        purposeB: "domain-visitor",
        secretA: "secret-alpha",
        secretB: "secret-alpha",
        kindSeconds: 60,
        overrideSeconds: -2,
        useUntil: false,
        login: "ada",
        deltaMs: 0,
        tamper: "noExpiryToExpiring",
      })),
      con("nan-now-fails-closed", ["nan-now"], () => ({
        purposeA: "flash",
        purposeB: "join",
        secretA: "secret-alpha",
        secretB: "secret-other",
        kindSeconds: 60,
        overrideSeconds: -2,
        useUntil: false,
        login: "bo",
        deltaMs: 0,
        tamper: "nanNow",
      })),
      con("signature-truncation-and-extra-dot", ["tamper-sig"], () => ({
        purposeA: "a.b",
        purposeB: "a",
        secretA: "secret-alpha",
        secretB: "secret-other",
        kindSeconds: 60,
        overrideSeconds: -2,
        useUntil: true,
        login: "__proto__",
        deltaMs: 0,
        tamper: "truncateSig",
      })),
      con("forever-kind-with-zero-seconds-override", ["forever-override"], () => ({
        purposeA: "setup-link",
        purposeB: "join",
        secretA: "k1",
        secretB: "secret-other",
        kindSeconds: -1,
        overrideSeconds: 0,
        useUntil: false,
        login: "ada",
        deltaMs: 0,
        tamper: "none",
      })),
      con("bad-shape-rejected", ["bad-shape"], () => ({
        purposeA: "join",
        purposeB: "flash",
        secretA: "k2",
        secretB: "secret-other",
        kindSeconds: 60,
        overrideSeconds: -2,
        useUntil: false,
        login: "ada",
        deltaMs: 0,
        tamper: "badShape",
      })),
      con("trailing-dot-rejected", ["trailing-dot"], () => ({
        purposeA: "domain-pass",
        purposeB: "domain-visitor",
        secretA: "k3",
        secretB: "secret-other",
        kindSeconds: 60,
        overrideSeconds: -2,
        useUntil: false,
        login: "ada",
        deltaMs: 0,
        tamper: "trailingDot",
      })),
    ],
  },
  model: (plan) => evalToySigned(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const secs = plan.kindSeconds === -1 ? null : plan.kindSeconds;
        const kindA = signed(plan.purposeA, PayloadSchema, secs);
        const kindB = signed(plan.purposeB, PayloadSchema, secs);
        const sealOpts: { now: number; seconds?: number; until?: number } = { now: BASE_T };
        if (plan.overrideSeconds >= 0) sealOpts.seconds = plan.overrideSeconds;
        if (plan.useUntil) sealOpts.until = BASE_T / 1000 + 60;

        let token: string | null = await kindA.seal(plan.secretA, { login: plan.login }, sealOpts);
        const untilA = await kindA.seal(plan.secretA, { login: plan.login }, { now: BASE_T, until: BASE_T / 1000 + 100 });
        const untilB = await kindA.seal(plan.secretA, { login: plan.login }, { now: BASE_T + 5000, until: BASE_T / 1000 + 100 });

        if (plan.tamper === "flipSig" && token) {
          const last = token.at(-1) === "A" ? "B" : "A";
          token = token.slice(0, -1) + last;
        } else if (plan.tamper === "truncateSig" && token) {
          token = token.slice(0, -1);
        } else if (plan.tamper === "appendSig" && token) {
          token = `${token}x`;
        } else if (plan.tamper === "extraDot" && token) {
          token = `${token}.more`;
        } else if (plan.tamper === "trailingDot" && token) {
          token = `${token}.`;
        } else if (plan.tamper === "swapClaims" && token) {
          const [, sig] = token.split(".");
          const forged = Buffer.from(JSON.stringify({ v: { login: "root" }, e: BASE_T / 1000 + 999 })).toString("base64url");
          token = `${forged}.${sig}`;
        } else if (plan.tamper === "empty") {
          token = "";
        } else if (plan.tamper === "nullInput") {
          token = null;
        } else if (plan.tamper === "badShape") {
          const wrong = signed(plan.purposeA, Schema.Struct({ login: Schema.Number }), secs);
          token = await wrong.seal(plan.secretA, { login: 42 }, { now: BASE_T });
        } else if (plan.tamper === "noExpiryToExpiring") {
          const forever = signed(plan.purposeA, PayloadSchema, null);
          token = await forever.seal(plan.secretA, { login: plan.login }, { now: BASE_T });
        }

        const checkNow = plan.tamper === "nanNow" ? Number.NaN : BASE_T + plan.deltaMs;
        let macDirectOk = true;
        if (plan.tamper === "none") {
          for (let i = 0; i < 10; i++) {
            const k = `cache-key-${i}`;
            const m = await mac(k, "val");
            if (!(await macOk(k, "val", m)) || (await macOk(k, "val", `${m.slice(0, -1)}?`))) macDirectOk = false;
          }
          // Verify default now, empty claims/given halves, non-base64 claims, and forever token omits `e`
          const defSealed = await kindA.seal(plan.secretA, { login: "def" });
          const defOpened = await kindA.open(plan.secretA, defSealed);
          if (plan.kindSeconds === 60 && defOpened?.login !== "def") macDirectOk = false;
          if (plan.kindSeconds === -1 && plan.overrideSeconds === -2 && !plan.useUntil) {
            const rawJson = JSON.parse(Buffer.from(defSealed.split(".")[0]!, "base64url").toString("utf8"));
            if ("e" in rawJson) macDirectOk = false;
          }
          if ((await kindA.open(plan.secretA, ".abc", BASE_T)) !== null) macDirectOk = false;
          if ((await kindA.open(plan.secretA, "abc.", BASE_T)) !== null) macDirectOk = false;
          const badB64Sig = await mac(`erga-signed:${plan.secretA}`, `${plan.purposeA}.%%%`);
          if ((await kindA.open(plan.secretA, `%%%.${badB64Sig}`, BASE_T)) !== null) macDirectOk = false;
        }
        observe("signed", {
          openSame: await kindA.open(plan.secretA, token, checkNow),
          readSame: await kindA.read(plan.secretA, token, checkNow),
          openOtherSecret: await kindA.open(plan.secretB, token, checkNow),
          openOtherPurpose: await kindB.open(plan.secretA, token, checkNow),
          untilDeterministic: untilA === untilB,
          macDirectOk,
        } satisfies SignedObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => {
        observe("signed", evalToySigned(plan));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check: (plan, trace, expected) => {
    const obs = trace.find((t) => t.checkpoint === "signed")?.value as SignedObs;
    if (plan.purposeA !== plan.purposeB && obs.openOtherPurpose !== null) {
      return violation("purpose-isolation", "openOtherPurpose", "sealed value opened under another purpose");
    }
    if (plan.secretA !== plan.secretB && obs.openOtherSecret !== null) {
      return violation("secret-isolation", "openOtherSecret", "sealed value opened under another secret");
    }
    return differs("signed-hmac", "signed", obs, expected) ?? pass;
  },
});
