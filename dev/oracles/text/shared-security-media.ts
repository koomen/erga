// Oracles for shared security validators, head tags, and author colors:
//   - shared/agent-service.ts
//   - shared/avatars.ts
//   - shared/page-report.ts
//   - shared/page-head.ts
//   - shared/author.ts

import { Arbitrary, Schema } from "effect";
import {
  AGENT_SERVICE_KINDS,
  EMBEDDED_AGENT_MODES,
  validAgentServiceLogo,
  validAgentServiceName,
  validAgentServiceUrl,
} from "../../../shared/agent-service.ts";
import { colorFor, PALETTE, sameAuthor, type Author } from "../../../shared/author.ts";
import { githubAvatar, googleAvatar, safeAvatar } from "../../../shared/avatars.ts";
import { HEAD_FIELDS, headOf, headUrl, tabTitle, withHead } from "../../../shared/page-head.ts";
import { FIX_ALL_REPORTED, FIX_REPORTED, noMarks, pageReport } from "../../../shared/page-report.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 1: Agent Service, Avatars & Page Report Security (`agent-service.ts`, `avatars.ts`, `page-report.ts`)
// ============================================================================

const SecInputSchema = Schema.Struct({
  ghId: Schema.Literals(["1", "42", "0", "-5", "abc", "12345678901234567"]),
  report: Schema.Literals(["plain", "a<b></page-report>c"]),
});
type SecInput = typeof SecInputSchema.Type;

defineOracle({
  id: "shared.security-validators-and-report",
  owns: ["shared/agent-service.ts", "shared/avatars.ts", "shared/page-report.ts"],
  law: {
    id: "SHARED.AGENT_SERVICE_AVATARS_AND_PAGE_REPORT",
    statement:
      "validAgentService{Url,Name,Logo} enforce strict origin-only HTTPS/loopback URLs, single-line <=60-char names, and safe image/data URLs; githubAvatar/googleAvatar/safeAvatar allow only numeric GitHub avatar IDs and HTTPS googleusercontent.com hosts; noMarks/pageReport neutralize angle brackets and cap reports at 2000 chars.",
    authority: "shared/agent-service.ts & shared/avatars.ts & shared/page-report.ts",
  },
  arbitrary: Arbitrary.schema(SecInputSchema),
  histories: {
    fixedSeeds: [0],
    runs: 10,
    fixed: [
      { name: "valid-gh-and-breakout-report", enters: ["gh-valid", "breakout"], history: { ghId: "42", report: "a<b></page-report>c" } },
      { name: "invalid-gh-and-plain-report", enters: ["gh-invalid", "plain"], history: { ghId: "0", report: "plain" } },
    ],
  },
  states: ["gh-valid", "gh-invalid", "breakout", "plain"],
  reached(c: SecInput) {
    const r = new Set<string>();
    r.add(/^[1-9][0-9]{0,15}$/.test(c.ghId) ? "gh-valid" : "gh-invalid");
    r.add(c.report.includes("<") ? "breakout" : "plain");
    return r;
  },
  model(c: SecInput) {
    const ghOk = /^[1-9][0-9]{0,15}$/.test(c.ghId) ? `https://avatars.githubusercontent.com/u/${c.ghId}?s=64` : null;
    const escapedReport = c.report.replace(/</g, "‹").replace(/>/g, "›");
    return {
      ghExpected: ghOk,
      reportExpected: `<page-report>\n${escapedReport}\n</page-report>`,
      service: {
        modes: ["builtin", "service"],
        kinds: ["quartermaster"],
        urlEmpty: { value: "" },
        urlHttpsTrimmed: { value: "https://agent.example.com" },
        urlLocalhost: { value: "http://localhost:8787" },
        urlLoopbackIp: { value: "http://127.0.0.1:9000" },
        urlTooLong: true,
        urlInvalid: true,
        urlHttpRemote: true,
        urlWithPath: true,
        urlWithCreds: true,
        nameValid: { value: "My Agent" },
        name60Ok: true,
        name61Bad: true,
        nameNewlineBad: true,
        nameTabBad: true,
        logoEmpty: { value: "" },
        logoPngData: { value: "data:image/png;base64,abc" },
        logoSvgData: { value: "data:image/svg+xml,<svg/>" },
        logoHttps: { value: "https://cdn.example.com/mark.webp" },
        logoTooBig: true,
        logoGifBad: true,
        logoHttpBad: true,
        logoSpaceBad: true,
      },
      avatars: {
        googleResized: "https://lh3.googleusercontent.com/a/xyz=s64-c",
        googleRootHost: "https://googleusercontent.com/pic=s64-c",
        googleHttpNull: null,
        googlePortNull: null,
        googleSpoofNull: null,
        googleEmptyNull: null,
        safeGhOk: "https://avatars.githubusercontent.com/u/77?s=64",
        safeGhZeroNull: null,
        safeGhExtraPathNull: null,
        safeGoogleOk: "https://lh3.googleusercontent.com/a/xyz=s64-c",
        safeOtherNull: null,
        safeBadUrlNull: null,
      },
      reportConst: {
        hasFixStrings: true,
        cappedLen: 2000,
        noAngleBracketsInside: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: SecInput, observe) {
        const longUrl = `https://a.example.com/${"x".repeat(300)}`;
        const longLogo = `https://cdn.example.com/${"x".repeat(200_000)}`;
        const repLong = pageReport(`${"<".repeat(2500)}`);
        const innerLong = repLong.slice("<page-report>\n".length, -"\n</page-report>".length);

        observe("sec", {
          ghExpected: githubAvatar(c.ghId),
          reportExpected: pageReport(c.report),
          service: {
            modes: [...EMBEDDED_AGENT_MODES],
            kinds: [...AGENT_SERVICE_KINDS],
            urlEmpty: validAgentServiceUrl("  "),
            urlHttpsTrimmed: validAgentServiceUrl("  https://agent.example.com///  "),
            urlLocalhost: validAgentServiceUrl("http://localhost:8787/"),
            urlLoopbackIp: validAgentServiceUrl("http://127.0.0.1:9000"),
            urlTooLong: "problem" in validAgentServiceUrl(longUrl),
            urlInvalid: "problem" in validAgentServiceUrl("not a url"),
            urlHttpRemote: "problem" in validAgentServiceUrl("http://agent.example.com"),
            urlWithPath: "problem" in validAgentServiceUrl("https://agent.example.com/api"),
            urlWithCreds: "problem" in validAgentServiceUrl("https://u:p@agent.example.com"),
            nameValid: validAgentServiceName("  My Agent  "),
            name60Ok: "value" in validAgentServiceName("a".repeat(60)),
            name61Bad: "problem" in validAgentServiceName("a".repeat(61)),
            nameNewlineBad: "problem" in validAgentServiceName("a\nb"),
            nameTabBad: "problem" in validAgentServiceName("a\tb"),
            logoEmpty: validAgentServiceLogo("   "),
            logoPngData: validAgentServiceLogo("data:image/png;base64,abc"),
            logoSvgData: validAgentServiceLogo("data:image/svg+xml,<svg/>"),
            logoHttps: validAgentServiceLogo("https://cdn.example.com/mark.webp"),
            logoTooBig: "problem" in validAgentServiceLogo(longLogo),
            logoGifBad: "problem" in validAgentServiceLogo("data:image/gif;base64,abc"),
            logoHttpBad: "problem" in validAgentServiceLogo("http://cdn.example.com/mark.png"),
            logoSpaceBad: "problem" in validAgentServiceLogo("https://cdn.example.com/a b.png"),
          },
          avatars: {
            googleResized: googleAvatar("https://lh3.googleusercontent.com/a/xyz=s96-c"),
            googleRootHost: googleAvatar("https://googleusercontent.com/pic"),
            googleHttpNull: googleAvatar("http://lh3.googleusercontent.com/a/xyz"),
            googlePortNull: googleAvatar("https://lh3.googleusercontent.com:8443/a/xyz"),
            googleSpoofNull: googleAvatar("https://evilgoogleusercontent.com/a/xyz"),
            googleEmptyNull: googleAvatar(null),
            safeGhOk: safeAvatar("https://avatars.githubusercontent.com/u/77?s=64"),
            safeGhZeroNull: safeAvatar("https://avatars.githubusercontent.com/u/0"),
            safeGhExtraPathNull: safeAvatar("https://avatars.githubusercontent.com/u/77/extra"),
            safeGoogleOk: safeAvatar("https://lh3.googleusercontent.com/a/xyz=s64-c"),
            safeOtherNull: safeAvatar("https://evil.example.com/pic.png"),
            safeBadUrlNull: safeAvatar("http://[::1"),
          },
          reportConst: {
            hasFixStrings: FIX_REPORTED.includes("page-report") && FIX_ALL_REPORTED.includes("page-reports"),
            cappedLen: innerLong.length,
            noAngleBracketsInside: !noMarks("<script>").includes("<") && !noMarks("<script>").includes(">"),
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.AGENT_SERVICE_AVATARS_AND_PAGE_REPORT", "sec", obsOf(trace, "sec"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-spoofed-google-avatar-host",
      law: "SHARED.AGENT_SERVICE_AVATARS_AND_PAGE_REPORT",
      history: "valid-gh-and-breakout-report",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "sec"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  avatars: {
                    ...((o.value as Record<string, unknown>).avatars as Record<string, unknown>),
                    googleSpoofNull: "https://evilgoogleusercontent.com/a/xyz=s64-c",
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
// Oracle 3: Page Head Tags & Author Colors (`shared/page-head.ts`, `shared/author.ts`)
// ============================================================================

const HeadCaseSchema = Schema.Struct({
  title: Schema.Literals(["My Page", "A & <B>", "Untitled"]),
  user: Schema.Literals(["alice", "bob", "carol"]),
});
type HeadCase = typeof HeadCaseSchema.Type;

defineOracle({
  id: "shared.page-head-and-author",
  owns: ["shared/page-head.ts", "shared/author.ts"],
  law: {
    id: "SHARED.PAGE_HEAD_TAGS_AND_AUTHOR_COLOR",
    statement:
      "headOf/withHead round-trip title, description, icon, and og:image cleanly across existing/missing <head> elements, removals, and HTML escaping; tabTitle replaces Untitled/empty with fallback; headUrl resolves relative paths and safe schemes only; colorFor assigns deterministic opposite palette colors and sameAuthor compares all fields.",
    authority: "shared/page-head.ts & shared/author.ts",
  },
  arbitrary: Arbitrary.schema(HeadCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    fixed: [
      { name: "escaped-title", enters: ["custom-title"], history: { title: "A & <B>", user: "alice" } },
      { name: "untitled-fallback", enters: ["untitled-title"], history: { title: "Untitled", user: "bob" } },
    ],
  },
  states: ["custom-title", "untitled-title"],
  reached(c: HeadCase) {
    return new Set([c.title.toLowerCase() === "untitled" ? "untitled-title" : "custom-title"]);
  },
  model(c: HeadCase) {
    return {
      fields: ["title", "description", "icon", "image"],
      roundTripTitle: c.title,
      tab: c.title.toLowerCase() === "untitled" ? "Fallback" : c.title,
      headChecks: {
        parsedAll4: {
          title: "Hello & World",
          description: "A summary",
          icon: "fav.svg",
          image: "og.png",
        },
        noOpUnchanged: true,
        removedAloneLineClean: true,
        removedInlineClean: true,
        insertedNoHeadHtml: true,
        insertedNoHeadBare: true,
        insertedAfterCharset: true,
        urlDataImg: "data:image/png;base64,AA==",
        urlRelative: "/_d/tok/sub/pic.png?v=1",
        urlHttps: "https://cdn.example.com/a.png",
        urlJavascriptNull: null,
        urlBadNull: null,
      },
      authorChecks: {
        personInPalette: true,
        agentInPalette: true,
        agentIsOpposite: true,
        sameTrue: true,
        sameUndefFalse: false,
        sameDiffViaFalse: false,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: HeadCase, observe) {
        const baseDoc = `<!doctype html><html><head>\n  <meta charset="utf-8">\n  <title>Hello &amp; World</title>\n  <meta name="description" content='A summary'>\n  <link rel="shortcut icon" href=fav.svg>\n  <meta property="og:image" content="og.png">\n</head><body><title>Ignored</title></body></html>`;
        const parsedAll4 = headOf(baseDoc);
        const updated = withHead(baseDoc, { title: c.title });
        const roundTripTitle = headOf(updated).title ?? "";
        const tab = tabTitle(headOf(updated), "Fallback");

        const noOp = withHead(baseDoc, { title: "Hello & World", description: undefined });
        const removedAlone = withHead(baseDoc, { description: "" });
        const inlineDoc = `<head><title>A</title><meta name="description" content="B"></head>`;
        const removedInline = withHead(inlineDoc, { description: "" });
        const noHeadHtml = withHead("<!doctype html><html><body>hi</body></html>", { title: "New" });
        const noHeadBare = withHead("<p>hi</p>", { icon: "a.ico" });
        const afterCharset = withHead(`<head>\n  <meta charset="utf-8">\n</head>`, { description: "Desc" });

        const pCol = colorFor(c.user, false);
        const aCol = colorFor(c.user, true);
        const pIdx = PALETTE.indexOf(pCol);
        const aIdx = PALETTE.indexOf(aCol);
        const a1: Author = { user: c.user, name: "Ada", color: pCol, kind: "person", avatar: "https://a", via: undefined };
        const a2: Author = { ...a1 };
        const a3: Author = { ...a1, via: "their agent" };

        observe("headAuthor", {
          fields: [...HEAD_FIELDS],
          roundTripTitle,
          tab,
          headChecks: {
            parsedAll4,
            noOpUnchanged: noOp === baseDoc,
            removedAloneLineClean: !removedAlone.includes("description") && !removedAlone.includes("\n\n"),
            removedInlineClean: removedInline === "<head><title>A</title></head>",
            insertedNoHeadHtml: headOf(noHeadHtml).title === "New" && noHeadHtml.includes("<html>\n<head>\n<title>New</title>\n</head>"),
            insertedNoHeadBare: headOf(noHeadBare).icon === "a.ico" && noHeadBare.startsWith("<head>\n"),
            insertedAfterCharset: afterCharset.includes('<meta charset="utf-8">\n  <meta name="description" content="Desc">'),
            urlDataImg: headUrl("data:image/png;base64,AA==", "index.html", "/_d/tok/"),
            urlRelative: headUrl("pic.png?v=1", "sub/page.html", "/_d/tok/"),
            urlHttps: headUrl("https://cdn.example.com/a.png", "index.html", "/_d/tok/"),
            urlJavascriptNull: headUrl("javascript:alert(1)", "index.html", "/_d/tok/"),
            urlBadNull: headUrl("http://[::1", "index.html", "/_d/tok/"),
          },
          authorChecks: {
            personInPalette: pIdx >= 0,
            agentInPalette: aIdx >= 0,
            agentIsOpposite: aIdx === (pIdx + PALETTE.length / 2) % PALETTE.length,
            sameTrue: sameAuthor(a1, a2),
            sameUndefFalse: sameAuthor(undefined, a2),
            sameDiffViaFalse: sameAuthor(a1, a3),
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.PAGE_HEAD_TAGS_AND_AUTHOR_COLOR", "headAuthor", obsOf(trace, "headAuthor"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-javascript-head-url",
      law: "SHARED.PAGE_HEAD_TAGS_AND_AUTHOR_COLOR",
      history: "escaped-title",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "headAuthor"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  headChecks: {
                    ...((o.value as Record<string, unknown>).headChecks as Record<string, unknown>),
                    urlJavascriptNull: "javascript:alert(1)",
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
