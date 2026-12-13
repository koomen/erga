// Erga Oracles for Page-Runtime Reader Pure Logic:
//   - page-runtime/reader/viewer-patch.ts (real-only)

import { Arbitrary, Schema } from "effect";
import { patchDocumentHtml } from "../../../page-runtime/reader/viewer-patch.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { makeMiniDoc, MiniEl, MiniText } from "./mini-dom.ts";
import { checkViewerPatchBoundaries } from "./runtime-reader-checks.ts";
import "./runtime-reader-port-view-files-find.ts";

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint === cp)?.value;

// ===========================================================================
// ORACLE 1: Viewer in-place DOM patch (`page-runtime/reader/viewer-patch.ts`)
// ===========================================================================

const PatchScenarioSchema = Schema.Struct({
  kind: Schema.Literals([
    "text-and-attr",
    "script-nomodule-diff",
    "script-content-diff",
    "base-diff",
    "opaque-canvas-attr-diff",
    "noedit-empty-preserved",
    "noedit-changed-reload",
    "stylesheet-attr-removed",
    "erga-nodes-preserved",
    "style-meta-svg-reorder",
  ]),
});
type PatchScenario = typeof PatchScenarioSchema.Type;

defineOracle<PatchScenario, PatchScenario, null>({
  id: "page-runtime.reader.viewer-patch",
  owns: ["page-runtime/reader/viewer-patch.ts"],
  law: {
    id: "page-runtime.reader.viewer-patch.law",
    statement:
      "patchDocumentHtml patches text/styles/meta/svg/reordered-ids in place preserving Erga nodes, runtime styles, and empty data-erga-noedit widgets, syncs removed stylesheet attributes, and returns false on any script/nomodule/base/opaque/static-noedit change.",
    authority: "page-runtime/reader/viewer-patch.ts",
  },
  arbitrary: Arbitrary.schema(PatchScenarioSchema),
  histories: {
    fixedSeeds: [202],
    runs: 25,
    fixed: [
      { name: "script-nomodule-must-reload", enters: ["reloaded"], history: { kind: "script-nomodule-diff" } },
      { name: "stylesheet-attr-removed", enters: ["patched"], history: { kind: "stylesheet-attr-removed" } },
      { name: "erga-nodes-preserved", enters: ["patched"], history: { kind: "erga-nodes-preserved" } },
      { name: "style-meta-svg-reorder", enters: ["patched"], history: { kind: "style-meta-svg-reorder" } },
    ],
  },
  states: ["patched", "reloaded"],
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, obs) {
        const g = globalThis as Record<string, unknown>;
        const origParser = g.DOMParser;
        try {
          let liveDoc = makeMiniDoc([], [new MiniEl("p", { id: "p1", style: "color:red", "data-old": "1" }, [new MiniText("old")])], "Old");
          let nextDoc = makeMiniDoc([], [new MiniEl("p", { id: "p1", class: "hi", "data-erga-apart": "" }, [new MiniText("new")])], "New");

          if (plan.kind === "script-nomodule-diff") {
            liveDoc = makeMiniDoc([new MiniEl("script", { src: "/a.js" })], [new MiniEl("p", {}, [new MiniText("x")])]);
            nextDoc = makeMiniDoc([new MiniEl("script", { src: "/a.js", nomodule: "" })], [new MiniEl("p", {}, [new MiniText("x")])]);
          } else if (plan.kind === "script-content-diff") {
            liveDoc = makeMiniDoc([new MiniEl("script", {}, [new MiniText("a=1")])], []);
            nextDoc = makeMiniDoc([new MiniEl("script", {}, [new MiniText("a=2")])], []);
          } else if (plan.kind === "base-diff") {
            liveDoc = makeMiniDoc([new MiniEl("base", { href: "/a/" })], []);
            nextDoc = makeMiniDoc([new MiniEl("base", { href: "/b/" })], []);
          } else if (plan.kind === "opaque-canvas-attr-diff") {
            liveDoc = makeMiniDoc([], [new MiniEl("canvas", { width: "100" })]);
            nextDoc = makeMiniDoc([], [new MiniEl("canvas", { width: "200" })]);
          } else if (plan.kind === "noedit-empty-preserved") {
            liveDoc = makeMiniDoc(
              [],
              [new MiniEl("div", { "data-erga-noedit": "", id: "w" }, [new MiniEl("span", {}, [new MiniText("runtime")])])]
            );
            nextDoc = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "", id: "w" })]);
          } else if (plan.kind === "noedit-changed-reload") {
            liveDoc = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "" }, [new MiniText("v1")])]);
            nextDoc = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "" }, [new MiniText("v2")])]);
          } else if (plan.kind === "stylesheet-attr-removed") {
            liveDoc = makeMiniDoc([new MiniEl("link", { rel: "stylesheet", href: "/s.css", media: "print" })], []);
            nextDoc = makeMiniDoc([new MiniEl("link", { rel: "stylesheet", href: "/s.css", title: "main" })], []);
          } else if (plan.kind === "erga-nodes-preserved") {
            liveDoc = makeMiniDoc(
              [new MiniEl("style", { "data-erga": "room" }, [new MiniText("keep")])],
              [new MiniEl("erga-caret"), new MiniEl("p", {}, [new MiniText("a")])]
            );
            nextDoc = makeMiniDoc([], [new MiniEl("p", {}, [new MiniText("b")])]);
          } else if (plan.kind === "style-meta-svg-reorder") {
            liveDoc = makeMiniDoc(
              [
                new MiniEl("meta", { name: "desc", content: "old" }),
                new MiniEl("style", {}, [new MiniText("a{}")]),
                new MiniEl("meta", { name: "drop", content: "1" }),
              ],
              [
                new MiniEl("p", { id: "a" }, [new MiniText("A")]),
                new MiniEl("p", { id: "b" }, [new MiniText("B")]),
                new MiniEl("svg", {}, [new MiniEl("circle", { r: "1" })]),
                new MiniEl("span", {}, [new MiniText("gone")]),
              ]
            );
            nextDoc = makeMiniDoc(
              [
                new MiniEl("meta", { name: "desc", content: "new" }),
                new MiniEl("style", {}, [new MiniText("b{}")]),
                new MiniEl("meta", { property: "og:t", content: "hi" }),
              ],
              [
                new MiniEl("p", { id: "b" }, [new MiniText("B2")]),
                new MiniEl("p", { id: "a" }, [new MiniText("A2")]),
                new MiniEl("svg", {}, [new MiniEl("circle", { r: "2" })]),
                new MiniEl("div", {}, [new MiniText("added")]),
              ]
            );
          }

          g.DOMParser = class FakeDOMParser {
            parseFromString() {
              return nextDoc;
            }
          };
          const ok = patchDocumentHtml(liveDoc as unknown as Document, "<html></html>", (href) => href);
          obs("reach", ok ? "patched" : "reloaded");
          const boundaryErr = plan.kind === "style-meta-svg-reorder" ? checkViewerPatchBoundaries() : null;
          obs("out", {
            ok,
            boundaryErr,
            title: liveDoc.title,
            bodyHtml: liveDoc.body.innerHTML,
            headHtml: liveDoc.head.innerHTML,
            linkMedia: liveDoc.head.querySelector("link")?.getAttribute("media") ?? null,
            linkTitle: liveDoc.head.querySelector("link")?.getAttribute("title") ?? null,
          });
        } finally {
          g.DOMParser = origParser;
        }
      },
    },
  ],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as {
      ok: boolean;
      boundaryErr: string | null;
      title: string;
      bodyHtml: string;
      headHtml: string;
      linkMedia: string | null;
      linkTitle: string | null;
    };
    if (out.boundaryErr) {
      return violation("page-runtime.reader.viewer-patch.law", "boundaries", out.boundaryErr, {
        actual: out.boundaryErr,
        expected: null,
      });
    }
    const mustReload =
      plan.kind === "script-nomodule-diff" ||
      plan.kind === "script-content-diff" ||
      plan.kind === "base-diff" ||
      plan.kind === "opaque-canvas-attr-diff" ||
      plan.kind === "noedit-changed-reload";
    if (out.ok === mustReload) {
      return violation("page-runtime.reader.viewer-patch.law", "out", `patchDocumentHtml returned ${out.ok} for ${plan.kind}`, {
        actual: out.ok,
        expected: !mustReload,
      });
    }
    if (plan.kind === "text-and-attr") {
      if (
        out.title !== "New" ||
        !out.bodyHtml.includes('style="color:red"') ||
        out.bodyHtml.includes("data-old") ||
        !out.bodyHtml.includes('class="hi"') ||
        // (The page's own word, as data-erga-noedit is: it comes with the source.)
        !out.bodyHtml.includes("data-erga-apart") ||
        !out.bodyHtml.includes(">new<")
      ) {
        return violation("page-runtime.reader.viewer-patch.law", "out", "text-and-attr patch mismatch", {
          actual: out,
          expected: "New, runtime style kept, data-old removed, class=hi, data-erga-apart, new",
        });
      }
    }
    if (plan.kind === "stylesheet-attr-removed" && (out.linkMedia !== null || out.linkTitle !== "main")) {
      return violation("page-runtime.reader.viewer-patch.law", "out", "stylesheet attrs not synced cleanly", {
        actual: out,
        expected: { linkMedia: null, linkTitle: "main" },
      });
    }
    if (plan.kind === "erga-nodes-preserved" && (!out.bodyHtml.includes("<erga-caret>") || !out.headHtml.includes('data-erga="room"'))) {
      return violation("page-runtime.reader.viewer-patch.law", "out", "Erga nodes were stripped", {
        actual: out,
        expected: "erga nodes preserved",
      });
    }
    if (plan.kind === "noedit-empty-preserved" && !out.bodyHtml.includes("<span>runtime</span>")) {
      return violation("page-runtime.reader.viewer-patch.law", "out", "runtime widget content wiped", {
        actual: out.bodyHtml,
        expected: "runtime span",
      });
    }
    if (plan.kind === "style-meta-svg-reorder") {
      const wantBody = '<p id="b">B2</p><p id="a">A2</p><svg><circle r="2"></circle></svg><div>added</div>';
      const wantHead = '<meta name="desc" content="new"></meta><style>b{}</style><meta property="og:t" content="hi"></meta>';
      if (out.bodyHtml !== wantBody || out.headHtml !== wantHead) {
        return violation("page-runtime.reader.viewer-patch.law", "out", "style-meta-svg-reorder output mismatch", {
          actual: { body: out.bodyHtml, head: out.headHtml },
          expected: { body: wantBody, head: wantHead },
        });
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "catches-script-nomodule-false-patch",
      law: "page-runtime.reader.viewer-patch.law",
      difference: /patchDocumentHtml returned true/,
      history: "script-nomodule-must-reload",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), ok: true } } : o)),
    },
  ],
  determinism: true,
});
