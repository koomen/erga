// The viewer, live (server/pages/viewer.ts): the document's page shows each change while it's open, whoever makes it
// (an editor, their agent, an agent over the API). The page listens on the document's own socket as a watcher
// (<base>/api/room?watch=view: it never joins the room), which says the version viewers see now as it opens and as it
// changes (document/api/view.ts, at most every 2 s). Unrelated pages and runtime-fetched data skip quietly; active-page
// text, DOM, and styles patch in place without reloading or showing a writer banner; only script/unpatchable changes
// reload the frame (ergaFrames.reload: the old page shows until the new one has the same view). Not while the editor is
// open in this page, nor in a hidden tab: it catches up when it shows, diffing per-file digests on reconnect so sibling
// edits still skip cleanly.
//
// Trap: an address that differs from the frame's only by its hash loads nothing: the browser moves the page to the
// hash. Someone who can edit has no version in the files' address, so the version goes in the query too (?erga-v).

import { decodeFromPage } from "../../contracts/page/messages";
import { live } from "../live/client";
import { liveSocket } from "../live/socket";
import { DELETED_NOTE } from "../../contracts/room/socket";
import { normalizePagePath } from "../../shared/browser/live-scope";
import { normalizePageProblem, releaseFile } from "../../shared/browser/page-problems";
import { showDocumentTitle } from "./nav";
import { showStart, showStep, type ShowEffect, type ShowEvent } from "./show-state";
import { DONE_MS, QUIET_MS, writerName, writerStep, writerText, type WriterEvent, type WriterPhase } from "../common/writer-phase";

const OWN = new URL(".", import.meta.url).href;

export function viewerLive(base: string): void {
  // (The version is in a meta, not an argument: the page's build is its scripts, server/live.ts.)
  const ver = document.querySelector<HTMLMetaElement>('meta[name="erga-ver"]')!.content;
  const currentPage = () => normalizePagePath(document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content);
  let state = showStart(ver),
    asks = 0,
    timer: ReturnType<typeof setTimeout> | undefined;
  // (erga-commenting: a commenter's page shows each change in place itself, client/viewer/comment.ts.)
  const editing = () => document.body.classList.contains("erga-editing") || document.body.classList.contains("erga-commenting");
  const pagesMeta = () => document.querySelector<HTMLMetaElement>('meta[name="erga-pages"]');
  const env = () => ({ now: Date.now(), hidden: document.hidden, editing: editing(), page: currentPage(), pages: !!pagesMeta() });
  /** One event into the state (./show-state.ts), and its effects done. */
  function step(e: ShowEvent) {
    const next = showStep(state, e);
    state = next.state;
    for (const f of next.effects) effect(f);
  }
  const fileAnswer = (r: unknown) => (r === "skip" || r === "restyled" ? r : null);
  function effect(f: ShowEffect) {
    if (f.do == "forget") return void ergaFrames.invalidateVer?.();
    clearTimeout(timer);
    if (f.do == "wait") {
      timer = setTimeout(() => step({ type: "show", env: env() }), f.ms);
      return;
    }
    if (f.do == "reload") {
      if (f.by) writer({ type: "change", by: writerName(f.by.slice(0, 200)) });
      return ergaFrames.reload("?erga-v=" + f.ver);
    }
    const files = pagesMeta()!.content;
    const answered = (reload: boolean) => step({ type: "answer", n: f.n, nav: f.nav, by: f.by, reload, env: env() });
    if (f.do == "check") {
      void askFrame({ type: "erga-files", paths: f.paths, files }, "erga-files-done", fileAnswer).then((r) => answered(r == "reload"));
      return;
    }
    // This page changed (with files of its own, maybe): patch its HTML in place, and check the files.
    void Promise.all([
      askFrame({ type: "erga-patch", page: f.page, files }, "erga-patch-done", (r) => (r === "patched" ? r : null)),
      f.assets.length
        ? askFrame({ type: "erga-files", paths: f.assets, files }, "erga-files-done", fileAnswer)
        : Promise.resolve<"skip">("skip"),
    ]).then(([patched, checked]) => answered(patched == "reload" || checked == "reload"));
  }
  /** Sends a request to the frame and waits for its matching response (fallback `"reload"` on timeout). */
  function askFrame<R extends string>(
    msg: Record<string, unknown>,
    replyType: string,
    valid: (r: unknown) => R | null
  ): Promise<R | "reload"> {
    const id = ++asks;
    return new Promise((resolve) => {
      const done = (result: R | "reload") => {
        removeEventListener("message", heard);
        clearTimeout(late);
        resolve(result);
      };
      const heard = (e: MessageEvent) => {
        if (!ergaFrames.from(e)) return;
        const m = decodeFromPage(e.data);
        if (!m || (m.type != "erga-files-done" && m.type != "erga-patch-done") || m.type != replyType || m.id !== id) return;
        done(valid(m.result) ?? "reload");
      };
      const late = setTimeout(() => done("reload"), 3000);
      addEventListener("message", heard);
      ergaFrames.send({ ...msg, id });
    });
  }
  document.addEventListener("visibilitychange", () => step({ type: "show", env: env() }));
  // In-frame navigation loaded a fresh page from the server: drop pending paths from the previous page.
  const queuedProblems: string[] = [];
  addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (!m) return;
    if (m.type == "erga-nav") return step({ type: "nav" });
    if (m.type == "erga-problem" && !editing()) {
      const pagesUrl = document.querySelector<HTMLMetaElement>('meta[name="erga-pages"]')?.content ?? "";
      // One of Erga's release files didn't load (the editor's, into the page), the page says: Erga's, never reported as the
      // page's. The tab asks for the file itself: the page's word alone never reloads it (live.ts's pageMissed).
      const p = m.problem;
      const erga = p.kind == "resource" ? releaseFile(p.url, new URL(pagesUrl, location.href).origin, m.base) : null;
      if (erga) return live((l) => l.pageMissed(`the page's editor file ${erga} didn't load`, erga));
      const norm = normalizePageProblem(m.problem, m.base, pagesUrl, currentPage(), OWN);
      if (!norm) return;
      const frame = JSON.stringify({ type: "problem", ...norm });
      if (!sock.send(frame) && queuedProblems.length < 10) queuedProblems.push(frame);
    }
  });
  // Who writes (shown only when a hard reload is required): a small pill at the top, then "Updated now", then gone.
  let writing: WriterPhase = { at: "none" };
  function writer(e: WriterEvent) {
    const next = writerStep(writing, e);
    writing = next.phase;
    for (const f of next.effects) setTimeout(() => writer({ type: f.wait, n: f.n }), f.wait == "quiet" ? QUIET_MS : DONE_MS);
    let pill = document.getElementById("erga-writer");
    const text = writerText(writing);
    if (!pill && text) {
      pill = Object.assign(document.createElement("p"), { id: "erga-writer" });
      pill.setAttribute("role", "status");
      document.body.append(pill);
    }
    if (!pill) return;
    pill.hidden = !text;
    pill.textContent = text ?? "";
    pill.classList.toggle("on", writing.at == "writing");
  }
  const sock = liveSocket({
    name: "view",
    path: base + "/api/room?watch=view",
    // A deleted document, or one no longer theirs to open, never comes back.
    rules: { final: { 4404: "deleted", 4403: "unshared" } },
    ping: true,
    up(ws) {
      for (const frame of queuedProblems.splice(0)) {
        try {
          ws.send(frame);
        } catch {
          /* closing */
        }
      }
    },
    ended: (why) => {
      void ergaFrames.clearDocCache?.();
      return why == "deleted" ? DELETED_NOTE : "This document is no longer shared with you.";
    },
    message(e) {
      if (typeof e.data != "string") return;
      try {
        const m = JSON.parse(e.data) as {
          type?: string;
          name?: { title: string; titleSet: boolean };
          ver?: string;
          by?: unknown;
          paths?: unknown;
          digests?: unknown;
        };
        if ((m.type == "name" || m.type == "view") && m.name) showDocumentTitle(m.name);
        if (m.type == "view" && m.ver) step({ type: "view", ver: m.ver, by: m.by, paths: m.paths, digests: m.digests, env: env() });
      } catch {
        /* not ours */
      }
    },
  });
  // While editing or commenting, the editor's own socket keeps the page live: close ?watch=view and reopen it on exit.
  let active = false;
  function sync() {
    const want = !editing();
    if (want == active) return;
    active = want;
    if (want) sock.start();
    else sock.stop();
  }
  new MutationObserver(sync).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  sync();
}
