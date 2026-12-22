// Helpers of the steady journeys (steady.e2e.ts): the agent's box and its scripted run, and files dropped or pasted
// on a page of a document that the server keeps.
import { dragTo } from "../helpers/drops";
import { DISK_MS, editor, F, type Editor } from "../helpers/editor";
import { agentClosed, expect, settle, until, type Server, type Tab } from "../helpers/fixtures";
import { idOf, runTool } from "../helpers/tools";
import { PING, PONG } from "../../../contracts/room/socket";
import type { Page } from "playwright-core";

/** The agent's box: what it holds, whether the panel is open, and how many messages went. */
export const agentBox = (ed: Editor) =>
  ed.eval<{ text: string; open: boolean; sent: number }>(
    `({ text: document.getElementById("agent-input").value, open: document.body.classList.contains("agent-open"), sent: document.querySelectorAll(".msg-user").length })`
  );

/** The selector of the "Fix with agent" button of the alert whose title matches (a title has no selector of its own). */
export const fixButton = (ed: Editor, title: RegExp) =>
  ed.eval<string>(
    `(() => { const a = [...document.querySelectorAll("#alerts .alert")].find((a) => ${title}.test(a.querySelector(".alert-title").textContent)); return '#alerts .alert[data-key="' + CSS.escape(a.dataset.key) + '"] [data-action="fix"]'; })()`
  );

/**
 * The page's frame has stopped moving in the tab: it slides over as the agent's panel opens or closes, and a click
 * aimed while it moves lands on the panel.
 */
export const pageStill = async (ed: Editor) => {
  // (Two frames: a slide that a change of class starts has started.)
  await settle(ed.page);
  await until(
    () =>
      ed.eval<boolean>(
        `(() => { const f = document.getElementById("frame"); return !document.getAnimations().some((a) => a.playState == "running" && a.effect?.target?.contains(f)); })()`
      ),
    5000,
    "the page is still"
  );
};

/**
 * Has the person's agent play `steps` (the scripted model, agents/script-model.ts): a message typed in its box, sent with
 * Enter. The person presses in the box first, when the keys are elsewhere (ed.openAgent).
 */
export async function agentPlays(ed: Editor, steps: object[]) {
  if (!(await ed.agentHasKeys())) await ed.openAgent();
  await ed.page.keyboard.insertText(`Edit @script ${JSON.stringify(steps)}`);
  await ed.page.keyboard.press("Enter");
}

/** The note on the page while someone holds the lock for source edits, or "". */
/**
 * The page loads again, and the old page still shows over the new one, which is up and has the keys: the viewer hears
 * that the new page shows its view (erga-placed) only when the test calls what this returns. On a busy machine that
 * moment lasted a second: in the live check agent-writes (2026-12-10), ada clicked in it in 3 of 3 failures ("ada's
 * fifth word did not reach the document"), and in none of 3 passes.
 */
export async function oldPageShows(ed: Editor) {
  await ed.eval(`{
    const data = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data");
    window.__placed = { data, held: [] };
    Object.defineProperty(MessageEvent.prototype, "data", {
      configurable: true,
      get() {
        const d = data.get.call(this);
        if (d?.type != "erga-placed") return d;
        if (!window.__placed.held.includes(this)) window.__placed.held.push(this);
        return null;
      },
    });
  }`);
  await ed.frame(`ergaFrame.page.render()`);
  await until(() => ed.eval<boolean>(`window.__placed.held.length > 0`), 5000, "the new page is up, with its view");
  expect(await ed.eval<number>(`document.querySelectorAll("iframe").length`), "the old page still shows").toBe(2);
  // (Before its editor's script: also down in the room at the bottom that the editor keeps.)
  const ys = await Promise.all(
    ed.page
      .frames()
      .filter((f) => f.parentFrame())
      .map((f) => f.evaluate(() => scrollY))
  );
  expect(new Set(ys).size, `the new page shows the old one's view: ${ys}`).toBe(1);
  return async () => {
    await ed.eval(`{
      const { data, held } = window.__placed;
      Object.defineProperty(MessageEvent.prototype, "data", data);
      for (const e of held) window.dispatchEvent(new MessageEvent("message", { data: e.data, origin: e.origin, source: e.source }));
    }`);
    await ed.loaded();
  };
}

export const lockNote = (ed: Editor) => ed.frame<string>(`${F}.querySelector("erga-note")?.shadowRoot?.textContent ?? ""`);

const DROP_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Launch notes</title></head>
<body>
  <h1>Launch notes</h1>
  <p class="lede">Build <em>cool</em> things and ship them.</p>
  <p class="empty"><br></p>
  <p class="tail">We came down before the rain.</p>
</body>
</html>
`;

/** A page with no text that the editor can edit: a drawing. */
export const DRAWN_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Harbor traffic</title><style>html, body { margin: 0; height: 100%; background: #0f1b2a; } svg { display: block; width: 100%; height: 100%; }</style></head>
<body>
<svg viewBox="0 0 1280 800"><text x="96" y="150" font-size="44" fill="#dbe7f5">Harbor traffic</text><rect x="110" y="520" width="70" height="140" rx="6" fill="#3b82c4"></rect><rect x="210" y="470" width="70" height="190" rx="6" fill="#3b82c4"></rect></svg>
</body>
</html>
`;

/**
 * A new project of DEV_LOGIN's that the server keeps (as on a deployment: a document on disk takes only text files),
 * with DROP_PAGE as its page blog/post and `files`, open in the editor at that page, in the test's tab.
 */
export async function openDropPage(tab: Tab, server: Server, files: Record<string, string> = {}) {
  const at = (await fetch(`${server.root}/new?kind=project`, { redirect: "manual" })).headers.get("location")!.replace(/[?&]edit$/, "");
  const address = new URL(at, server.root).pathname;
  const id = await idOf(`${server.root}${address}`);
  for (const [path, body] of Object.entries({ "index.html": DROP_PAGE, "blog/post.html": DROP_PAGE, ...files }))
    expect((await fetch(`${server.root}/d/${id}/api/files/${path}`, { method: "PUT", body })).status).toBe(200);
  // Someone who keeps the agent pane closed, and the editor's check that the page shows its HTML (as openEditor).
  await agentClosed(tab.page);
  await tab.page.addInitScript(() => {
    if (window.top == window) (window as unknown as { __ergaCheck: boolean }).__ergaCheck = true;
  });
  tab.strict = true;
  await tab.page.goto(`${server.root}${address}/blog/post?edit`);
  const ed = editor(tab.page, { address: `${server.root}${address}`, dir: "", file: "" });
  await ed.loaded();
  await settle(tab.page);
  return {
    ed,
    id,
    /** The document's address on the server. */
    address,
    /** The document's files, by their paths. */
    files: async () =>
      ((await runTool(server.root, "ls", { document: id })).result as { entries: { path: string; type: string }[] }).entries
        .filter((e) => e.type != "folder")
        .map((e) => e.path),
  };
}

type Made = { name: string; type: string; png?: boolean };
/** Makes the files in the page's frame, in a DataTransfer (`dt`). */
const make = (files: Made[]) => `
    const png = () => { const c = document.createElement("canvas"); c.width = 40; c.height = 30; const g = c.getContext("2d"); g.fillStyle = "#3a6ff0"; g.fillRect(0, 0, 40, 30); return new Promise((r) => c.toBlob(r, "image/png")); };
    const dt = new DataTransfer();
    for (const f of ${JSON.stringify(files)}) dt.items.add(new File([f.png ? await png() : "some notes"], f.name, { type: f.type }));`;

/** A PNG image, for a paste. */
export const png = (name: string): Made[] => [{ name, type: "image/png", png: true }];

/**
 * The editor takes a drop: it's on the page, which isn't loading again (an edit the editor can't patch in makes the
 * page afresh, a moment after it shows in the text). A person can't drop sooner.
 */
export const takesDrop = (ed: Editor) =>
  until(
    () => ed.frame<boolean>(`!!window.ergaFrame?.page && !ergaFrame.reloading && !ergaFrame.page.rendering`),
    10_000,
    "the editor takes a drop"
  );

/**
 * A point of the page (its frame's coordinates): boundary `i` of the first text of `selector` (0: before its first
 * character; an element with no text: at its start), in the middle of its line, or near the top or bottom of the
 * element (`half`). The element comes into view, as for a person who drags there.
 */
const pointAt = (ed: Editor, selector: string, i: number, half?: "top" | "bottom") =>
  ed.frame<{ x: number; y: number }>(`(() => {
    const el = ${F}.querySelector(${JSON.stringify(selector)}), t = ${F}.createTreeWalker(el, 4).nextNode();
    el.scrollIntoView({ block: "center" });
    const rg = ${F}.createRange(), first = ${i} == 0;
    if (t) { rg.setStart(t, first ? 0 : ${i} - 1); rg.setEnd(t, first ? 1 : ${i}); } else rg.selectNodeContents(el);
    const r = t ? rg.getBoundingClientRect() : el.getBoundingClientRect(), x = first ? r.left + 1 : r.right - 1, box = el.getBoundingClientRect();
    return { x, y: ${JSON.stringify(half ?? "")} == "top" ? box.top + 3 : ${JSON.stringify(half ?? "")} == "bottom" ? box.bottom - 3 : r.top + r.height / 2 };
  })()`);

/** The sign that shows where dragged files will land: its parts, each with its text. */
export const dropSign = (ed: Editor) =>
  ed.frame<string[]>(
    `[...(${F}.querySelector("erga-drop")?.shadowRoot?.querySelectorAll(".c > *") ?? [])].map((e) => (e.className + " " + e.textContent).trim())`
  );

/**
 * Drags `files` (paths on this machine) from the computer over the page, as the browser does it (a real drag: the
 * browser itself makes the events, and tells the page only the files' kinds until the drop), to the point of `selector`
 * that `pointAt` names. Answers the sign the page shows there, and `drop`, which lets them go.
 */
export const drag = async (ed: Editor, selector: string, i: number, files: string[], half?: "top" | "bottom") => {
  await takesDrop(ed);
  const at = await pointAt(ed, selector, i, half);
  const over = await dragTo(ed.page, at, files);
  return { sign: await dropSign(ed), drop: over.drop };
};
/** Drags the files to the point, and drops them. */
export const drop = async (ed: Editor, selector: string, i: number, files: string[], half?: "top" | "bottom") =>
  (await drag(ed, selector, i, files, half)).drop();

/** Pastes files made in the page's frame (a clipboard with files only, as a screenshot is) where the caret is. */
export const pasteFiles = async (ed: Editor, files: Made[]) => {
  await takesDrop(ed);
  return ed.frame(`(async () => {${make(files)}
    ${F}.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    return true;
  })()`);
};

/** The files on their way, as the page shows them on their elements: each placeholder and badge, with its text. */
export const pendingParts = (ed: Editor) =>
  ed.frame<string[]>(
    `[...(${F}.querySelector("erga-pending")?.shadowRoot?.querySelectorAll(".c > *:not([hidden])") ?? [])].map((e) => (e.className + " " + e.textContent).trim())`
  );
/** Clicks a button of a file's badge on the page (its action: "cancel", "remove", "raise", "retry"), scrolled into view. */
export const clickBadge = async (ed: Editor, action: string) => {
  const at = await ed.frame<{ x: number; y: number }>(
    `(() => { const b = ${F}.querySelector("erga-pending").shadowRoot.querySelector('[data-action="${action}"]'); b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
  );
  const frame = await ed.page.evaluate(() => {
    const r = document.getElementById("frame")!.getBoundingClientRect();
    return { x: r.left, y: r.top };
  });
  await ed.page.mouse.click(frame.x + at.x, frame.y + at.y);
};

/** The images on the page: their src as written, whether each has loaded, and the size each has on the page. */
export const images = (ed: Editor) =>
  ed.frame<{ src: string; alt: string; loaded: boolean; size: string }[]>(
    `[...${F}.querySelectorAll("body img")].map((i) => ({ src: i.getAttribute("src"), alt: i.alt, loaded: i.complete && i.naturalWidth > 0, size: Math.round(i.getBoundingClientRect().width) + "x" + Math.round(i.getBoundingClientRect().height) }))`
  );

/**
 * How long a drop or paste may take to go in: an upload, and, if the page loads again meanwhile (an edit the editor
 * can't patch in), the wait for the room to have its edits and the page that comes.
 */
export const UPLOAD = { timeout: 10_000 };

/** An image in a line of text, as the source has it: no wider than the text, with its size (a dragged PNG's: onDisk). */
export const IMG = (path: string) =>
  `<img style="max-width: 100%; height: auto" src="${path}" width="200" height="150" alt="${path.slice(path.lastIndexOf("/") + 1)}">`;
/** An image dropped between blocks, as the source has it: centred, a paragraph of its own. */
export const CENTRED = (path: string) => `<p style="text-align: center">${IMG(path)}</p>`;

/**
 * Checks that selecting inside `data-erga-noedit` (block `<figure><span>` and inline `<span>`) after real text never
 * shows the style bar, link bar, slash menu, or comment composer, while preserving the browser selection and letting
 * real text show the bar again.
 */
export async function checkNoEditControls(ed: Editor) {
  const fmtHidden = () => ed.controls<boolean>(`C.getElementById("fmt").hidden`);
  const styleBar = () => ed.controls<boolean>(`!C.getElementById("fmt").hidden && !C.getElementById("style").hidden`);
  const linkBar = () => ed.controls<boolean>(`!C.getElementById("fmt").hidden && !C.getElementById("link").hidden`);
  const slashOpen = () => ed.frame<boolean>(`!${F}.querySelector("erga-slash")?.shadowRoot?.getElementById("menu")?.hidden`);
  const domSel = () => ed.frame<string>(`String(${F}.getSelection())`);
  const frame = () => ed.frame(`new Promise((r) => requestAnimationFrame(() => r(true)))`);
  /** Double-clicks the first word of `selector` (real mouse selection, faster than an 8-step drag). */
  const dbl = async (selector: string) => {
    await ed.frame(`${F}.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "center" })`);
    const at = await ed.charAt(selector, 1);
    await ed.click(at.x, at.y, { clickCount: 2 });
  };

  // 1. Select real text -> style bar shows; drag inside block data-erga-noedit -> bar hides, browser selection stays.
  await dbl("#target");
  await expect.poll(styleBar).toBe(true);
  await ed.selectChars(".diagram span", 7);
  await expect.poll(domSel).toBe("Diagram");
  await frame();
  expect(await fmtHidden(), "style bar stays hidden on block data-erga-noedit").toBe(true);
  expect(await domSel(), "browser selection stays for copying").toBe("Diagram");
  expect(await ed.frame<boolean>(`ergaFrame.page.state.selection.main.empty`), "editor model selection collapsed").toBe(true);

  // 2. Comment shortcut (⌘⌥M) with data-erga-noedit selected does not comment on stale text.
  await ed.press("ControlOrMeta+Alt+m");
  await frame();
  expect(await ed.comments<number>(`C.querySelectorAll(".card.th").length`)).toBe(0);

  // 3. Inline data-erga-noedit inside an editable paragraph gets no style bar either.
  await dbl(".count");
  await expect.poll(domSel).toBe("42");
  await frame();
  expect(await fmtHidden(), "style bar stays hidden on inline data-erga-noedit").toBe(true);

  // 4. Link bar hides when selection moves from a link into data-erga-noedit.
  const inLink = await ed.charAt("#linked a", 2);
  await ed.click(inLink.x, inLink.y);
  await expect.poll(linkBar).toBe(true);
  await dbl(".diagram span");
  await expect.poll(domSel).toBe("Diagram");
  await frame();
  expect(await fmtHidden(), "link bar hides on data-erga-noedit").toBe(true);

  // 5. Slash menu closes when selection moves from "/" into data-erga-noedit.
  await ed.clickEnd("#linked");
  await ed.press("Enter");
  await ed.type("/");
  await expect.poll(slashOpen).toBe(true);
  await dbl(".diagram span");
  await expect.poll(domSel).toBe("Diagram");
  await frame();
  expect(await slashOpen(), "slash menu closes on data-erga-noedit").toBe(false);

  // 6. Real text still gets the style bar afterwards.
  await dbl("#target");
  await expect.poll(styleBar).toBe(true);
}

/**
 * Checks Pete's three-part editor-file coherence law in a real browser on a scripted mock row with script-toggled
 * `hidden` attributes + an outside whole-file save:
 *   (1) Immediate: typing, emptying a semantic inline element, ⌘Z undo, and ⌘⇧Z redo update the DOM in the same frame.
 *   (2) Correct: once settled, live DOM matches an independent DOMParser render of the saved bytes on disk.
 *   (3) No flash: MutationObserver records 0 element replacements, live element references stay identical, and
 *       script-toggled `hidden = false` survives empty -> undo -> redo -> outside disk save without reloading.
 */
export async function checkUndoCoherenceAndNoFlash(ed: Editor) {
  const loaded = await ed.frame<number>(`performance.timeOrigin`);
  const mockHtml = `<div class="e-who" id="mock-who"><span data-org-title="named">Everyone in example.com</span><small data-link-sub="signin-org">Sign in</small><small data-link-sub="pub-edit" hidden>Edit rule</small></div>`;
  ed.write(ed.disk().replace("<p>The last one.</p>", `<p>The last one.</p>${mockHtml}`));
  await expect.poll(() => ed.frame<boolean>(`!!${F}.getElementById("mock-who")`), { timeout: DISK_MS }).toBe(true);

  // Script reveals pub-edit and hides signin-org (exact link-sharing mock pattern), then watch DOM mutations & same-frame timing.
  await ed.frame(`(() => {
    const who = ${F}.getElementById("mock-who");
    const signIn = who.querySelector('[data-link-sub="signin-org"]');
    const pub = who.querySelector('[data-link-sub="pub-edit"]');
    signIn.hidden = true;
    pub.hidden = false;
    window.__coh = { pub, named: who.querySelector('[data-org-title="named"]'), elReplacements: 0, sameFrame: [], pending: null };
    const mo = new MutationObserver((recs) => {
      for (const r of recs) {
        for (const n of [...r.addedNodes, ...r.removedNodes]) {
          if (n.nodeType === 1) window.__coh.elReplacements++;
        }
      }
      const p = window.__coh.pending;
      if (p && pub.textContent !== p.before) {
        window.__coh.pending = null;
        const ms = p.t0 == null ? 0 : performance.now() - p.t0;
        window.__coh.sameFrame.push({ label: p.label, ms, inSameFrame: !p.framePassed });
      }
    });
    mo.observe(who, { childList: true, subtree: true, characterData: true });
    ${F}.addEventListener("keydown", (e) => {
      const p = window.__coh.pending;
      if (!p || p.t0 != null) return;
      if (e.key === "Meta" || e.key === "Control" || e.key === "Shift" || e.key === "Alt") return;
      p.t0 = performance.now();
      requestAnimationFrame(() => { p.framePassed = true; });
    }, true);
    window.__cohArm = (label) => {
      window.__coh.pending = { label, before: pub.textContent, t0: null, framePassed: false };
    };
    return true;
  })()`);

  // Select all text inside pub-edit, type "e", separate undo group, Backspace (empties pub-edit), Undo, Redo, Undo.
  const selectPub = () =>
    ed.frame(`(() => {
      const pub = ${F}.querySelector('#mock-who [data-link-sub="pub-edit"]');
      const t = pub.firstChild;
      ${F}.getSelection().setBaseAndExtent(t, 0, t, t.nodeValue.length);
      return true;
    })()`);
  const at = await ed.charAt('#mock-who [data-link-sub="pub-edit"]', 1);
  await ed.click(at.x, at.y);
  await selectPub();
  await ed.frame(`window.__cohArm("type-e")`);
  await ed.press("e");
  await expect.poll(() => ed.textOf('#mock-who [data-link-sub="pub-edit"]')).toBe("e");

  // Break undo grouping via selection move, then Backspace to empty pub-edit.
  await ed.press("ArrowLeft");
  await ed.press("ArrowRight");
  await ed.frame(`window.__cohArm("empty")`);
  await ed.press("Backspace");
  await expect.poll(() => ed.textOf('#mock-who [data-link-sub="pub-edit"]')).toBe("");

  // Undo restores "e", Redo empties again, Undo restores "e" — all in-frame with zero element replacements.
  const feedback = () =>
    ed.frame(`({
      marked: [...(CSS.highlights.get("erga-undo") ?? [])].map(r => r.toString()),
      said: window.__said
    })`);
  await ed.frame(`{
    window.__said = [];
    const live = document.querySelector('erga-undo-status[role="status"]');
    new MutationObserver(() => {
      if (live.textContent) window.__said.push(live.textContent);
    }).observe(live, {childList: true, subtree: true, characterData: true});
  }`);
  await ed.frame(`window.__cohArm("undo-1")`);
  await ed.press("ControlOrMeta+z");
  await expect.poll(() => ed.textOf('#mock-who [data-link-sub="pub-edit"]')).toBe("e");

  expect(await feedback()).toEqual({ marked: ["e"], said: ["Undo. Restored “e”."] });
  // The text reaches the accessibility tree exactly once, outside the editable manuscript.
  const frame = ed.page.frames().find((f) => f !== ed.page.mainFrame() && /[?&]erga-edit/.test(f.url()))!;
  const cdp = await ed.page.context().newCDPSession(frame);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  await cdp.detach();
  const speech = nodes.filter((n) => !n.ignored && n.role?.value === "StaticText" && n.name?.value === "Undo. Restored “e”.");
  expect(speech).toHaveLength(1);
  expect(nodes.find((n) => n.nodeId === speech[0].parentId)?.role?.value).toBe("status");
  await ed.frame(`window.__cohArm("redo")`);
  await ed.press("ControlOrMeta+Shift+z");
  await expect.poll(() => ed.textOf('#mock-who [data-link-sub="pub-edit"]')).toBe("");

  expect(await feedback()).toEqual({ marked: [], said: ["Undo. Restored “e”."] });
  await ed.frame(`window.__cohArm("undo-2")`);
  await ed.press("ControlOrMeta+z");
  await expect.poll(() => ed.textOf('#mock-who [data-link-sub="pub-edit"]')).toBe("e");

  // Wait for disk to settle with "e", then apply an outside whole-file disk save to another block.
  await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toContain(`<small data-link-sub="pub-edit" hidden>e</small>`);
  ed.write(ed.disk().replace("<p>The last one.</p>", "<p>The last one, merged.</p>"));
  await expect.poll(() => ed.frame<string>(`${F}.body.textContent`), { timeout: DISK_MS }).toContain("The last one, merged.");

  // Undo one more time (back to "Edit rule") after the outside file save: must save to disk & keep the merged disk edit!
  await ed.frame(`window.__cohArm("undo-after-disk")`);
  await ed.press("ControlOrMeta+z");
  await expect.poll(() => ed.textOf('#mock-who [data-link-sub="pub-edit"]')).toBe("Edit rule");
  expect(await feedback()).toEqual({
    marked: ["Edit rule"],
    said: ["Undo. Restored “e”.", "Undo. Restored “e”.", "Undo. Restored “Edit rule”."],
  });
  await expect.poll(() => ed.disk(), { timeout: DISK_MS }).toContain(`<small data-link-sub="pub-edit" hidden>Edit rule</small>`);
  expect(ed.disk()).toContain("<p>The last one, merged.</p>");

  expect(ed.disk()).not.toContain("erga-undo");

  // Verify (1) Immediate, (2) Correct (independent DOMParser render of saved bytes), and (3) No flash!
  const diskHtml = ed.disk();
  const report = await ed.frame<{
    samePub: boolean;
    sameNamed: boolean;
    pubHidden: boolean;
    elReplacements: number;
    reloaded: boolean;
    sameFrame: { label: string; ms: number; inSameFrame: boolean }[];
    liveSummary: string[];
    freshSummary: string[];
  }>(`((saved, prevOrigin) => {
    const who = ${F}.getElementById("mock-who");
    const pub = who.querySelector('[data-link-sub="pub-edit"]');
    const named = who.querySelector('[data-org-title="named"]');
    const fresh = new DOMParser().parseFromString(saved, "text/html").getElementById("mock-who");
    const summarize = (el) => [...el.children].map((c) => c.localName + ":" + (c.getAttribute("data-org-title") || c.getAttribute("data-link-sub") || "") + "=" + c.textContent);
    return {
      samePub: pub === window.__coh.pub,
      sameNamed: named === window.__coh.named,
      pubHidden: pub.hidden,
      elReplacements: window.__coh.elReplacements,
      reloaded: performance.timeOrigin !== prevOrigin,
      sameFrame: window.__coh.sameFrame,
      liveSummary: summarize(who),
      freshSummary: summarize(fresh),
    };
  })(${JSON.stringify(diskHtml)}, ${loaded})`);

  expect(report.reloaded, "settled without reloading").toBe(false);
  expect(report.elReplacements, "zero element replacements (no flash)").toBe(0);
  expect(report.samePub, "pub-edit element node preserved").toBe(true);
  expect(report.sameNamed, "org-title element node preserved").toBe(true);
  expect(report.pubHidden, "script-toggled hidden=false preserved").toBe(false);
  expect(report.liveSummary, "live DOM equals independent fresh render of saved bytes").toEqual(report.freshSummary);
  expect(report.sameFrame.length, "observed immediate DOM mutation for every edit/undo/redo").toBe(6);
  for (const s of report.sameFrame) {
    expect(s.inSameFrame, `${s.label} updated DOM in the same frame (${s.ms.toFixed(1)}ms)`).toBe(true);
  }
}

/**
 * The room's socket as it is while the document's Durable Object is busy (a long version cut, live on 2026-12-15): the
 * host still answers PING (Cloudflare's auto-response), and nothing else comes until `speak`; what the tab sends goes on.
 */
export async function quietRoom(page: Page) {
  let quiet = false;
  const queued: (() => void)[] = [];
  await page.routeWebSocket(/\/api\/room\b/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => (quiet && m == PING ? ws.send(PONG) : server.send(m)));
    server.onMessage((m) => (quiet ? queued.push(() => ws.send(m)) : ws.send(m)));
  });
  return {
    quiet: () => void (quiet = true),
    speak: () => {
      quiet = false;
      for (const send of queued.splice(0)) send();
    },
  };
}
