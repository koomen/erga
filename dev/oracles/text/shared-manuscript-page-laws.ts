// Erga Oracles for Shared Pure Logic (Part 3): manuscript & page-html.
import { Arbitrary, Schema } from "effect";
import {
  adjacent,
  analyzeHtml,
  balanced,
  basicDecoder,
  closeTags,
  decodeText,
  duplicateIds,
  editRuns,
  gap,
  inlineStackAt,
  lineIndent,
  noEdit,
  openTags,
  parseHtml,
  runAt,
  runOffset,
  runPos,
  textEnd,
  textStart,
  unitAt,
  unitsIn,
  type Splice,
} from "../../../shared/manuscript.ts";
import { headIn, insertHead, localLibraries, pageAgain, pageOf, sourceDigest } from "../../../shared/page-html.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./shared-security-media.ts";

// ============================================================================
// Oracle 1: Manuscript Parser, Entity Decoder & Incremental editRuns (`shared/manuscript.ts`)
// ============================================================================

const ManuscriptOpSchema = Schema.Struct({
  kind: Schema.Literals(["insert", "delete", "replace", "entity", "lt", "clear"]),
  runChoice: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  posFrac: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  payload: Schema.Literals(["abc", " ", "&amp;", "&#x1F600;", "<b>", ""]),
});

const ManuscriptHistorySchema = Schema.Struct({
  ops: Schema.Array(ManuscriptOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  multiSplice: Schema.Boolean,
  checkOobEntity: Schema.Boolean,
});
type ManuscriptHistory = typeof ManuscriptHistorySchema.Type;

const BASE_DOC = `<!doctype html>
<html><head><title>T</title><style>p{color:red}</style></head>
<body>
  <h1 id="top">Hello &amp; World</h1>
  <p>Alpha <em>beta &lt;gamma&gt;</em> delta</p>
  <ul><li>First<ul><li>Nested</li></ul></li><li>Second</li></ul>
  <hr>
  <pre>
code line</pre>
  <p data-erga-noedit>Locked</p>
  <p>Click <button>Go</button> <span data-erga-noedit>fixed</span> end</p>
  <table><tr><td>Cell</td></tr></table>
  <svg><rect width=10 height=20/></svg>
</body></html>`;

function snapAnalysis(a: ReturnType<typeof analyzeHtml>) {
  return a.units.map((u) => ({
    id: u.id,
    tag: u.tag,
    from: u.from,
    to: u.to,
    contentFrom: u.contentFrom,
    contentTo: u.contentTo,
    runs: u.runs.map((r) => ({ from: r.from, to: r.to, text: r.text, map: r.map, editable: r.editable })),
  }));
}

defineOracle<ManuscriptHistory, ManuscriptHistory, { ok: true }>({
  id: "shared.manuscript-analysis-and-editRuns",
  owns: ["shared/manuscript.ts"],
  law: {
    id: "SHARED.MANUSCRIPT_SOUND_AND_INCREMENTAL",
    statement:
      "parseHtml handles implied closes, RAW_TEXT/RCDATA, comments/PIs, SVG foreign self-closing with unquoted attrs, and monotonic ranges; basicDecoder guards >0x10ffff; runPos/runOffset round-trip; editRuns matches fresh analyzeHtml or refuses non-text splices; duplicateIds/gap/adjacent/inlineStackAt/balanced/textStart/textEnd obey their exact contracts.",
    authority: "shared/manuscript.ts",
  },
  arbitrary: Arbitrary.schema(ManuscriptHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "oob-entity-svg-and-multi-splice",
        enters: ["oob-entity", "multi-splice"],
        build: () => ({
          ops: [
            { kind: "insert", runChoice: 0, posFrac: 2, payload: "abc" },
            { kind: "entity", runChoice: 1, posFrac: 1, payload: "&amp;" },
            { kind: "lt", runChoice: 2, posFrac: 0, payload: "<b>" },
          ],
          multiSplice: true,
          checkOobEntity: true,
        }),
      },
    ],
  },
  states: ["oob-entity", "multi-splice"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.checkOobEntity) r.add("oob-entity");
    if (plan.multiSplice) r.add("multi-splice");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        let oobOk = true;
        if (plan.checkOobEntity) {
          try {
            oobOk =
              basicDecoder("&#x110000;") === "\uFFFD" &&
              basicDecoder("&#9999999999;") === "\uFFFD" &&
              basicDecoder("&#0;") === "\uFFFD" &&
              basicDecoder("&#x41;") === "A" &&
              basicDecoder("&#66;") === "B" &&
              basicDecoder("&#x10ffff;") === "\u{10ffff}" &&
              basicDecoder("&copy;") === "©" &&
              basicDecoder("&copy") === "&copy" &&
              basicDecoder("&notanentity;") === "&notanentity;" &&
              basicDecoder("plain") === "plain" &&
              analyzeHtml("<p>hi &#x110000; &#99999999; ok</p>").units[0]!.runs[0]!.text === "hi \uFFFD \uFFFD ok";
          } catch {
            oobOk = false;
          }
        }

        // Parse implied-close, RAW_TEXT, RCDATA, comments, PI, stray '<', template, SVG/MathML
        const implied = analyzeHtml(
          "<!-- c --><?pi?><p>a<p>b<dl><dt>t<dd>d</dl><table><thead><tr><td>c1<td>c2<tbody><tr><th>c3</table><select><option>1<option>2</select><h1>h1<h2>h2</h2><template><p>hid</p></template><textarea>a&amp;b</textarea><script>x<y</script><p>1 < 2</p>"
        );
        const impliedTags = implied.units.map((u) => u.tag);
        const parseContractsOk =
          JSON.stringify(impliedTags) === JSON.stringify(["p", "p", "dt", "dd", "td", "td", "th", "h1", "h2", "p"]) &&
          implied.units.at(-1)!.runs[0]!.text === "1 < 2";

        const base = analyzeHtml(BASE_DOC);
        const findTag = (n: ReturnType<typeof parseHtml>, t: string): ReturnType<typeof parseHtml> | null => {
          if (n.tag === t) return n;
          for (const c of n.children)
            if (c.kind === "element") {
              const h = findTag(c, t);
              if (h) return h;
            }
          return null;
        };
        const rect = findTag(base.tree, "rect");
        const svgRectOk = !!rect && rect.selfClosing && rect.to === rect.openTo;

        let treeOk = true;
        const checkNode = (n: ReturnType<typeof parseHtml>) => {
          if (n.from > n.openTo || n.openTo > n.closeFrom || n.closeFrom > n.to) treeOk = false;
          for (const c of n.children) {
            if (c.from < n.openTo || c.to > n.closeFrom) treeOk = false;
            if (c.kind === "element") checkNode(c);
          }
        };
        checkNode(base.tree);

        let posMapOk = true;
        for (const u of base.units) {
          if (unitAt(base.units, u.contentFrom)?.id !== u.id) posMapOk = false;
          if (textStart(u) < u.contentFrom || textEnd(u) > u.contentTo) posMapOk = false;
          for (const r of u.runs) {
            for (let k = 0; k <= r.text.length; k++) {
              const p = runPos(r, k);
              if (p < r.from || p > r.to) posMapOk = false;
              const back = runOffset(r, p);
              if (back > r.text.length || runPos(r, back) !== p) posMapOk = false;
            }
          }
        }
        // Formatting whitespace vs typed spaces in textStart/textEnd
        const fmtU = analyzeHtml("<p>\n  hello\n  </p>").units[0]!;
        const spU = analyzeHtml("<p>  hello  </p>").units[0]!;
        if (
          "<p>\n  hello\n  </p>".slice(textStart(fmtU), textEnd(fmtU)) !== "hello" ||
          "<p>  hello  </p>".slice(textStart(spU), textEnd(spU)) !== "  hello  "
        ) {
          posMapOk = false;
        }

        // editRuns incremental differential vs fresh analyzeHtml(newSrc) + refusal cases
        let incrementalOk = true;
        let curSrc = BASE_DOC;
        let cur = analyzeHtml(curSrc);
        for (const op of plan.ops) {
          const editableRuns = cur.units.flatMap((u) => u.runs.filter((r) => r.editable && r.to - r.from >= 2));
          if (!editableRuns.length) break;
          const r = editableRuns[op.runChoice % editableRuns.length]!;
          const span = r.to - r.from;
          const at = r.from + Math.min(span, Math.floor((span * op.posFrac) / 4));
          let from = at;
          let to = at;
          let ins = op.payload;
          if (op.kind === "delete") {
            to = Math.min(r.to, at + 1);
            ins = "";
          } else if (op.kind === "replace") {
            to = Math.min(r.to, at + 1);
          } else if (op.kind === "clear") {
            from = r.from;
            to = r.to;
            ins = "";
          }
          const nextSrc = curSrc.slice(0, from) + ins + curSrc.slice(to);
          const splice: Splice = { from, to, length: ins.length };
          const copy = analyzeHtml(curSrc);
          const changed = editRuns(copy.units, curSrc, nextSrc, [splice]);
          const fresh = analyzeHtml(nextSrc);
          if (changed !== null) {
            if (JSON.stringify(snapAnalysis(copy)) !== JSON.stringify(snapAnalysis(fresh))) {
              incrementalOk = false;
              break;
            }
            cur = copy;
          } else {
            cur = fresh;
          }
          curSrc = nextSrc;
        }

        if (plan.multiSplice && incrementalOk) {
          const m = analyzeHtml(BASE_DOC);
          const r0 = m.units[0]!.runs[0]!;
          const r1 = m.units[1]!.runs[0]!;
          const s0: Splice = { from: r0.from, to: r0.from, length: 1 };
          const s1: Splice = { from: r1.from + 1, to: r1.from + 2, length: 2 };
          const next = BASE_DOC.slice(0, s0.from) + "X" + BASE_DOC.slice(s0.to, s1.from) + "YY" + BASE_DOC.slice(s1.to);
          const changed = editRuns(m.units, BASE_DOC, next, [s0, s1]);
          const fresh = analyzeHtml(next);
          if (!changed || changed.size !== 2 || JSON.stringify(snapAnalysis(m)) !== JSON.stringify(snapAnalysis(fresh))) {
            incrementalOk = false;
          }
          // Explicit refusal checks: empty splices, wrong delta, outside run, <pre> leading newline, uneditable run
          const preA = analyzeHtml("<pre>\ncode</pre>");
          const preR = preA.units[0]!.runs[0]!;
          if (
            editRuns(preA.units, "<pre>\ncode</pre>", "<pre>\ncode</pre>", []) !== null ||
            editRuns(preA.units, "<pre>\ncode</pre>", "<pre>\ncode</pre>", [{ from: preR.from, to: preR.from, length: 5 }]) !== null ||
            editRuns(preA.units, "<pre>\ncode</pre>", "<pre>X\ncode</pre>", [{ from: preR.from, to: preR.from, length: 1 }]) !== null ||
            editRuns(preA.units, "<pre>\ncode</pre>", "X<pre>\ncode</pre>", [{ from: 0, to: 0, length: 1 }]) !== null
          ) {
            incrementalOk = false;
          }
        }

        const u = base.units;
        const pUnit = u[1]!;
        const emRun = pUnit.runs[1]!;
        const stack = inlineStackAt(BASE_DOC, pUnit, emRun.from + 1);
        const dupSrc = `<p id="a">1</p><template><p id="t">x</p></template><p id="a">2</p><p id="b">3</p><p id="b">4</p><a name="k">x</a><a name="k">y</a>`;
        const dups = duplicateIds(dupSrc, [[15, dupSrc.length]]);
        const helpersOk =
          gap(BASE_DOC, u[0]!, u[1]!).kind === "join" &&
          gap(BASE_DOC, u[4]!, u[5]!).kind === "rule" &&
          gap(BASE_DOC, u[6]!, u[7]!).kind === "apart" &&
          gap(BASE_DOC, u[1]!, u[0]!).kind === "apart" &&
          adjacent(BASE_DOC, u[0]!, u[1]!) &&
          !adjacent(BASE_DOC, u[4]!, u[5]!) &&
          stack.length === 1 &&
          closeTags(stack) + openTags(stack) === "</em><em>" &&
          balanced("a <b>c</b><br><img src=x>", 0, 25) &&
          !balanced("a <b>c", 0, 6) &&
          !balanced("a </b> c", 0, 8) &&
          lineIndent("  <p>x</p>", 2) === "  " &&
          runAt(pUnit, emRun.from, false) === 1 &&
          runAt(pUnit, emRun.to, true) === 1 &&
          decodeText("a\r\nb\rc", 0, 6, true, basicDecoder).text === "a\nb\nc" &&
          decodeText("\r\nhi", 0, 4, false, basicDecoder, true).text === "hi" &&
          decodeText("\nhi", 0, 3, false, basicDecoder, true).text === "hi" &&
          noEdit("<p data-erga-noedit>x</p>", parseHtml("<p data-erga-noedit>x</p>").children[0] as ReturnType<typeof parseHtml>) &&
          analyzeHtml('<p data-copy-key="title">Script label</p>').units.length === 0 &&
          unitsIn(BASE_DOC, base.tree).length === base.units.length &&
          dups.length === 3 &&
          duplicateIds("<p>plain</p>", [[0, 12]]).length === 0;

        observe("checks", { oobOk, parseContractsOk, svgRectOk, treeOk, posMapOk, incrementalOk, helpersOk });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("SHARED.MANUSCRIPT_SOUND_AND_INCREMENTAL", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        oobOk: true,
        parseContractsOk: true,
        svgRectOk: true,
        treeOk: true,
        posMapOk: true,
        incrementalOk: true,
        helpersOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-incremental-divergence",
      law: "SHARED.MANUSCRIPT_SOUND_AND_INCREMENTAL",
      history: "oob-entity-svg-and-multi-splice",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), incrementalOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Page HTML Injection, Head Extraction & Libraries (`shared/page-html.ts`)
// ============================================================================

const PageHtmlSchema = Schema.Struct({
  shell: Schema.Literals(["https://erga.example.com", "https://erga.example.com/$1$$$&"]),
  docShape: Schema.Literals(["full-head", "html-no-head", "doctype-only", "bom-doctype", "fragment", "commented-head"]),
  body: Schema.Literals(["<p>Hello</p>", "<p>Updated text &amp; more</p>", "<h1>Title</h1><p>Body</p>"]),
});
type PageHtmlPlan = typeof PageHtmlSchema.Type;

function makePageHtml(shape: PageHtmlPlan["docShape"], body: string): string {
  switch (shape) {
    case "full-head":
      return `<!doctype html><html><head><title>T</title></head><body>${body}</body></html>`;
    case "html-no-head":
      return `<!doctype html><html lang="en"><body>${body}</body></html>`;
    case "doctype-only":
      return `<!doctype html>\n${body}`;
    case "bom-doctype":
      return `\uFEFF<!doctype html>\n${body}`;
    case "fragment":
      return body;
    case "commented-head":
      return `<!doctype html><!-- <head> old </head> --><html><head><title>Real</title></head><body>${body}</body></html>`;
  }
}

defineOracle<PageHtmlPlan, PageHtmlPlan, { ok: true }>({
  id: "shared.page-html",
  owns: ["shared/page-html.ts"],
  law: {
    id: "SHARED.PAGE_HTML_HEAD_ROUNDTRIP",
    statement:
      "insertHead/pageOf skips HTML comments when locating <head>/<html> and places inject at the exact HTML position, headIn extracts only the injected data-erga head (or null), pageAgain updates only the first matching sourceDigest script, sourceDigest is deterministic with length suffix, and localLibraries rewrites /erga/ library src attributes without $-pattern corruption.",
    authority: "shared/page-html.ts",
  },
  arbitrary: Arbitrary.schema(PageHtmlSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "commented-head-and-dollar-shell",
        enters: ["commented-head", "dollar-shell"],
        build: () => ({
          shell: "https://erga.example.com/$1$$$&",
          docShape: "commented-head",
          body: "<p>Hello</p>",
        }),
      },
    ],
  },
  states: ["commented-head", "dollar-shell"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.docShape === "commented-head") r.add("commented-head");
    if (plan.shell.includes("$")) r.add("dollar-shell");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const html = makePageHtml(plan.docShape, plan.body);
        const digest1 = sourceDigest(html);
        const head = `<style data-erga>body{margin:0}</style><script data-erga>{"prefix":"/ada/doc/","src":${JSON.stringify(digest1)}}</script>`;
        const served = pageOf(html, head);
        // Exact expected insertion check for each shape
        const expectedServed =
          plan.docShape === "full-head"
            ? `<!doctype html><html><head>${head}<title>T</title></head><body>${plan.body}</body></html>`
            : plan.docShape === "html-no-head"
              ? `<!doctype html><html lang="en"><head>${head}</head><body>${plan.body}</body></html>`
              : plan.docShape === "doctype-only"
                ? `<!doctype html>${head}\n${plan.body}`
                : plan.docShape === "bom-doctype"
                  ? `\uFEFF<!doctype html>${head}\n${plan.body}`
                  : plan.docShape === "fragment"
                    ? `${head}${plan.body}`
                    : `<!doctype html><!-- <head> old </head> --><html><head>${head}<title>Real</title></head><body>${plan.body}</body></html>`;

        const extracted = headIn(served);
        const roundTripOk =
          served === expectedServed &&
          insertHead(html, head) === served &&
          extracted === head &&
          headIn("<head><title>none</title></head>") === null &&
          headIn("<p>plain</p>") === null;

        const nextHtml = makePageHtml(plan.docShape, `${plan.body}<p>More</p>`);
        const digest2 = sourceDigest(nextHtml);
        // Two data-erga scripts: only the FIRST matching script's "src" must be updated!
        const twoHead = `${head}<script data-erga>{"prefix":"/keep/","src":"KEEPME"}</script>`;
        const again = pageAgain(twoHead, nextHtml);
        const pageAgainOk =
          again !== null &&
          again.includes(JSON.stringify(digest2)) &&
          again.includes('"src":"KEEPME"') &&
          headIn(again)?.includes(JSON.stringify(digest2)) === true &&
          pageAgain(`<script data-erga type="importmap">{"prefix":"/a/","src":"x"}</script>`, nextHtml) === null;

        const libHtml = `<script type="module" src="/erga/steps.js"></script><script src="/other/x.js"></script>`;
        const rewritten = localLibraries(libHtml, plan.shell);
        const libOk = rewritten === `<script type="module" src="${plan.shell}/erga/steps.js"></script><script src="/other/x.js"></script>`;

        const digestOk =
          sourceDigest(html) === digest1 &&
          digest1 !== digest2 &&
          digest1.endsWith(`:${html.length.toString(36)}`) &&
          sourceDigest("a") !== sourceDigest("b") &&
          sourceDigest("ab") !== sourceDigest("ba");
        observe("checks", { roundTripOk, pageAgainOk, libOk, digestOk });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("SHARED.PAGE_HTML_HEAD_ROUNDTRIP", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        roundTripOk: true,
        pageAgainOk: true,
        libOk: true,
        digestOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-head-injected-in-comment",
      law: "SHARED.PAGE_HTML_HEAD_ROUNDTRIP",
      history: "commented-head-and-dollar-shell",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), roundTripOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});
