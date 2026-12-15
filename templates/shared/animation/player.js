// player.js: plays an animation page (templates/animation). Import it from the page:
//
//   <script type="module" src="/erga/animation/player.js"></script>
//
// Every Erga server gives this file out at that address. The page's stage (the element with the class "stage") holds
// the things, and each thing its keys (index.html of the template says how they are written). This script makes one
// Web Animation for each property of a thing that has a key (motion.js), fits the stage in the window, and shows the
// controls: play and pause (Space too, and a reader's click on the stage), the playhead to drag, the time, and loop.
// A reader sees the controls at first. While it plays they go away, two seconds after the page opened or the pointer
// last moved; on a stage with data-controls="hidden" they are away from the start, until the pointer moves. A pause
// is in the address (#t=1.20). It plays when the page opens; it opens paused for a reader who asked for less motion,
// and at a moment that the address names (#t=1.2), then or later. When the page changes (an agent's edit), it makes
// the animations again and stays at its moment.
// window.ergaAnimation.time is its moment, in seconds.
// With Erga's pencil it loads a person's hands (editor.js): select, move, the timeline. The page uses no text editor:
// its things change through its own edits (api.js).

import { button, icons } from "../controls.js";
import { baseOf, PROPS, tracks } from "./motion.js";

window.ergaEditor?.register();

const html = document.documentElement;
// (The controls' look is a sheet of the script's own: an agent's edit of the page takes a style element of ours away.)
const sheet = new CSSStyleSheet();
sheet.replaceSync(`
  .anim-ctl { position: fixed; left: 50%; bottom: calc(18px + env(safe-area-inset-bottom)); transform: translateX(-50%); z-index: 5;
    display: flex; align-items: center; gap: 10px; width: min(520px, calc(100vw - 24px)); box-sizing: border-box; padding: 6px 10px;
    border-radius: 16px; font: 500 14px/1 var(--erga-ui, system-ui, sans-serif); color: var(--ink); cursor: default; touch-action: manipulation;
    transition: opacity 0.3s; }
  .anim-ctl.away:not(:has(:focus-visible)) { opacity: 0; }
  .anim-ctl input { flex: 1; min-width: 0; height: 28px; margin: 0; accent-color: var(--ink); cursor: pointer; }
  .anim-ctl output { min-width: 5.2em; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
`);
document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];

const ctl = document.createElement("div");
ctl.className = "anim-ctl erga-glass";
ctl.setAttribute("data-erga-noedit", "");
ctl.innerHTML = '<input type="range" min="0" step="0.01" value="0" aria-label="Time"><output></output>';
const [range, out] = ctl.children;
const playBtn = button({ icon: icons.present }).el,
  loopBtn = button({ icon: icons.loop, name: "Loop", pressed: false }).el;
ctl.prepend(playBtn);
ctl.append(loopBtn);

let all = []; // The clock first, then one animation for each property of a thing that has a key.
let length = 3;
let loops = false;
let looped = null; // A reader's own choice of loop, which the page does not keep.
let stirred = null; // When the pointer last moved, on the page's clock: null, not yet.
let shy = false; // The stage has data-controls="hidden": the controls are away until the pointer moves.
const opened = performance.now();
const clock = () => all[0];
const now = () => (clock()?.effect.getComputedTiming().progress ?? 0) * length;
const playing = () => clock()?.playState == "running";

/** Reads the page, and makes its animations again at `time` seconds, playing or not. */
function build(time, play) {
  for (const a of all) a.cancel();
  all = [];
  const stage = document.querySelector(".stage");
  if (!stage) return;
  length = Number.parseFloat(stage.dataset.duration) > 0 ? Number.parseFloat(stage.dataset.duration) : 3;
  loops = looped ?? stage.hasAttribute("data-loop");
  shy = stage.dataset.controls == "hidden";
  const timing = { duration: length * 1000, iterations: loops ? Infinity : 1, fill: "both" };
  all.push(stage.animate(null, timing));
  for (const el of stage.querySelectorAll(":scope > .thing")) {
    const keys = [...el.querySelectorAll(":scope > .key")].map((k) => {
      const key = { t: Number(k.dataset.t), ease: k.dataset.ease };
      for (const p of PROPS) if (k.dataset[p] != null) key[p] = Number(k.dataset[p]);
      return key;
    });
    for (const frames of Object.values(tracks(baseOf(el.style), keys, length))) all.push(el.animate(frames, timing));
  }
  for (const a of all) {
    a.currentTime = Math.min(time, length) * 1000;
    if (!play) a.pause();
  }
  clock().onfinish = show;
  range.max = String(length);
  show();
  P.hook?.();
}
function show() {
  const t = now();
  const label = playing() ? "Pause" : "Play";
  if (playBtn.getAttribute("aria-label") != label) {
    playBtn.firstElementChild.outerHTML = label == "Pause" ? icons.pause : icons.present;
    playBtn.setAttribute("aria-label", label);
  }
  loopBtn.setAttribute("aria-pressed", String(loops));
  // (While it plays for a reader, the controls go away two seconds after the pointer's last move, or after the page
  // opened; on a shy stage they are away until its first move.)
  ctl.classList.toggle("away", playing() && !editor && performance.now() - (stirred ?? (shy ? -Infinity : opened)) > 2000);
  range.value = String(t);
  out.textContent = `${t.toFixed(2)} s / ${length.toFixed(2)} s`;
}
function tick() {
  if (playing()) show();
  requestAnimationFrame(tick);
}
const seek = (t) => {
  for (const a of all) a.currentTime = Math.max(0, Math.min(t, length)) * 1000;
  show();
};
const pause = () => {
  for (const a of all) a.pause();
  show();
};
const play = () => {
  // (At its end, it starts again from 0 s.)
  if (clock()?.playState == "finished") for (const a of all) a.currentTime = 0;
  for (const a of all) a.play();
  show();
};
/** The address keeps a moment that a reader stopped at (#t=1.20), and has none while it plays. */
function keep() {
  const hash = playing() ? "" : `#t=${now().toFixed(2)}`;
  if (location.hash != hash) history.replaceState(history.state, "", hash || location.pathname + location.search);
}
const toggle = () => {
  if (playing()) pause();
  else play();
  keep();
};

/** The stage as large as the window has room for, between Erga's bar and the controls. */
function fit() {
  const stage = document.querySelector(".stage");
  if (!stage) return;
  const cs = getComputedStyle(stage);
  const w = Number.parseFloat(cs.getPropertyValue("--w")) || 1280,
    h = Number.parseFloat(cs.getPropertyValue("--h")) || 720;
  // (With the pencil, the timeline is under the stage.)
  const under = editor ? 132 : 0;
  html.style.setProperty("--under", `${under}px`);
  html.style.setProperty("--fit", String(Math.min((innerWidth - 32) / w, (innerHeight - 176 - under) / h)));
}

// --- Who edits: with Erga's pencil, a person's hands (editor.js) -----------------------------------------------------
const P = { now, seek, pause, length: () => length, hook: null };
let editor = null,
  loading = null;
async function hands() {
  const on = !!window.ergaEditor?.editing;
  if (on && !editor) {
    const made = await (loading ??= import("./editor.js"));
    if (window.ergaEditor?.editing && !editor) editor = made.default(P);
  } else if (!on && editor) {
    editor.stop();
    editor = null;
  }
  fit();
}
addEventListener("erga-editing", hands);
new MutationObserver(hands).observe(html, { attributes: true, attributeFilter: ["data-erga-editing"] });

playBtn.onclick = toggle;
range.oninput = () => {
  const t = Number(range.value); // (Read first: a pause shows the old moment in the line.)
  pause();
  seek(t);
};
range.onchange = keep;
loopBtn.onclick = () => {
  if (window.ergaEditor?.editing) return void window.ergaEditor.call("set_stage", { loop: !loops });
  looped = !loops;
  build(now(), playing());
};
addEventListener("keydown", (e) => {
  // (Not a Space typed in a field, of the page or of Erga: a comment's box is in a shadow root, so the path says.)
  const path = e.composedPath();
  const typing = path[0]?.closest?.("input, textarea, button, [contenteditable]") || path.some((n) => n.localName?.startsWith("erga-"));
  if (e.key != " " || e.metaKey || e.ctrlKey || e.altKey || typing) return;
  e.preventDefault();
  toggle();
});
// (A reader's click or tap on the stage plays or pauses. In the editor the stage is for the hands.)
addEventListener("click", (e) => {
  if (!window.ergaEditor?.editing && e.target.closest?.(".stage")) toggle();
});
addEventListener("pointermove", () => (stirred = performance.now()), { passive: true });
addEventListener("resize", fit);

function start() {
  document.body.append(ctl);
  fit();
  const named = () => /^#t=(\d+(?:\.\d+)?)$/.exec(location.hash)?.[1];
  build(Number(named() ?? 0), named() == null && !matchMedia("(prefers-reduced-motion: reduce)").matches);
  // (An address that names a moment while the page is open: it stops there.)
  addEventListener("hashchange", () => {
    if (named() == null) return;
    pause();
    seek(Number(named()));
  });
  // An edit of the page (Erga's, an agent's) changes the stage: the animations are made again, at the same moment.
  // (Only the stage is watched, and the body for a new stage: the controls change with each frame.)
  let again = false,
    watched = null;
  const changed = new MutationObserver((records) => {
    // (A reader's own choice of loop holds until the stage itself changes.)
    if (document.querySelector(".stage") != watched || records.some((r) => watched?.contains(r.target))) looped = null;
    if (again) return;
    again = true;
    queueMicrotask(() => {
      again = false;
      watch();
      fit();
      build(now(), playing());
    });
  });
  const watch = () => {
    changed.disconnect();
    if (!ctl.isConnected) document.body.append(ctl); // (An edit may write the body again: the controls go back in.)
    changed.observe(html, { childList: true });
    changed.observe(document.body, { childList: true });
    watched = document.querySelector(".stage");
    if (watched) changed.observe(watched, { subtree: true, childList: true, attributes: true });
  };
  watch();
  hands();
  requestAnimationFrame(tick);
}
window.ergaAnimation = {
  get time() {
    return now();
  },
};
if (document.readyState == "loading") addEventListener("DOMContentLoaded", start);
else start();
