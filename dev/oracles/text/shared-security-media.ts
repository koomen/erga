// Oracles for shared security validators, head tags, and author colors:
//   - shared/agent-service.ts
//   - shared/avatars.ts
//   - shared/page-report.ts
//   - shared/page-head.ts
//   - shared/author.ts
// Imported by dev/oracles/text/text-shared-manuscript-page.oracle.test.ts.
//
// Survivors: all 8 faults that gaps.ts plants in page-report.ts are caught.
//
// Survivors: all 64 faults that gaps.ts plants in agent-service.ts are caught.
//
// Survivors: all 30 faults that gaps.ts plants in author.ts are caught.
//
// Survivors: 123 of the 132 faults that gaps.ts plants in page-head.ts are caught.
//   - `+` between two pieces of a page's text, as `-` (6): the tool plants this fault only where numbers are added.
//   - `had.at - 1` as `had.at + 1` (1): the two characters after that place are a tag's "<" and its name's first
//     letter, never the line's end that is looked for.
//   - `lineStart < 0` as `<= 0` (1): a line that starts at 0 is cut from 0 either way.
//   - `last >= 0` as `> 0` (1): `last` is where a tag ends, which is never 0.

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
import { HEAD_FIELDS, headOf, headUrl, type PageHead, tabTitle, withHead } from "../../../shared/page-head.ts";
import { FIX_ALL_REPORTED, FIX_REPORTED, noMarks, pageReport } from "../../../shared/page-report.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

type Checked = { value: string } | { problem: string };
/** A refusal that names the rule the value broke gives `rule`; any other answer comes back as it is. */
const says = (r: Checked, rule: string) => ("problem" in r && r.problem.includes(rule) ? rule : r);
/** An address that is only a site's origin, `length` characters long. */
const originOf = (length: number) => `https://${"a".repeat(length - "https://.example.com".length)}.example.com`;
/** An https address of a picture, `length` characters long. */
const logoOf = (length: number) => `https://cdn.example.com/${"x".repeat(length - "https://cdn.example.com/".length)}`;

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
        url300: { value: originOf(300) },
        urlTooLong: "at most 300",
        urlInvalid: "https://host",
        urlHttpRemote: "must start with https://",
        urlWithPath: "origin only",
        urlWithCreds: "origin only",
        nameValid: { value: "My Agent" },
        name60Ok: true,
        name61Bad: "at most 60",
        nameNewlineBad: "single line",
        nameTabBad: "single line",
        logoEmpty: { value: "" },
        logoPngData: { value: "data:image/png;base64,abc" },
        logoSvgData: { value: "data:image/svg+xml,<svg/>" },
        logoHttps: { value: "https://cdn.example.com/mark.webp" },
        logo200kOk: true,
        logoTooBig: "at most 200,000",
        logoGifBad: "https://",
        logoHttpBad: "https://",
        logoSpaceBad: "data:image",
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
            // The longest address that passes, and one character more.
            url300: validAgentServiceUrl(originOf(300)),
            urlTooLong: says(validAgentServiceUrl(originOf(301)), "at most 300"),
            urlInvalid: says(validAgentServiceUrl("not a url"), "https://host"),
            urlHttpRemote: says(validAgentServiceUrl("http://agent.example.com"), "must start with https://"),
            urlWithPath: says(validAgentServiceUrl("https://agent.example.com/api"), "origin only"),
            urlWithCreds: says(validAgentServiceUrl("https://u:p@agent.example.com"), "origin only"),
            nameValid: validAgentServiceName("  My Agent  "),
            name60Ok: "value" in validAgentServiceName("a".repeat(60)),
            name61Bad: says(validAgentServiceName("a".repeat(61)), "at most 60"),
            nameNewlineBad: says(validAgentServiceName("a\nb"), "single line"),
            nameTabBad: says(validAgentServiceName("a\tb"), "single line"),
            logoEmpty: validAgentServiceLogo("   "),
            logoPngData: validAgentServiceLogo("data:image/png;base64,abc"),
            logoSvgData: validAgentServiceLogo("data:image/svg+xml,<svg/>"),
            logoHttps: validAgentServiceLogo("https://cdn.example.com/mark.webp"),
            // The longest picture that passes, and one character more.
            logo200kOk: "value" in validAgentServiceLogo(logoOf(200_000)),
            logoTooBig: says(validAgentServiceLogo(logoOf(200_001)), "at most 200,000"),
            logoGifBad: says(validAgentServiceLogo("data:image/gif;base64,abc"), "https://"),
            logoHttpBad: says(validAgentServiceLogo("http://cdn.example.com/mark.png"), "https://"),
            logoSpaceBad: says(validAgentServiceLogo("https://cdn.example.com/a b.png"), "data:image"),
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
  page: Schema.Literals(["full", "one-line", "no-head", "bare"]),
  field: Schema.Literals(HEAD_FIELDS),
  value: Schema.Literals(["", "New & <x>", "  spaced \n  out "]),
});
type HeadCase = typeof HeadCaseSchema.Type;

/** A page with a head whose four tags are each written another way, and a <title> in its body that is not the page's. */
const HEAD_DOC = `<!doctype html><html><head>\n  <meta charset="utf-8">\n  <title>Hello &amp; World</title>\n  <meta name="description" content='A summary'>\n  <link rel="shortcut icon" href=fav.svg>\n  <meta property="og:image" content="og.png">\n</head><body><title>Ignored</title></body></html>`;
const HEAD_DOC_HEAD: PageHead = { title: "Hello & World", description: "A summary", icon: "fav.svg", image: "og.png" };
const ONE_LINE = `<head><title>A</title><meta name="description" content="B"></head>`;
const TWO_ON_A_LINE = `<head>\n  <title>A</title><meta name="description" content="B">\n</head>`;
const ESCAPED: Record<HeadCase["title"], string> = { "My Page": "My Page", "A & <B>": "A &amp; &lt;B&gt;", Untitled: "Untitled" };

/** Pages of each shape: the head each has, and the rest of the page, which no change to the head touches. */
const PAGES: Record<HeadCase["page"], { html: string; head: PageHead; rest: string }> = {
  full: { html: HEAD_DOC, head: HEAD_DOC_HEAD, rest: "<body><title>Ignored</title></body></html>" },
  "one-line": { html: `${ONE_LINE}<body><p>hi</p></body>`, head: { title: "A", description: "B" }, rest: "<body><p>hi</p></body>" },
  "no-head": { html: "<!doctype html><html><body><p>hi</p></body></html>", head: {}, rest: "<body><p>hi</p></body></html>" },
  bare: { html: "<p>hi</p>", head: {}, rest: "<p>hi</p>" },
};

/** A page's source before a change to its head, and after it: the tag goes where the page's own layout puts it. */
const HEAD_EDITS: Record<string, { html: string; changes: PageHead; after: string }> = {
  // Tags that say the same already stay as they are written.
  sameStays: { html: HEAD_DOC, changes: { ...HEAD_DOC_HEAD, title: " Hello  & World " }, after: HEAD_DOC },
  // A removed tag takes its line with it when it had one alone, and only itself when it shared one.
  removedAlone: {
    html: HEAD_DOC,
    changes: { description: "" },
    after: HEAD_DOC.replace(`\n  <meta name="description" content='A summary'>`, ""),
  },
  removedInline: { html: ONE_LINE, changes: { description: "" }, after: "<head><title>A</title></head>" },
  removedFirstOfLine: { html: TWO_ON_A_LINE, changes: { title: "" }, after: `<head>\n  <meta name="description" content="B">\n</head>` },
  removedLastOfLine: { html: TWO_ON_A_LINE, changes: { description: "" }, after: "<head>\n  <title>A</title>\n</head>" },
  removedMissing: { html: ONE_LINE, changes: { image: "", icon: "  " }, after: ONE_LINE },
  // A page with no <head> gets one: after <html>, else after the doctype, else first.
  noHeadHtml: {
    html: "<!doctype html><html><body>hi</body></html>",
    changes: { title: "New" },
    after: "<!doctype html><html>\n<head>\n<title>New</title>\n</head><body>hi</body></html>",
  },
  noHeadDoctype: {
    html: "<!doctype html>\n<p>hi</p>",
    changes: { title: "New" },
    after: "<!doctype html>\n<head>\n<title>New</title>\n</head>\n<p>hi</p>",
  },
  noHeadBare: { html: "<p>hi</p>", changes: { icon: "a.ico" }, after: `<head>\n<link rel="icon" href="a.ico">\n</head>\n<p>hi</p>` },
  // A new tag goes after the last of the four, else after <meta charset>, else first, with the head's indent.
  afterLastField: {
    html: `<head>\n  <meta charset="utf-8">\n  <title>T</title>\n  <style>p{}</style>\n</head>`,
    changes: { description: "D" },
    after: `<head>\n  <meta charset="utf-8">\n  <title>T</title>\n  <meta name="description" content="D">\n  <style>p{}</style>\n</head>`,
  },
  afterCharset: {
    html: `<head>\n  <meta charset="utf-8">\n</head>`,
    changes: { description: "Desc" },
    after: `<head>\n  <meta charset="utf-8">\n  <meta name="description" content="Desc">\n</head>`,
  },
  afterCharsetOneLine: {
    html: `<head><meta charset="utf-8"></head>`,
    changes: { title: "T" },
    after: `<head><meta charset="utf-8">\n<title>T</title></head>`,
  },
  first: {
    html: "<head>\n  <style>p{}</style>\n</head>",
    changes: { title: "T" },
    after: "<head>\n  <title>T</title>\n  <style>p{}</style>\n</head>",
  },
  firstOneLine: {
    html: "<head><style>p{}</style></head>",
    changes: { title: "T" },
    after: "<head>\n<title>T</title>\n<style>p{}</style></head>",
  },
};

/** Heads as pages write them, and what each says: only the fields it has. */
const HEAD_READS: Record<string, { html: string; head: PageHead }> = {
  all4: { html: HEAD_DOC, head: HEAD_DOC_HEAD },
  // A link with no rel, an attribute with no value and a description with no content are no reason to stop.
  looseTags: {
    html: `<head><link href="a.css"><link rel="icon" href="i.png" crossorigin><meta name="description"></head>`,
    head: { icon: "i.png" },
  },
  emptyLeftOut: { html: `<head><title> </title><meta name="description" content=" "></head>`, head: {} },
  bodyTitleIgnored: { html: "<head></head><body><svg><title>Chart</title></svg></body>", head: {} },
  noHeadElement: { html: "<title>Only</title>", head: { title: "Only" } },
};

const eachOf = <T, R>(table: Record<string, T>, f: (row: T) => R) => Object.fromEntries(Object.entries(table).map(([k, v]) => [k, f(v)]));

/** The colour each of these people has, and keeps: the server and every page give a person the same one. */
const COLOUR_OF: Record<HeadCase["user"], string> = { alice: "#65a30d", bob: "#8e4ec6", carol: "#12a594" };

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
      {
        name: "escaped-title",
        enters: ["custom-title"],
        history: { title: "A & <B>", user: "alice", page: "full", field: "image", value: "" },
      },
      {
        name: "untitled-fallback",
        enters: ["untitled-title"],
        history: { title: "Untitled", user: "bob", page: "no-head", field: "description", value: "New & <x>" },
      },
    ],
  },
  states: ["custom-title", "untitled-title"],
  reached(c: HeadCase) {
    return new Set([c.title.toLowerCase() === "untitled" ? "untitled-title" : "custom-title"]);
  },
  model(c: HeadCase) {
    // The head as a record of four fields: a change sets one (spaces as one, trimmed), and an empty value takes it away.
    const page = PAGES[c.page];
    const value = c.value.replace(/\s+/g, " ").trim();
    const { [c.field]: _, ...others } = page.head;
    return {
      fields: ["title", "description", "icon", "image"],
      retitled: HEAD_DOC.replace("<title>Hello &amp; World</title>", `<title>${ESCAPED[c.title]}</title>`),
      roundTripTitle: c.title,
      tab: c.title.toLowerCase() === "untitled" ? "Fallback" : c.title,
      changed: { head: Object.entries(value ? { ...others, [c.field]: value } : others).sort(), restKept: true, twiceSame: true },
      headChecks: {
        reads: eachOf(HEAD_READS, (r) => Object.entries(r.head)),
        edits: eachOf(HEAD_EDITS, (e) => e.after),
        removedFirstLine: "<p>hi</p>",
        urlDataImg: "data:image/png;base64,AA==",
        urlRelative: "/_d/tok/sub/pic.png?v=1",
        urlHttps: "https://cdn.example.com/a.png",
        urlHttp: "http://cdn.example.com/a.png",
        urlJavascriptNull: null,
        urlBadNull: null,
      },
      authorChecks: {
        person: COLOUR_OF[c.user],
        personInPalette: true,
        agentInPalette: true,
        agentIsOpposite: true,
        paletteDrawn: true,
        paletteDistinct: true,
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
        const updated = withHead(HEAD_DOC, { title: c.title });
        const roundTripTitle = headOf(updated).title ?? "";
        const tab = tabTitle(headOf(updated), "Fallback");

        const page = PAGES[c.page];
        const changed = withHead(page.html, { [c.field]: c.value });

        const pCol = colorFor(c.user, false);
        const aCol = colorFor(c.user, true);
        const pIdx = PALETTE.indexOf(pCol);
        const aIdx = PALETTE.indexOf(aCol);
        const a1: Author = { user: c.user, name: "Ada", color: pCol, kind: "person", avatar: "https://a", via: undefined };
        const a2: Author = { ...a1 };
        const a3: Author = { ...a1, via: "their agent" };

        observe("headAuthor", {
          fields: [...HEAD_FIELDS],
          // Only the title's tag changes: the rest of the page is as it was.
          retitled: updated,
          roundTripTitle,
          tab,
          changed: {
            head: Object.entries(headOf(changed)).sort(),
            restKept: changed.endsWith(page.rest),
            twiceSame: withHead(changed, { [c.field]: c.value }) === changed,
          },
          headChecks: {
            reads: eachOf(HEAD_READS, (r) => Object.entries(headOf(r.html))),
            edits: eachOf(HEAD_EDITS, (e) => withHead(e.html, e.changes)),
            // A tag alone on the page's first line goes, and the rest stays, once.
            removedFirstLine: withHead("<title>T</title>\n<p>hi</p>", { title: "" }).trim(),
            urlDataImg: headUrl("data:image/png;base64,AA==", "index.html", "/_d/tok/"),
            urlRelative: headUrl("pic.png?v=1", "sub/page.html", "/_d/tok/"),
            urlHttps: headUrl("https://cdn.example.com/a.png", "index.html", "/_d/tok/"),
            urlHttp: headUrl("http://cdn.example.com/a.png", "index.html", "/_d/tok/"),
            urlJavascriptNull: headUrl("javascript:alert(1)", "index.html", "/_d/tok/"),
            urlBadNull: headUrl("http://[::1", "index.html", "/_d/tok/"),
          },
          authorChecks: {
            // Asked with no word about an agent, the colour is the person's.
            person: colorFor(c.user),
            personInPalette: pIdx >= 0,
            agentInPalette: aIdx >= 0,
            agentIsOpposite: aIdx === (pIdx + PALETTE.length / 2) % PALETTE.length,
            // Each colour of the palette is one a page can draw, and no two are the same: two people are told apart.
            paletteDrawn: PALETTE.every((colour) => /^#[0-9a-f]{6}$/.test(colour)),
            paletteDistinct: new Set(PALETTE).size == PALETTE.length,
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
