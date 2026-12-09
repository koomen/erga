// Deep boundary checks for page-runtime/reader/viewer-patch.ts,
// imported by dev/oracles/client/client-runtime-reader.oracle.test.ts.

import { patchDocumentHtml } from "../../../page-runtime/reader/viewer-patch.ts";
import { makeMiniDoc, MiniEl, MiniNode, MiniText } from "./mini-dom.ts";

const fail = (msg: string) => msg;

/** Comment node (nodeType === 8) for exercising comment-skipping in patchChildren. */
class MiniComment extends MiniNode {
  constructor(public nodeValue: string) {
    super(8, "#comment");
  }
}

/** Runs patchDocumentHtml with a controlled FakeDOMParser that also checks the MIME arg ("text/html"). */
function runPatch(
  liveDoc: ReturnType<typeof makeMiniDoc> | Record<string, unknown>,
  nextDoc: ReturnType<typeof makeMiniDoc> | Record<string, unknown>,
  docPath: (href: string) => string | null = (h) => h.split("?")[0] ?? null
): { ok: boolean; mime: string | null } {
  const g = globalThis as Record<string, unknown>;
  const orig = g.DOMParser;
  let mime: string | null = null;
  g.DOMParser = class FakeDOMParser {
    parseFromString(_html: string, type: string) {
      mime = type;
      return nextDoc;
    }
  };
  try {
    const ok = patchDocumentHtml(liveDoc as unknown as Document, "<html></html>", docPath);
    return { ok, mime };
  } finally {
    g.DOMParser = orig;
  }
}

/** Covers every branch of page-runtime/reader/viewer-patch.ts with strict DOM identity & setter checks. */
export function checkViewerPatchBoundaries(): string | null {
  // 1. Top-level guards: !doc.body, !nextDoc.body, "text/html" mime, missing head on live or next
  const noBodyLive = { head: new MiniEl("head"), body: null, documentElement: new MiniEl("html"), querySelectorAll: () => [] };
  const okNext = makeMiniDoc([], [new MiniEl("p")]);
  const rNoBody = runPatch(noBodyLive, okNext);
  if (rNoBody.ok !== false) return fail("!doc.body must return false");

  const okLive = makeMiniDoc([], [new MiniEl("p")]);
  const noBodyNext = { head: new MiniEl("head"), body: null, documentElement: new MiniEl("html"), querySelectorAll: () => [] };
  const rNoNextBody = runPatch(okLive, noBodyNext);
  if (rNoNextBody.ok !== false || rNoNextBody.mime !== "text/html") return fail("!nextDoc.body must return false with text/html");

  const noHeadLive = makeMiniDoc([], [new MiniEl("p", {}, [new MiniText("a")])]);
  (noHeadLive as Record<string, unknown>).head = null;
  const noHeadNext = makeMiniDoc([], [new MiniEl("p", {}, [new MiniText("b")])]);
  if (runPatch(noHeadLive, noHeadNext).ok !== true || noHeadLive.body.innerHTML !== "<p>b</p>")
    return fail("missing live head still patches body");

  const liveWithHead = makeMiniDoc([new MiniEl("meta", { name: "x", content: "1" })], [new MiniEl("p", {}, [new MiniText("a")])]);
  const noHeadNext2 = makeMiniDoc([], [new MiniEl("p", {}, [new MiniText("c")])]);
  (noHeadNext2 as Record<string, unknown>).head = null;
  if (runPatch(liveWithHead, noHeadNext2).ok !== true || liveWithHead.body.innerHTML !== "<p>c</p>")
    return fail("missing next head still patches body");

  // 2. sameScripts: count mismatch, src diff, type diff, nomodule diff, text diff, erga script ignored, script moved head<->body -> false, identical body script kept in place
  const sCase = (a: MiniEl[], b: MiniEl[], aBody: MiniNode[] = [], bBody: MiniNode[] = []) =>
    runPatch(makeMiniDoc(a, aBody), makeMiniDoc(b, bBody)).ok;

  if (sCase([new MiniEl("script", { src: "/a.js" })], []) !== false) return fail("script count diff -> false");
  if (sCase([new MiniEl("script", { src: "/a.js" })], [new MiniEl("script", { src: "/b.js" })]) !== false)
    return fail("script src diff -> false");
  if (sCase([new MiniEl("script", { src: "/a.js", type: "module" })], [new MiniEl("script", { src: "/a.js" })]) !== false)
    return fail("script type diff -> false");
  if (sCase([new MiniEl("script", { src: "/a.js", nomodule: "" })], [new MiniEl("script", { src: "/a.js" })]) !== false)
    return fail("script nomodule diff -> false");
  if (sCase([new MiniEl("script", {}, [new MiniText("1")])], [new MiniEl("script", {}, [new MiniText("2")])]) !== false)
    return fail("script text diff -> false");
  // Script moved from head to body (or body to head): sameScripts passes, patchChildren unmatched <script> returns false!
  if (sCase([new MiniEl("script", { src: "/m.js" })], [], [], [new MiniEl("script", { src: "/m.js" })]) !== false)
    return fail("unmatched next body script -> false");
  if (sCase([], [new MiniEl("script", { src: "/m.js" })], [new MiniEl("script", { src: "/m.js" })], []) !== false)
    return fail("unmatched live body script -> false");
  // Identical body script (with runtime data-ran preserved because script skips syncAttrs) + extra data-erga scripts on both sides
  const liveScript = new MiniEl("script", { src: "/ok.js", type: "module", "data-ran": "1" });
  const liveErgaScript = new MiniEl("script", { "data-erga": "1", src: "/erga.js" });
  const liveS = makeMiniDoc([liveErgaScript], [liveScript, new MiniEl("p", {}, [new MiniText("a")])]);
  const nextS = makeMiniDoc(
    [new MiniEl("script", { "data-erga": "2", src: "/other.js" })],
    [new MiniEl("script", { src: "/ok.js", type: "module" }), new MiniEl("p", {}, [new MiniText("b")])]
  );
  if (runPatch(liveS, nextS).ok !== true || liveS.body.children[0] !== liveScript || liveScript.getAttribute("data-ran") !== "1")
    return fail("identical script kept in place without stripping runtime attrs");

  // 3. sameBase: href diff, target diff, absent vs present, data-erga base ignored
  if (sCase([new MiniEl("base", { href: "/a/" })], [new MiniEl("base", { href: "/b/" })]) !== false) return fail("base href diff");
  if (sCase([new MiniEl("base", { href: "/a/", target: "_blank" })], [new MiniEl("base", { href: "/a/" })]) !== false)
    return fail("base target diff");
  if (sCase([new MiniEl("base", { href: "/a/" })], []) !== false) return fail("base removed -> false");
  if (sCase([], [new MiniEl("base", { href: "/a/" })]) !== false) return fail("base added -> false");
  if (
    sCase(
      [new MiniEl("base", { "data-erga": "1", href: "/erga/" }), new MiniEl("base", { href: "/a/", target: "_self" })],
      [new MiniEl("base", { href: "/a/", target: "_self" })]
    ) !== true
  )
    return fail("same base + data-erga base ignored -> true");

  // 4. patchHead: title unchanged (no write), <title> & <script> preserved, reversed stylesheet/meta matching by docPath & meta key (exact DOM identity), non-stylesheet link updates href, head <style> unchanged textContent (no write) & preserveRuntimeStyle=false, meta preserveRuntimeStyle=false, deep importNode
  const iconLink = new MiniEl("link", { rel: "icon", href: "/old.ico" });
  const link2 = new MiniEl("link", { rel: "stylesheet", href: "/b.css?v=1" });
  const link1 = new MiniEl("link", { rel: "stylesheet", href: "/a.css?v=1", media: "print", "data-erga-tag": "k" });
  const headScript = new MiniEl("script", { src: "/h.js" });
  const headStyle = new MiniEl("style", { style: "display:none", media: "screen" }, [new MiniText("body{}")]);
  const metaName = new MiniEl("meta", { name: "author", content: "old-a" });
  const metaProp = new MiniEl("meta", { property: "og:site", content: "old-p" });
  const metaCharset = new MiniEl("meta", { charset: "utf-8", "data-c": "1" });
  const metaEquiv = new MiniEl("meta", { "http-equiv": "x-ua", content: "old", style: "color:red" });
  const metaKeyless = new MiniEl("meta", { content: "plain-old" });
  const titleEl = new MiniEl("title", {}, [new MiniText("KeepTitleEl")]);
  const headDoc = makeMiniDoc(
    [titleEl, headScript, iconLink, link2, link1, headStyle, metaName, metaProp, metaCharset, metaEquiv, metaKeyless],
    [new MiniEl("p", {}, [new MiniText("ok")])]
  );
  // Track title writes, link1 setAttribute calls, headStyle textContent writes, and importNode deep flag
  let titleSets = 0;
  let curTitle = "Same";
  Object.defineProperty(headDoc, "title", {
    get: () => curTitle,
    set: (v: string) => {
      titleSets++;
      curTitle = v;
    },
    configurable: true,
  });
  let headStyleTextSets = 0;
  let headStyleText = "body{}";
  Object.defineProperty(headStyle, "textContent", {
    get: () => headStyleText,
    set: (v: string) => {
      headStyleTextSets++;
      headStyleText = v;
    },
    configurable: true,
  });
  let link1SetCalls = 0;
  const origLink1Set = link1.setAttribute.bind(link1);
  link1.setAttribute = (k: string, v: string) => {
    link1SetCalls++;
    origLink1Set(k, v);
  };
  let importDeeps: boolean[] = [];
  const origImport = headDoc.importNode.bind(headDoc);
  (headDoc as Record<string, unknown>).importNode = (n: MiniNode, deep: boolean) => {
    importDeeps.push(deep);
    return origImport(n);
  };
  const nextHeadDoc = makeMiniDoc(
    [
      new MiniEl("title", {}, [new MiniText("IgnoredTitleEl")]),
      new MiniEl("script", { src: "/h.js" }),
      new MiniEl("link", { rel: "stylesheet", href: "/a.css?v=2", title: "main" }),
      new MiniEl("link", { rel: "stylesheet", href: "/b.css?v=2" }),
      new MiniEl("link", { rel: "icon", href: "/new.ico" }),
      new MiniEl("style", { media: "screen" }, [new MiniText("body{}")]),
      new MiniEl("meta", { "http-equiv": "x-ua", content: "new" }),
      new MiniEl("meta", { charset: "utf-8", "data-c": "2" }),
      new MiniEl("meta", { property: "og:site", content: "new-p" }),
      new MiniEl("meta", { name: "author", content: "new-a" }),
      new MiniEl("meta", { content: "plain-new" }),
      new MiniEl("link", { rel: "canonical", href: "/c" }),
    ],
    [new MiniEl("p", {}, [new MiniText("ok")])],
    "Same"
  );
  if (runPatch(headDoc, nextHeadDoc).ok !== true) return fail("patchHead comprehensive");
  if (titleSets !== 0 || headStyleTextSets !== 0) return fail(`unchanged title/style wrote (${titleSets},${headStyleTextSets})`);
  if (
    !headDoc.head.children.includes(titleEl) ||
    headDoc.head.children.filter((c) => c.localName === "script").length !== 1 ||
    !headDoc.head.children.includes(headScript) ||
    !headDoc.head.children.includes(link1) ||
    !headDoc.head.children.includes(link2) ||
    link1.getAttribute("href") !== "/a.css?v=1" ||
    link1.getAttribute("title") !== "main" ||
    link1.getAttribute("media") !== null ||
    link1.getAttribute("data-erga-tag") !== "k" ||
    link1SetCalls !== 1
  )
    return fail(`stylesheet link1 sync failed (sets=${link1SetCalls}, href=${link1.getAttribute("href")})`);
  if (iconLink.getAttribute("href") !== "/new.ico") return fail("non-stylesheet link href must update");
  if (headStyle.getAttribute("style") !== null) return fail("head style preserveRuntimeStyle=false must strip stale style attr");
  if (
    !headDoc.head.children.includes(metaName) ||
    metaName.getAttribute("content") !== "new-a" ||
    !headDoc.head.children.includes(metaProp) ||
    metaProp.getAttribute("content") !== "new-p" ||
    !headDoc.head.children.includes(metaCharset) ||
    metaCharset.getAttribute("data-c") !== "2" ||
    !headDoc.head.children.includes(metaEquiv) ||
    metaEquiv.getAttribute("content") !== "new" ||
    metaEquiv.getAttribute("style") !== null ||
    metaKeyless.getAttribute("content") !== "plain-new"
  )
    return fail("meta name/property/charset/http-equiv/keyless sync");
  if (importDeeps.length !== 1 || importDeeps[0] !== true) return fail("head importNode must pass deep=true");

  // 5. syncAttrs on documentElement & body (preserveRuntimeStyle=true, data-erga preserved/skipped, data-erga-noedit added & removed, unchanged attr not rewritten)
  const attrLive = makeMiniDoc(
    [],
    [new MiniEl("p", { "data-erga-x": "keep", "data-erga-noedit": "1", id: "p1", class: "same" }), new MiniEl("div", { id: "p2" })]
  );
  attrLive.documentElement.setAttribute("style", "font-size:16px");
  attrLive.documentElement.setAttribute("lang", "en");
  attrLive.body.setAttribute("style", "margin:0");
  attrLive.body.setAttribute("class", "old");
  const pLive = attrLive.body.children[0]!;
  const p2Live = attrLive.body.children[1]!;
  let pClassSets = 0;
  const origPSet = pLive.setAttribute.bind(pLive);
  pLive.setAttribute = (k: string, v: string) => {
    if (k === "class") pClassSets++;
    origPSet(k, v);
  };
  const attrNext = makeMiniDoc(
    [],
    [new MiniEl("p", { "data-erga-y": "skip", id: "p1", class: "same" }), new MiniEl("div", { id: "p2", "data-erga-noedit": "1" })]
  );
  attrNext.documentElement.setAttribute("lang", "fr");
  attrNext.body.setAttribute("class", "new");
  if (runPatch(attrLive, attrNext).ok !== true) return fail("syncAttrs doc/body/element");
  if (
    attrLive.documentElement.getAttribute("style") !== "font-size:16px" ||
    attrLive.documentElement.getAttribute("lang") !== "fr" ||
    attrLive.body.getAttribute("style") !== "margin:0" ||
    attrLive.body.getAttribute("class") !== "new" ||
    pLive.getAttribute("data-erga-x") !== "keep" ||
    pLive.getAttribute("data-erga-y") !== null ||
    pLive.getAttribute("data-erga-noedit") !== null ||
    p2Live.getAttribute("data-erga-noedit") !== "1" ||
    pClassSets !== 0
  )
    return fail("syncAttrs doc/body/data-erga/noedit/unchanged mismatch");

  // 6. preserveNoEdit: whitespace-only empty (keeps children + runtime style), shadowRoot (keeps non-empty), matching static (keep), static attr diff (reload), static extra attr (reload), one-sided noedit (normal patch)
  const neEmptyLive = makeMiniDoc(
    [],
    [new MiniEl("div", { "data-erga-noedit": "", style: "opacity:1", class: "a" }, [new MiniEl("b", {}, [new MiniText("live")])])]
  );
  const neEmptyNext = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "", class: "b" }, [new MiniText("   \n ")])]);
  if (
    runPatch(neEmptyLive, neEmptyNext).ok !== true ||
    neEmptyLive.body.children[0]!.getAttribute("style") !== "opacity:1" ||
    neEmptyLive.body.children[0]!.getAttribute("class") !== "b" ||
    neEmptyLive.body.children[0]!.innerHTML !== "<b>live</b>"
  )
    return fail("noedit whitespace-empty preserves runtime children & style");

  const neShadowEl = new MiniEl("div", { "data-erga-noedit": "", class: "old" }, [new MiniText("shadow-host")]);
  neShadowEl.attachShadow();
  const neShadowLive = makeMiniDoc([], [neShadowEl]);
  const neShadowNext = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "", class: "new" }, [new MiniText("different")])]);
  if (runPatch(neShadowLive, neShadowNext).ok !== true || neShadowEl.getAttribute("class") !== "new")
    return fail("noedit with shadowRoot keeps host even when next non-empty");

  const neMatchEl = new MiniEl("div", { "data-erga-noedit": "", "data-erga-live": "ok", class: "c" }, [new MiniText("same")]);
  const neMatchLive = makeMiniDoc([], [neMatchEl]);
  const neMatchNext = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "", class: "c" }, [new MiniText("same")])]);
  if (runPatch(neMatchLive, neMatchNext).ok !== true || neMatchLive.body.children[0] !== neMatchEl)
    return fail("noedit matching static HTML & attrs keeps element (ignoring data-erga-*)");
  // sameAttrs on live element WITHOUT data-erga-* matching next WITH data-erga-*
  const neNoLiveErga = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "", class: "c" }, [new MiniText("same")])]);
  const neNextHasErga = makeMiniDoc(
    [],
    [new MiniEl("div", { "data-erga-noedit": "", "data-erga-next": "1", class: "c" }, [new MiniText("same")])]
  );
  if (runPatch(neNoLiveErga, neNextHasErga).ok !== true) return fail("sameAttrs ignores data-erga-* on next");

  const neExtraAttrLive = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "", class: "c", extra: "1" }, [new MiniText("same")])]);
  if (runPatch(neExtraAttrLive, neMatchNext).ok !== false) return fail("noedit static extra live attr -> reload");
  const neValDiffNext = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "2", class: "c" }, [new MiniText("same")])]);
  if (runPatch(neMatchLive, neValDiffNext).ok !== false) return fail("noedit static data-erga-noedit value diff -> reload");

  // One-sided data-erga-noedit (only on next or only on live) patches normally instead of reloading!
  const oneSideLive = makeMiniDoc([], [new MiniEl("div", {}, [new MiniText("old")])]);
  const oneSideNext = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "" }, [new MiniText("new")])]);
  if (runPatch(oneSideLive, oneSideNext).ok !== true || oneSideLive.body.children[0]!.innerHTML !== "new")
    return fail("one-sided noedit patches normally");

  // 7. patchChildren: exact node identity on ID reorder, ID same-name tag mismatch, cursor & used skipping, comment ignored, opaque keep vs reload, nested failure bubbling, REPLACE_WHOLE (svg/math unchanged keeps identity, changed replaces with deep import), body <style> preserveRuntimeStyle=false, unchanged text node not rewritten
  const pA = new MiniEl("p", { id: "a" }, [new MiniText("A")]);
  const pB = new MiniEl("p", { id: "b" }, [new MiniText("B")]);
  const pWrongTag = new MiniEl("p", { id: "swap" }, [new MiniText("was-p")]);
  const textSame = new MiniText("stay");
  let textSets = 0;
  let textVal = "stay";
  Object.defineProperty(textSame, "nodeValue", {
    get: () => textVal,
    set: (v: string) => {
      textSets++;
      textVal = v;
    },
    configurable: true,
  });
  const liveCanvas = new MiniEl("canvas", { width: "10", "data-erga-z": "1" });
  const liveSvgSame = new MiniEl("svg", {}, [new MiniEl("rect", { width: "5" })]);
  const liveMathDiff = new MiniEl("math", {}, [new MiniEl("mi", {}, [new MiniText("x")])]);
  const bodyStyle = new MiniEl("style", { style: "color:red" }, [new MiniText("p{color:blue}")]);
  const bodyStyleSame = new MiniEl("style", {}, [new MiniText("a{}")]);
  let bodyStyleSameSets = 0;
  let bodyStyleSameText = "a{}";
  Object.defineProperty(bodyStyleSame, "textContent", {
    get: () => bodyStyleSameText,
    set: (v: string) => {
      bodyStyleSameSets++;
      bodyStyleSameText = v;
    },
    configurable: true,
  });
  const ergaCaret = new MiniEl("erga-caret");
  const extraSpan = new MiniEl("span", {}, [new MiniText("drop")]);

  const kidLive = makeMiniDoc(
    [],
    [pA, pB, pWrongTag, textSame, liveCanvas, liveSvgSame, liveMathDiff, bodyStyle, bodyStyleSame, ergaCaret, extraSpan]
  );
  importDeeps = [];
  const origKidImport = kidLive.importNode.bind(kidLive);
  (kidLive as Record<string, unknown>).importNode = (n: MiniNode, deep: boolean) => {
    importDeeps.push(deep);
    return origKidImport(n);
  };
  const kidNext = makeMiniDoc(
    [],
    [
      new MiniComment("ignore me"),
      new MiniEl("p", { id: "b" }, [new MiniText("B2")]),
      new MiniEl("p", { id: "a" }, [new MiniText("A2")]),
      new MiniEl("div", { id: "swap" }, [new MiniText("now-div")]),
      new MiniText("stay"),
      new MiniEl("canvas", { width: "10" }),
      new MiniEl("svg", {}, [new MiniEl("rect", { width: "5" })]),
      new MiniEl("math", {}, [new MiniEl("mi", {}, [new MiniText("y")])]),
      new MiniEl("style", {}, [new MiniText("p{color:green}")]),
      new MiniEl("style", {}, [new MiniText("a{}")]),
    ]
  );
  if (runPatch(kidLive, kidNext).ok !== true) return fail("patchChildren rich scenario");
  const kids = kidLive.body.childNodes;
  if (kids.some((n) => n.nodeType === 8)) return fail("HTML comment must be ignored");
  if (kids[0] !== pB || kids[1] !== pA) return fail("ID reorder must preserve exact live DOM instances");
  if (kids[2] === pWrongTag || (kids[2] as MiniEl).localName !== "div") return fail("ID tag mismatch must not reuse wrong tag");
  if (kids[3] !== textSame || textSets !== 0) return fail("unchanged text node kept without rewriting nodeValue");
  if (kids[4] !== liveCanvas) return fail("opaque canvas with matching attrs kept in place");
  if (kids[5] !== liveSvgSame) return fail("unchanged svg kept without replaceChild");
  if (kids[6] === liveMathDiff || (kids[6] as MiniEl).outerHTML !== "<math><mi>y</mi></math>") return fail("changed math replaced whole");
  if (
    kids[7] !== bodyStyle ||
    bodyStyle.getAttribute("style") !== null ||
    bodyStyle.textContent !== "p{color:green}" ||
    kids[8] !== bodyStyleSame ||
    bodyStyleSameSets !== 0
  )
    return fail("body style updated in place with preserveRuntimeStyle=false and unchanged style not rewritten");
  if (!kids.includes(ergaCaret) || kids.includes(extraSpan)) return fail("erga-caret preserved and unmatched span removed");
  if (importDeeps.length < 2 || importDeeps.some((d) => d !== true)) return fail("importNode in patchChildren must pass deep=true");

  // Nested failure bubbles out of patchChildren
  const nestLive = makeMiniDoc([], [new MiniEl("section", {}, [new MiniEl("video", { src: "/a.mp4" })])]);
  const nestNext = makeMiniDoc([], [new MiniEl("section", {}, [new MiniEl("video", { src: "/b.mp4" })])]);
  if (runPatch(nestLive, nestNext).ok !== false) return fail("nested opaque video attr diff must bubble false");

  // Positional matching skips used id-matched element & advances cursor across two plain <p>s
  const posP1 = new MiniEl("p", {}, [new MiniText("one")]);
  const posId = new MiniEl("p", { id: "keep" }, [new MiniText("mid")]);
  const posP2 = new MiniEl("p", {}, [new MiniText("two")]);
  const posLive = makeMiniDoc([], [posP1, posId, posP2]);
  const posNext = makeMiniDoc(
    [],
    [
      new MiniEl("p", { id: "keep" }, [new MiniText("mid2")]),
      new MiniEl("p", {}, [new MiniText("one2")]),
      new MiniEl("p", {}, [new MiniText("two2")]),
    ]
  );
  if (
    runPatch(posLive, posNext).ok !== true ||
    posLive.body.children[0] !== posId ||
    posLive.body.children[1] !== posP1 ||
    posLive.body.children[2] !== posP2
  )
    return fail("positional match skips used id-matched node and advances cursor");

  return null;
}
