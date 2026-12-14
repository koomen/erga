// Shared pure probe helpers for System 4 (Page & Editor) oracles.

import { Text } from "@codemirror/state";
import { changesBetween } from "../../../document/model/changes.ts";
import { rebase, rebaseOnce } from "../../../document/model/merge.ts";
import {
  baseName,
  cleanRel,
  cleanTreePath,
  documentTitle,
  encodePath,
  ignored,
  joinPath,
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
  viewerTitle,
} from "../../../document/model/pages.ts";
import { toyIsPage } from "./toy.ts";

export const applyCm = (doc: string, cs: ReturnType<typeof changesBetween>) => cs.apply(Text.of(doc.split("\n"))).toString();

const VOID_HTML = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;

export function isBalancedHtml(s: string): boolean {
  const stack: string[] = [];
  for (let i = 0; i < s.length; ) {
    const lt = s.indexOf("<", i);
    const gt = s.indexOf(">", i);
    if (gt >= 0 && (lt < 0 || gt < lt)) return false;
    if (lt < 0) break;
    const end = s.indexOf(">", lt + 1);
    if (end < 0) return false;
    const inner = s.slice(lt + 1, end);
    const m = !inner.includes("<") && /^(\/?)([a-z][a-z0-9]*)(?:\s+[^<>]*)?(\/?)$/i.exec(inner);
    if (!m) return false;
    const low = m[2]!.toLowerCase();
    if (m[1]) {
      if (stack.pop() !== low) return false;
    } else if (!m[3] && !VOID_HTML.test(low)) stack.push(low);
    i = end + 1;
  }
  return stack.length === 0;
}

export const isHunkTagSound = (s: string) => !/[<>]/.test(s) || isBalancedHtml(s);

export function hunksOf(a: string, b: string): string[] {
  const out: string[] = [];
  changesBetween(a, b).iterChanges((fa, ta, _fb, _tb, ins) => out.push(`${fa}:${a.slice(fa, ta)}->${ins}`));
  return out;
}

export function probeRealPagesHelpers(files: readonly string[]) {
  const deep20 = Array.from({ length: 20 }, (_, i) => `d${i}`).join("/");
  const deep21 = `${deep20}/d20`;
  const ok120 = "a".repeat(120);
  const long121 = "a".repeat(121);
  const errKind = (fn: () => unknown) => {
    try {
      fn();
      return "ok";
    } catch (e) {
      return e instanceof TreeError ? (e.message.includes("leaves the document") ? "traversal" : "tree-error") : "other";
    }
  };
  return {
    pageCount: pageCount(files),
    ignoredDot: ignored("a/.env"),
    ignoredNm: ignored("a/node_modules/x"),
    ignoredOk: ignored("a/b.html"),
    cleanRelOk: cleanRel("/blog/caf%C3%A9.html"),
    cleanRelBadUri: cleanRel("%E0%A4%A"),
    cleanRelIgnored: cleanRel(".git/config"),
    cleanRelTraversal: cleanRel("../a"),
    traversalErr: errKind(() => cleanTreePath("../x")),
    emptyErr: errKind(() => cleanTreePath("")),
    nonStringErr: errKind(() => cleanTreePath(42)),
    depth20Ok: cleanTreePath(deep20) === deep20,
    depth21Err: errKind(() => cleanTreePath(deep21)),
    len120Ok: cleanTreePath(ok120) === ok120,
    len121Err: errKind(() => cleanTreePath(long121)),
    badCandidates: ["../a", "./a", ".git/a", "node_modules/a"].map((a) => pageCandidates(a).length),
    badResolveAllTrue: ["../a", "./a", ".git/a", "node_modules/a"].map((a) => resolvePage(() => true, a)),
    shadowedHtmlFile: resolvePage((p) => p === "about.html" || p === "about.html.html", "about.html")?.file ?? null,
    parentNested: parentOf("a/b/c.html"),
    parentRoot: parentOf("index.html"),
    baseNested: baseName("a/b/c.html"),
    joinNested: joinPath("a/b", "c.html"),
    joinRoot: joinPath("", "c.html"),
    encodeSpaces: encodePath("blog/my post"),
    parentsNested: parentsOf("a/b/c.html"),
    urlRoot: pageUrl("/ada/site/", "index.html"),
    urlNested: pageUrl("/ada/site", "blog/my post.html"),
    readableRoot: readable("index.html", "My Doc"),
    readableHome: readable("index.html"),
    readableNestedIdx: readable("blog/index.html"),
    readableFile: readable("spring-migration_notes.html"),
    readableBlank: readable("---.html"),
    slugNormal: slugify("Field & notes, 2026! Café’s"),
    slugExactMax: slugify("abcdef-gh", 9),
    slugCutAtMax: slugify("abcdef-ghi-jk", 10),
    slugCutHalfBoundary: slugify("abcde-fghij-k", 10),
    slugCutWord: slugify("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu", 25),
    slugCutLong: slugify("a".repeat(SLUG_MAX + 10), 10),
    titleH1: titleOf("<title>T</title><h1>One &amp; &#x2605; &#65;</h1>"),
    titleTag: titleOf("<title>Notes &nbsp; more</title><h2>Two</h2>"),
    titleUntitledFallback: titleOf("<title>Untitled</title><h3>Slide &#9999999;</h3>"),
    paper: documentTitle('<main data-typeset="papers/a.typ"></main>', (p) =>
      p == "papers/a.typ" ? "#set document(title: [A study])\n= Other" : null
    ),
    noPaper: documentTitle('<title>Fallback</title><main data-typeset="main.typ"></main>', () => null),
    outside: documentTitle('<main data-typeset="../a.typ"></main>', () => "= Outside"),
    customTab: viewerTitle("index.html", { title: "Custom" }, "Heading", false),
    paperTab: viewerTitle("index.html", { title: "Untitled paper" }, "Draft", false),
    namedTab: viewerTitle("index.html", { title: "Old" }, "New", true),
    subTab: viewerTitle("notes/index.html", { title: "Notes" }, "New", true),
    titleNone: titleOf("<title>Untitled</title><p>Body</p>"),
  };
}

export function expectedPagesHelpers(files: readonly string[]) {
  return {
    pageCount: files.filter(toyIsPage).length,
    ignoredDot: true,
    ignoredNm: true,
    ignoredOk: false,
    cleanRelOk: "blog/café.html",
    cleanRelBadUri: null,
    cleanRelIgnored: null,
    cleanRelTraversal: null,
    nonStringErr: "tree-error",
    traversalErr: "traversal",
    emptyErr: "tree-error",
    depth20Ok: true,
    depth21Err: "tree-error",
    len120Ok: true,
    len121Err: "tree-error",
    badCandidates: [0, 0, 0, 0],
    badResolveAllTrue: [null, null, null, null],
    shadowedHtmlFile: "about.html.html",
    parentNested: "a/b",
    parentRoot: "",
    baseNested: "c.html",
    joinNested: "a/b/c.html",
    joinRoot: "c.html",
    encodeSpaces: "blog/my%20post",
    parentsNested: ["a", "a/b"],
    urlRoot: "/ada/site",
    urlNested: "/ada/site/blog/my%20post",
    readableRoot: "My Doc",
    readableHome: "Home",
    readableNestedIdx: "Blog",
    readableFile: "Spring migration notes",
    readableBlank: "---",
    slugNormal: "field-notes-2026-cafes",
    slugExactMax: "abcdef-gh",
    slugCutAtMax: "abcdef-ghi",
    slugCutHalfBoundary: "abcde-fghi",
    slugCutWord: "alpha-beta-gamma-delta",
    slugCutLong: "aaaaaaaaaa",
    titleH1: "One & ★ A",
    titleTag: "Notes more",
    titleUntitledFallback: "Slide &#9999999;",
    paper: "A study",
    noPaper: "Fallback",
    outside: null,
    customTab: "Custom",
    paperTab: "Draft",
    namedTab: "New",
    subTab: "Notes",
    titleNone: null,
  };
}

const PROJ_BEFORE =
  '<main class="page">\n  <section id="projects">\n    <h2>Projects</h2>\n    <div id="plans-app" data-src="plans.json"></div>\n  </section>\n</main>\n';
const PROJ_AFTER =
  '<main class="page">\n  <section id="current-state">\n    <h2>Current state</h2>\n    <ul>\n      <li><strong>Admin models:</strong> being built.</li>\n    </ul>\n  </section>\n\n  <section class="wide">\n    <h2>Projects</h2>\n    <div id="plans-app" data-src="plans.json"></div>\n  </section>\n</main>\n';

export function probeRealMergeQuality() {
  return {
    wordWhole: hunksOf("the quick fox", "the quack fox"),
    letterAdd: hunksOf("<p>one word here</p>", "<p>one words here</p>"),
    letterDel: hunksOf("<p>one words here</p>", "<p>one word here</p>"),
    wordSlidePrefix: hunksOf("<p>undo it</p>", "<p>redo undo it</p>"),
    stayAtBoundary: hunksOf("a (one) b", "a (one)(two) b"),
    wholeMarkIns: hunksOf("x ⟦a.1⟧⟦b.2⟧ y", "x ⟦a.1⟧⟦pub.3⟧⟦b.2⟧ y"),
    wholeMarkDel: hunksOf("x ⟦a.1⟧⟦pub.3⟧⟦b.2⟧ y", "x ⟦a.1⟧⟦b.2⟧ y"),
    wholeStyleIns: hunksOf(
      "<head>\n<style>p { margin: 0 }</style>\n</head>",
      "<head>\n<style>ul > li { margin: 0 }</style>\n<style>p { margin: 0 }</style>\n</head>"
    ),
    joinDelMark: hunksOf('<title>Notes</title> <meta ch⟦p1.49⟧arset⟦p1.51⟧="utf-8">', '<title>Notes</title> <meta charset⟦p1.51⟧="utf-8">'),
    splitClosePut: hunksOf("<ul><li>Admin: built.</li></ul>", "<ul><li>Admin: in review.</li><li>Bridge: built.</li></ul>"),
    splitCloseTake: hunksOf("<ul><li>Admin: in review.</li><li>Bridge: built.</li></ul>", "<ul><li>Admin: built.</li></ul>"),
    splitOpenPut: hunksOf(
      '<main><section id="p"><h2>P</h2></section></main>',
      '<main><section id="s"><h2>S</h2></section><section class="w"><h2>P</h2></section></main>'
    ),
    splitOpenTake: hunksOf(
      '<main><section id="s"><h2>S</h2></section><section class="w"><h2>P</h2></section></main>',
      '<main><section id="p"><h2>P</h2></section></main>'
    ),
    multiHunkAttrSplit: hunksOf(PROJ_BEFORE, PROJ_AFTER),
    multiHunkAttrSplitBack: hunksOf(PROJ_AFTER, PROJ_BEFORE),
    multiHunkCrossesElements: hunksOf("<p>one</p><p>two</p><p>three</p>", "<p>one!</p><p>two</p><p>three!</p>"),
    splitVoidAndSelfClose: hunksOf("<div><p>a</p><p>b</p></div>", "<div><p>a more</p><p><br><hr/>new</p><p>b</p></div>"),
    splitVoidTake: hunksOf("<div><p>a more</p><p><br><hr/>new</p><p>b</p></div>", "<div><p>a</p><p>b</p></div>"),
    paraCutStaysSmall: hunksOf("<p>One two three four five six.</p>", "<p>One two three</p>\n<p>four five six.</p>"),
    onceDelBesideRoom: applyCm(
      "<h1>Launch notes of Bo</h1>",
      rebaseOnce("<h1>Launch notes</h1>", "<h1>Launch notes of Bo</h1>", "<h1>Launch</h1>")
    ),
    onceTwoInserts: applyCm("<h1>Launch the dog</h1>", rebaseOnce("<h1>Launch</h1>", "<h1>Launch the dog</h1>", "<h1>Launch the cat</h1>")),
    onceMidExtend: applyCm(
      "<h1>Launch nots, shrt</h1>",
      rebaseOnce("<h1>Launch</h1>", "<h1>Launch nots, shrt</h1>", "<h1>Launch notes, short</h1>")
    ),
    plainTextRebase: applyCm("alpha beta gamma", rebase("alpha beta", "alpha beta gamma", "ALPHA beta")),
    splitParaVsDelete: applyCm("", rebase("<p>One two three four five six.</p>", "", "<p>One two three</p>\n<p>four five six.</p>")),
    splitParaVsRetag: applyCm(
      "<div>One two three four five six.</div>",
      rebase(
        "<p>One two three four five six.</p>",
        "<div>One two three four five six.</div>",
        "<p>One two three</p>\n<p>four five six.</p>"
      )
    ),
    splitParaBesideSiblingRetag: applyCm(
      "<h2>A</h2>\n<p>One two three four five six.</p>",
      rebase(
        "<p>A</p>\n<p>One two three four five six.</p>",
        "<h2>A</h2>\n<p>One two three four five six.</p>",
        "<p>A</p>\n<p>One two three</p>\n<p>four five six.</p>"
      )
    ),
    retagAndAttrRebase: applyCm('<div class="a">x</div>', rebase('<p class="a">x</p>', '<div class="a">x</div>', '<p class="b">x</p>')),
    onceBothRetag: applyCm("<div>x</div>", rebaseOnce("<p>x</p>", "<div>x</div>", "<div>x!</div>")),
    onceBothDelAndAdd: applyCm("<p>b</p>\n<p>c</p>", rebaseOnce("<p>a</p>\n<p>b</p>", "<p>b</p>\n<p>c</p>", "<p>b</p>\n<p>d</p>")),
  };
}

export const EXPECTED_MERGE_QUALITY = {
  wordWhole: ["4:quick->quack"],
  letterAdd: ["11:->s"],
  letterDel: ["11:s->"],
  wordSlidePrefix: ["3:->redo "],
  stayAtBoundary: ["7:->(two)"],
  wholeMarkIns: ["7:->⟦pub.3⟧"],
  wholeMarkDel: ["7:⟦pub.3⟧->"],
  wholeStyleIns: ["6:->\n<style>ul > li { margin: 0 }</style>"],
  joinDelMark: ["29:⟦p1.49⟧->"],
  splitClosePut: ["15:built->in review", "26:-><li>Bridge: built.</li>"],
  splitCloseTake: ["15:in review->built", "30:<li>Bridge: built.</li>->"],
  splitOpenPut: ['6:-><section id="s"><h2>S</h2></section>', "15:id->class", "19:p->w"],
  splitOpenTake: ['6:<section id="s"><h2>S</h2></section>->', "51:class->id", "58:w->p"],
  multiHunkAttrSplit: [
    '19:->\n  <section id="current-state">\n    <h2>Current state</h2>\n    <ul>\n      <li><strong>Admin models:</strong> being built.</li>\n    </ul>\n  </section>\n',
    "31:id->class",
    "35:projects->wide",
  ],
  multiHunkAttrSplitBack: [
    '19:\n  <section id="current-state">\n    <h2>Current state</h2>\n    <ul>\n      <li><strong>Admin models:</strong> being built.</li>\n    </ul>\n  </section>\n->',
    "181:class->id",
    "188:wide->projects",
  ],
  multiHunkCrossesElements: ["6:->!", "28:->!"],
  splitVoidAndSelfClose: ["9:-> more", "13:-><p><br><hr/>new</p>"],
  splitVoidTake: ["9: more->", "18:<p><br><hr/>new</p>->"],
  paraCutStaysSmall: ["16: -></p>\n<p>"],
  onceDelBesideRoom: "<h1>Launch of Bo</h1>",
  onceTwoInserts: "<h1>Launch the dog the cat</h1>",
  onceMidExtend: "<h1>Launch notes, short</h1>",
  plainTextRebase: "ALPHA beta gamma",
  splitParaVsDelete: "",
  splitParaVsRetag: "<div>One two three four five six.</div>",
  splitParaBesideSiblingRetag: "<h2>A</h2>\n<p>One two three</p>\n<p>four five six.</p>",
  retagAndAttrRebase: '<div class="b">x</div>',
  onceBothRetag: "<div>x!</div>",
  // (Both put a paragraph in after "b": they come as one paragraph, with a space between the two words.)
  onceBothDelAndAdd: "<p>b</p>\n<p>c d</p>",
};
