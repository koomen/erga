// Protocol & boundary verification helpers for `security.sanitization.html-markdown-css-xss` and `security.sanitization.paths-redirects-ssrf`.
// Pure helper module (no defineOracle), imported only by `dev/oracles/security/sanitization-ssrf-laws.ts`.

import * as Y from "yjs";
import { address as mdAddress, markdown } from "../../../shared/browser/markdown.ts";
import { authors, DocSet, dropFile, idAt, putText } from "../../../document/model/content.ts";
import {
  baseName,
  checkNewName,
  cleanPath,
  cleanRel,
  cleanTreePath,
  encodePath,
  ignored,
  isPage,
  joinPath,
  pageAddress,
  pageCandidates,
  pageCount,
  pageUrl,
  parentOf,
  parentsOf,
  readable,
  resolvePage,
  SLUG_MAX,
  slugify,
  TreeError,
  titleOf,
  treeEntries,
} from "../../../document/model/pages.ts";
import { type FileChange, fileHandle, filePathOf } from "../../../page-runtime/room/file-handle.ts";
import { FRAME_POLICY, HSTS, PAGE_POLICY, withSecurity } from "../../../server/security.ts";
import { addressesOf, fileOf, redirectOf } from "../../../server/sites/addresses.ts";
import { dateTag, decodeEntities, esc, escapeAttr, escapeHtmlText, escapeRe, jsonInScript } from "../../../shared/html.ts";
import { privateHost, reachable } from "../../../worker/private-address.ts";

function check(failures: string[], cond: boolean, msg: string): void {
  if (!cond) failures.push(msg);
}

function throwsTree(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof TreeError;
  }
}

/** Exercises `shared/html.ts`, `server/security.ts`, and `shared/browser/markdown.ts` boundaries for Oracle 1 (`html-markdown-css-xss`). */
export async function checkXssSanitizationBoundaries(failures: string[]): Promise<void> {
  // 1. shared/html.ts: esc, escapeHtmlText, escapeAttr, decodeEntities (named, case, decimal, hex, max 0x10ffff, overflow, prototype-safe!), escapeRe, jsonInScript, dateTag.
  const t0 = Date.UTC(2026, 9, 26, 12, 0, 0);
  check(
    failures,
    esc(`a&b<c>d"e'f`) === "a&amp;b&lt;c&gt;d&quot;e&#39;f" &&
      escapeHtmlText(`a&b<c>d"e'f`) === `a&amp;b&lt;c&gt;d"e'f` &&
      escapeAttr(`a&b<c>d"e'f`) === "a&amp;b&lt;c&gt;d&quot;e'f" &&
      decodeEntities("&amp;&lt;&gt;&quot;&apos;&nbsp;&AMP;") === `&<>"' &` &&
      decodeEntities("&unknown;&constructor;&hasOwnProperty;") === "&unknown;&constructor;&hasOwnProperty;" &&
      decodeEntities("&#65;&#x42;&#X43;") === "ABC" &&
      decodeEntities("&#x10ffff;") === String.fromCodePoint(0x10ffff) &&
      decodeEntities("&#x110000;&#99999999;") === "&#x110000;&#99999999;" &&
      new RegExp(`^${escapeRe("a.b*c+d?e^f$g{h}(i)|[j]\\k")}$`).test("a.b*c+d?e^f$g{h}(i)|[j]\\k") &&
      !new RegExp(`^${escapeRe("a.b")}$`).test("axb") &&
      jsonInScript(undefined) === "null" &&
      jsonInScript("</script>") === '"\\u003c/script>"' &&
      dateTag(t0) === '<time datetime="2026-10-26T12:00:00.000Z">2026-10-26</time>' &&
      dateTag(t0, 'd"x') === '<time class="d&quot;x" datetime="2026-10-26T12:00:00.000Z">2026-10-26</time>',
    "shared/html.ts escape/decode/prototype/dateTag checks failed"
  );

  // 2. server/security.ts: 101 passthrough, 304 preserves headers, kind="pages", http non-local & https local omit HSTS, own CSP with/without frame-ancestors, non-HTML, HTML no-scripts/null-body, HTML scripts nonce.
  const httpsProd = new URL("https://app.example.com/documents");
  const httpProd = new URL("http://app.example.com/documents");
  const httpsLocal = new URL("https://localhost:3000/documents");
  const r101 = new Response(null, { status: 200 });
  Object.defineProperty(r101, "status", { value: 101 });
  const sec101 = withSecurity(r101, httpsProd, "site", true);
  const sec304 = withSecurity(new Response(null, { status: 304, headers: { etag: '"v1"' } }), httpsProd, "site", true);
  const secPages = withSecurity(new Response("<h1>p</h1>", { headers: { "content-type": "text/html" } }), httpsProd, "pages", true);
  const secHttp = withSecurity(new Response("ok", { headers: { "content-type": "text/plain" } }), httpProd, "site", false);
  const secLocal = withSecurity(new Response("ok", { headers: { "content-type": "text/plain" } }), httpsLocal, "site", false);
  const secJson = withSecurity(new Response("{}", { headers: { "content-type": "application/json" } }), httpsProd, "site", true);
  const secNoCt = withSecurity(new Response("raw"), httpsProd, "site", true);
  const secOwnWithFa = withSecurity(
    new Response("<p>x</p>", {
      headers: { "content-type": "text/html", "content-security-policy": "default-src 'none'; frame-ancestors 'none'" },
    }),
    httpsProd,
    "site",
    true
  );
  const secOwnNoFa = withSecurity(
    new Response("<p>x</p>", { headers: { "content-type": "text/html", "content-security-policy": "sandbox" } }),
    httpsProd,
    "site",
    true
  );
  const secHtmlNull = withSecurity(new Response(null, { status: 200, headers: { "content-type": "text/html" } }), httpsProd, "site", true);
  const secHtmlNoScripts = withSecurity(
    new Response("<script>1</script>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    httpsProd,
    "site",
    false
  );
  const secHtmlScripts = withSecurity(
    new Response("<html><body><script>1</script></body></html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    httpsProd,
    "site",
    true
  );
  const cspScripts = secHtmlScripts.headers.get("content-security-policy") ?? "";
  const nonceM = /'nonce-([^']+)'/.exec(cspScripts);
  const bodyScripts = await secHtmlScripts.text();
  check(
    failures,
    sec101 === r101 &&
      sec304.status === 304 &&
      sec304.headers.get("strict-transport-security") === HSTS &&
      sec304.headers.get("x-frame-options") === null &&
      sec304.headers.get("content-security-policy") === null &&
      secPages.headers.get("strict-transport-security") === HSTS &&
      secPages.headers.get("x-frame-options") === null &&
      secPages.headers.get("content-security-policy") === null &&
      secHttp.headers.get("strict-transport-security") === null &&
      secHttp.headers.get("content-security-policy") === FRAME_POLICY &&
      secLocal.headers.get("strict-transport-security") === null &&
      secJson.headers.get("content-security-policy") === FRAME_POLICY &&
      secNoCt.headers.get("content-security-policy") === FRAME_POLICY &&
      secOwnWithFa.headers.get("content-security-policy") === "default-src 'none'; frame-ancestors 'none'" &&
      (secOwnNoFa.headers.get("content-security-policy") ?? "").includes("sandbox") &&
      (secOwnNoFa.headers.get("content-security-policy") ?? "").includes(FRAME_POLICY) &&
      secHtmlNull.headers.get("content-security-policy") === PAGE_POLICY &&
      secHtmlNoScripts.headers.get("content-security-policy") === PAGE_POLICY &&
      nonceM != null &&
      cspScripts.includes("'strict-dynamic'") &&
      bodyScripts.includes(`<script nonce="${nonceM[1]}">1</script>`),
    "server/security.ts withSecurity checks failed"
  );

  // 3. shared/browser/markdown.ts: address() all 4 kinds, inline marks/code/links/autolinks/bare/escapes/br/images, blocks (headings/hr/fences/tables/quotes/lists/tasks/DEEP), streaming hold & partial close.
  const aWeb = mdAddress("https://example.com/a");
  const aMail = mdAddress("mailto:ada@example.com");
  const aPage = mdAddress("/ada/notes");
  const aFile1 = mdAddress("file:///tmp/a.ts#L10-L20");
  const aFile2 = mdAddress("src/index.ts");
  const aHash = mdAddress("#sec");
  const aEmpty = mdAddress("   ");
  const aProtoRel = mdAddress("//evil.example.com/x");
  const aBackslash = mdAddress("/\\evil.example.com/x");
  const aJs = mdAddress("java\tscript:alert(1)");

  const fullDoc = [
    "# Heading One ###",
    "## Keep#Hash",
    "---",
    "Paragraph with **bold**, *italic*, _em_, ***both***, ~~del~~, `code`, `` `a` ``, \\*lit\\*, snake_case, 2*3*4, a<br/>b.",
    'Auto <https://example.com/auto> and bare https://example.com/p_(1). and [web](https://example.com/w "t") and [page](</ada/doc>) and ![img](https://example.com/i.png).',
    "Files: [f1](file:///dir/my%20file.ts#L10-L20) [f2](file://localhost/a.ts#L5) [f3](file:///%ZZ) [bad](javascript:alert(1)) [unclosed",
    "",
    "| Col A | Col B | Col C |",
    "| :--- | :---: | ---: |",
    "| a\\|b | `x|y` | **z** |",
    "",
    "> quoted line",
    "> > nested quote",
    "",
    "- [ ] todo one",
    "  continuation",
    "",
    "  indented para",
    "- [x] done two",
    "  - nested bullet",
    "",
    "3. third item",
    "4. fourth item",
    "",
    "```ts",
    "<script>alert(1)</script>",
    "```",
    "~~~",
    "tilde code",
    "~~~",
  ].join("\n");
  const blocks = markdown(fullDoc, false);
  const joined = blocks.join("\n");

  // Streaming mode: held markers (#, -, 1., >, |, ``` partial close), open bold/code/link/table/fence
  const sHoldHeading = markdown("Hello\n#", true);
  const sHoldFenceClose = markdown("```js\nconst x = 1;\n``", true);
  const sOpenBold = markdown("hi **bo", true);
  const sOpenCode = markdown("hi `co", true);
  const sOpenLinkWeb = markdown("see [lbl](https://ex", true);
  const sOpenLinkBad = markdown("see [lbl](javascript:a", true);
  const sOpenLinkFile = markdown("see [lbl](file:///a", true);
  const sOpenTable = markdown("| A | B |\n| ---", true);
  const sTrailingMark = markdown("hello **", true);
  // Nesting depth cap (DEEP = 12): deep blockquotes/emphasis must terminate safely without stack overflow
  const deepQuote = markdown(`${"> ".repeat(20)}leaf`, false).join("");
  const deepEm = markdown(`${"*".repeat(30)}x${"*".repeat(30)}`, false).join("");

  check(
    failures,
    aWeb.kind === "web" &&
      aMail.kind === "web" &&
      aPage.kind === "page" &&
      aFile1.kind === "file" &&
      aFile2.kind === "file" &&
      aHash.kind === "none" &&
      aEmpty.kind === "none" &&
      aProtoRel.kind === "none" &&
      aBackslash.kind === "none" &&
      aJs.kind === "none" &&
      blocks[0] === "<h1>Heading One</h1>" &&
      blocks[1] === "<h2>Keep#Hash</h2>" &&
      blocks[2] === "<hr>" &&
      joined.includes("<strong>bold</strong>") &&
      joined.includes("<em>italic</em>") &&
      joined.includes("<em>em</em>") &&
      joined.includes("<del>del</del>") &&
      joined.includes("<code>code</code>") &&
      joined.includes("<code>`a`</code>") &&
      joined.includes("*lit*") &&
      joined.includes("snake_case") &&
      joined.includes("2*3*4") &&
      joined.includes("a<br>b") &&
      joined.includes('<a href="https://example.com/auto" target="_blank" rel="noopener noreferrer">https://example.com/auto</a>') &&
      joined.includes('<a href="https://example.com/p_(1)" target="_blank" rel="noopener noreferrer">https://example.com/p_(1)</a>.') &&
      joined.includes('<a href="https://example.com/w" target="_blank" rel="noopener noreferrer">web</a>') &&
      joined.includes('<a href="/ada/doc" target="_blank" rel="noopener noreferrer">page</a>') &&
      !joined.includes("<img") &&
      joined.includes('<code class="ref" title="/dir/my file.ts, lines 10–20">f1</code>') &&
      joined.includes('<code class="ref" title="/a.ts, line 5">f2</code>') &&
      joined.includes('<code class="ref" title="/%ZZ">f3</code>') &&
      !joined.includes("javascript:") &&
      joined.includes('<th class="c">Col B</th>') &&
      joined.includes('<th class="r">Col C</th>') &&
      joined.includes("<td>a|b</td>") &&
      joined.includes('<td class="c"><code>x|y</code></td>') &&
      joined.includes("<blockquote><p>quoted line</p><blockquote><p>nested quote</p></blockquote></blockquote>") &&
      joined.includes('<li class="task">todo one') &&
      joined.includes('<li class="task done">done two') &&
      joined.includes('<ol start="3"><li>third item</li><li>fourth item</li></ol>') &&
      joined.includes("<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>") &&
      joined.includes("<pre><code>tilde code</code></pre>") &&
      sHoldHeading.length === 1 &&
      sHoldHeading[0] === "<p>Hello</p>" &&
      sHoldFenceClose[0] === "<pre><code>const x = 1;</code></pre>" &&
      sOpenBold[0] === "<p>hi <strong>bo</strong></p>" &&
      sOpenCode[0] === "<p>hi <code>co</code></p>" &&
      sOpenLinkWeb[0] === "<p>see <a>lbl</a></p>" &&
      sOpenLinkBad[0] === "<p>see lbl</p>" &&
      sOpenLinkFile[0] === '<p>see <code class="ref">lbl</code></p>' &&
      sOpenTable[0].includes("<table><thead>") &&
      sTrailingMark[0] === "<p>hello</p>" &&
      deepQuote.includes("leaf") &&
      deepEm.includes("x"),
    "shared/browser/markdown.ts address/blocks/inline/streaming checks failed"
  );
}

/** Exercises `worker/private-address.ts`, `server/sites/addresses.ts`, `document/model/pages.ts`, and `page-runtime/room/file-handle.ts` for Oracle 2. */
export function checkNetPathSsrfBoundaries(failures: string[]): void {
  // 1. worker/private-address.ts: exact IPv4 CIDR boundaries (private vs adjacent public), IPv6 parse/embedded/malformed boundaries, private domain suffixes, reachable schemes & allowed origins.
  const mustBePrivate = [
    "",
    "   ",
    "0.0.0.1",
    "10.0.0.0",
    "10.255.255.255",
    "100.64.0.0",
    "100.127.255.255",
    "127.0.0.1",
    "169.254.0.1",
    "169.254.169.254",
    "172.16.0.0",
    "172.31.255.255",
    "192.0.0.0",
    "192.0.0.255",
    "192.168.0.0",
    "192.168.255.255",
    "198.18.0.0",
    "198.19.255.255",
    "224.0.0.0",
    "255.255.255.255",
    "::",
    "::1",
    "::10.0.0.1",
    "::ffff:127.0.0.1",
    "::ffff:0:10.0.0.1",
    "64:ff9b::10.0.0.1",
    "64:ff9b:1::1",
    "100::1",
    "2002:7f00:1::1",
    "fc00::1",
    "fdff::1",
    "fe80::1",
    "febf::1",
    "fec0::1",
    "feff::1",
    "ff00::1",
    "[]",
    "::ffff:256.0.0.1",
    "::ffff:8.256.8.8",
    "::ffff:1.2.3",
    "1::2::3",
    "1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4:5:6:7::8",
    "gggg::1",
    "bad host with spaces",
    "localhost",
    "sub.localhost",
    "box.local",
    "svc.internal",
    "printer.lan",
    "nas.home",
    "app.corp",
    "hr.intranet",
    "singlelabel",
  ];
  const mustBePublic = [
    "1.0.0.1",
    "9.255.255.255",
    "11.0.0.1",
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.1",
    "169.253.255.255",
    "169.255.0.1",
    "172.15.255.255",
    "172.32.0.0",
    "192.0.1.1",
    "192.167.255.255",
    "192.169.0.1",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "::8.8.8.8",
    "::ffff:8.8.8.8",
    "::ffff:1.0.0.255",
    "::ffff:0:8.8.8.8",
    "64:ff9b::8.8.8.8",
    "64:ff9b:2::1",
    "64:1::1",
    "1:ff9b::1",
    "0:0:0:0:1:ffff:7f00:1",
    "0:0:0:0:ffff:1:7f00:1",
    "2001:4860:4860:0:0:0:0:8888",
    "2001:4860:4860:0:0:0::8888",
    "100:0:0:1::1",
    "2002:0808:0808::1",
    "fbff::1",
    "fe00::1",
    "fe7f::1",
    "2606:4700:4700::1111",
    "[2606:4700:4700::1111]",
    "notinternal.example.com",
    "docs.example.com.",
  ];
  check(
    failures,
    mustBePrivate.every((h) => privateHost(h) === true) &&
      mustBePublic.every((h) => privateHost(h) === false) &&
      reachable("not a url", []) === false &&
      reachable("data:text/plain,hi", []) === true &&
      reachable("blob:https://example.com/1", []) === true &&
      reachable("about:blank", []) === true &&
      reachable("file:///etc/passwd", []) === false &&
      reachable("http://127.0.0.1:8080/a", ["http://127.0.0.1:8080"]) === true &&
      reachable("ws://127.0.0.1:8080/r", ["http://127.0.0.1:8080"]) === true &&
      reachable("wss://127.0.0.1:8443/r", ["https://127.0.0.1:8443"]) === true &&
      reachable("http://127.0.0.1:9999/a", ["http://127.0.0.1:8080"]) === false &&
      reachable("wss://8.8.8.8/r", []) === true,
    "worker/private-address.ts CIDR/IPv6/reachable boundary checks failed"
  );

  // 2. server/sites/addresses.ts: addressesOf (null, comments, default 301, all 5 codes vs bad code, dangerous schemes/protocol-relative/control rejected, valid relative & https accepted), redirectOf (exact, trailing slash, splat incl $& & //evil splat guard, query preserve vs own query), fileOf (/, /dir/, exact, .html, folder slash, decode, bad %, traversal, _redirects).
  const site = addressesOf(
    [
      "# comment",
      "/old /new",
      "/go https://example.com/x 302",
      "/s303 /t303?k=1 303",
      "/s307 /t307 307",
      "/blog/* /posts/:splat 308",
      "/splatroot/* /:splat 301",
      "/bad-js javascript:alert(1) 301",
      "/bad-data data:text/html,x 301",
      "/bad-rel //evil.example.com/x 301",
      "/bad-bs /\\evil.example.com/x 301",
      "/bad-ctrl /ok\x00x 301",
      "/bad-code /y 200",
      "no-slash /y 301",
      "/no-to",
    ].join("\n")
  );
  const filesSet = new Set(["index.html", "about.html", "blog/index.html", "img/a b.png", "_redirects"]);
  const hasFile = (p: string) => filesSet.has(p);
  check(
    failures,
    addressesOf(null).redirects.length === 0 &&
      site.redirects.length === 6 &&
      redirectOf(site, "/bad-js", "") === null &&
      redirectOf(site, "/bad-data", "") === null &&
      redirectOf(site, "/bad-rel", "") === null &&
      redirectOf(site, "/bad-bs", "") === null &&
      redirectOf(site, "/bad-ctrl", "") === null &&
      redirectOf(site, "/old", "?a=1")?.to === "/new?a=1" &&
      redirectOf(site, "/old", "?a=1")?.status === 301 &&
      redirectOf(site, "/old/", "")?.to === "/new" &&
      redirectOf(site, "/go", "")?.to === "https://example.com/x" &&
      redirectOf(site, "/go", "")?.status === 302 &&
      redirectOf(site, "/s303", "?ignored=1")?.to === "/t303?k=1" &&
      redirectOf(site, "/s307", "")?.status === 307 &&
      redirectOf(site, "/blog/2026/$&", "?q=1")?.to === "/posts/2026/$&?q=1" &&
      redirectOf(site, "/blog/2026/$&", "")?.status === 308 &&
      redirectOf(site, "/splatroot//evil.example.com", "") === null &&
      redirectOf(site, "/splatroot/safe", "")?.to === "/safe" &&
      redirectOf(site, "/miss", "") === null &&
      (fileOf(hasFile, "/") as { file?: string } | null)?.file === "index.html" &&
      (fileOf(hasFile, "/blog/") as { file?: string } | null)?.file === "blog/index.html" &&
      (fileOf(hasFile, "/blog") as { slash?: string } | null)?.slash === "/blog/" &&
      (fileOf(hasFile, "/about") as { file?: string } | null)?.file === "about.html" &&
      (fileOf(hasFile, "/img/a%20b.png") as { file?: string } | null)?.file === "img/a b.png" &&
      fileOf(hasFile, "/./about") === null &&
      fileOf(hasFile, "/_redirects") === null &&
      fileOf(hasFile, "/%E0%A4%A") === null &&
      fileOf(hasFile, "/missing") === null,
    "server/sites/addresses.ts redirect safety and fileOf checks failed"
  );

  // 3. document/model/pages.ts: cleanPath, cleanRel, cleanTreePath, checkNewName, readable, slugify, treeEntries/compareTree, pageAddress/pageUrl/pageCandidates/resolvePage, titleOf.
  const deep20 = Array.from({ length: 20 }, (_, i) => `d${i}`).join("/");
  const deep21 = `${deep20}/d20`;
  const tree = treeEntries(["z.html", "a.txt", "sub/p2.html", "sub/p10.html", "sub/p1.html"], ["empty", "sub/nested"]);
  const pageSet = new Set(["index.html", "custom.html", "about.html", "blog.html", "blog/index.html", "guide/index.html"]);
  const hasPg = (p: string) => pageSet.has(p);
  check(
    failures,
    pageCount(["a.html", "b.HTML", "c.txt"]) === 2 &&
      isPage("a.HTML") &&
      !isPage("a.txt") &&
      ignored("a/.env") &&
      ignored("a\\node_modules\\x") &&
      !ignored("a/b.html") &&
      cleanPath("/a/./b//c/") === "a/b/c" &&
      cleanPath("a/../b") === null &&
      cleanPath("///") === "" &&
      cleanRel(undefined) === null &&
      cleanRel("%E0%A4%A") === null &&
      cleanRel("///") === null &&
      cleanRel("sub/page%201.html") === "sub/page 1.html" &&
      cleanTreePath(deep20) === deep20 &&
      throwsTree(() => cleanTreePath(123)) &&
      throwsTree(() => cleanTreePath("../a")) &&
      throwsTree(() => cleanTreePath("///")) &&
      throwsTree(() => cleanTreePath(".hidden")) &&
      throwsTree(() => cleanTreePath("node_modules/a")) &&
      throwsTree(() => cleanTreePath("a".repeat(121))) &&
      cleanTreePath("a".repeat(120)) === "a".repeat(120) &&
      throwsTree(() => cleanTreePath("bad<name")) &&
      throwsTree(() => cleanTreePath(" lead")) &&
      throwsTree(() => cleanTreePath("trail ")) &&
      throwsTree(() => cleanTreePath("trail.")) &&
      throwsTree(() => cleanTreePath(deep21)) &&
      throwsTree(() => checkNewName("api.html", "page")) &&
      throwsTree(() => checkNewName("DOC", "folder")) &&
      throwsTree(() => checkNewName("api/sub.html", "file")) &&
      throwsTree(() => checkNewName("api", "file")) &&
      (() => {
        checkNewName("api.png", "file");
        checkNewName("sub/api.html", "page");
        return true;
      })() &&
      parentOf("a/b/c.html") === "a/b" &&
      parentOf("top.html") === "" &&
      baseName("a/b/c.html") === "c.html" &&
      joinPath("", "a.html") === "a.html" &&
      joinPath("dir", "a.html") === "dir/a.html" &&
      encodePath("a b/c#d") === "a%20b/c%23d" &&
      readable("spring-migration.html") === "Spring migration" &&
      readable("index.html") === "Home" &&
      readable("index.html", "My Site") === "My Site" &&
      readable("blog/index.html") === "Blog" &&
      slugify("Field & notes, 2026!") === "field-notes-2026" &&
      slugify("Café's naïve") === "cafes-naive" &&
      slugify("a".repeat(SLUG_MAX + 10)).length === SLUG_MAX &&
      slugify("alpha-beta-gamma-delta", 12) === "alpha-beta" &&
      slugify("a-bbbbbbbbbbbbbb", 10) === "a-bbbbbbbb" &&
      parentsOf("a/b/c.html").join(",") === "a,a/b" &&
      tree[0]?.type === "folder" &&
      tree.findIndex((e) => e.path === "sub/p2.html") < tree.findIndex((e) => e.path === "sub/p10.html") &&
      pageAddress("index.html") === "" &&
      pageAddress("blog/index.html") === "blog" &&
      pageAddress("blog/post.html") === "blog/post" &&
      pageAddress("a.png") === "a.png" &&
      pageUrl("/ada/doc/", "index.html") === "/ada/doc" &&
      pageUrl("/ada/doc/", "blog/my post.html") === "/ada/doc/blog/my%20post" &&
      pageCandidates("%E0%A4%A").length === 0 &&
      pageCandidates("../a").length === 0 &&
      pageCandidates("").join(",") === "index.html" &&
      pageCandidates("", "custom.html").join(",") === "custom.html,index.html" &&
      pageCandidates("blog/index.html").includes("blog.html") &&
      pageCandidates("blog/index").includes("blog.html") &&
      pageCandidates("index", "custom.html").includes("custom.html") &&
      resolvePage(hasPg, "%E0%A4%A") === null &&
      resolvePage(hasPg, "", "custom.html")?.file === "custom.html" &&
      resolvePage(hasPg, "blog")?.file === "blog.html" &&
      resolvePage(hasPg, "blog/index.html")?.canonical === "blog/index.html" &&
      resolvePage(hasPg, "guide/index")?.file === "guide/index.html" &&
      resolvePage(hasPg, "guide/index")?.canonical === "guide" &&
      resolvePage(hasPg, "about.html")?.canonical === "about" &&
      resolvePage(hasPg, "missing") === null &&
      titleOf("<h1>&amp; Hello <b>World</b> &constructor;</h1><title>T</title>") === "& Hello World &constructor;" &&
      titleOf("<title>Page Name</title><h2>Sub</h2>") === "Page Name" &&
      titleOf("<title>Untitled</title><h2>Slide Title</h2>") === "Slide Title" &&
      titleOf("<p>no heading</p>") === null,
    "document/model/pages.ts tree/slug/resolvePage/titleOf checks failed"
  );

  // 4. page-runtime/room/file-handle.ts: filePathOf edge cases + fileHandle (text, replace clamping, delete-only stamp, subscribe own vs remote delta & put).
  const ydoc = new DocSet();
  const yt = new Y.Text("hello world");
  putText(ydoc, "main.typ", yt);
  const adaAuthor = { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" as const };
  let meCalls = 0;
  // (No carets here: the room says none.)
  const noRoom = { setCursor() {}, peers: () => [], awareness: { on() {}, off() {} } };
  const missingHandle = fileHandle(ydoc, () => adaAuthor, "missing.typ", noRoom);
  const fh = fileHandle(
    ydoc,
    () => {
      meCalls++;
      return adaAuthor;
    },
    "main.typ",
    noRoom
  )!;
  const events: { text: string; changes: FileChange[] | undefined }[] = [];
  const unsub = fh.subscribe((text, changes) => events.push({ text, changes }));
  fh.replace(5, 5, ""); // no-op
  const meAfterNoop = meCalls;
  fh.replace(-5, 5, "hi"); // clamped own edit -> listener skipped ("hi world")
  fh.replace(1, 3, "X"); // mid-string replace ("hXworld", checks exact b - a)
  const midText = fh.text;
  const stampedBeforeDel = authors(ydoc.tree).has(String(ydoc.clientID));
  fh.replace(2, 7, ""); // delete-only -> stamps author ("hX")
  const stampedAfterDel = authors(ydoc.tree).get(String(ydoc.clientID))?.user === "ada";
  const ownEventsCount = events.length;
  // Unrelated sibling file must NOT notify main.typ subscriber
  ydoc.transact(() => {
    putText(ydoc, "other.typ", new Y.Text("ignored"));
  }, "remote-other");
  const eventsAfterOther = events.length;
  ydoc.transact(() => {
    yt.delete(0, 1);
    yt.insert(1, "!");
  }, "remote");
  const remoteEv = events[events.length - 1];
  const yt2 = new Y.Text();
  yt2.insert(0, "replaced");
  ydoc.transact(() => {
    ydoc.tree.getMap("files").set(idAt(ydoc, "main.typ")!, yt2);
  }, "remote-put");
  const putEv = events[events.length - 1];
  unsub();
  ydoc.transact(() => {
    yt2.insert(0, "x");
  }, "after-unsub");
  const textBeforeDel = fh.text;
  dropFile(ydoc, "main.typ");
  fh.replace(0, 1, "noop");
  const textAfterDel = fh.text;
  check(
    failures,
    filePathOf("notes/a.html", "" as string) === null &&
      filePathOf("notes/a.html", 123 as unknown as string) === null &&
      filePathOf("notes/a.html", "/root.csv?v=1#h") === "root.csv" &&
      filePathOf("notes/a.html", "./sub//b.csv") === "notes/sub/b.csv" &&
      filePathOf("notes/a.html", "bad%00.csv") === null &&
      filePathOf("notes/a.html", "%E0%A4%A.csv") === "notes/%E0%A4%A.csv" &&
      filePathOf("notes/a.html", "/") === null &&
      missingHandle === null &&
      meAfterNoop === 0 &&
      midText === "hXworld" &&
      !stampedBeforeDel &&
      stampedAfterDel &&
      ownEventsCount === 0 &&
      eventsAfterOther === 0 &&
      remoteEv?.text === "X!" &&
      JSON.stringify(remoteEv?.changes) ===
        JSON.stringify([
          { from: 0, to: 1, insert: "" },
          { from: 1, to: 1, insert: "!" },
        ]) &&
      putEv?.text === "replaced" &&
      putEv.changes === undefined &&
      events.length === 2 &&
      textBeforeDel === "xreplaced" &&
      textAfterDel === "",
    "page-runtime/room/file-handle.ts filePathOf/fileHandle checks failed"
  );
}
