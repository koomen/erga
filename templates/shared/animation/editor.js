// editor.js: a person's hands on an animation page. The player (player.js) loads it with the pencil.
// On the stage: a press selects a thing, and a drag moves it; the corner of its box sizes it, and the knob under the box
// turns it; two fingers on the stage do both, as they spread and turn. With the playhead at 0 s that is where the thing starts
// (the edit "change"); later it is a key at that moment (the edit "keys"), and a badge says so before the drag: "Add
// key at 1.20 s", or "Edit key at 1.20 s" on a key that is there. Under the stage is the timeline: a row for each
// thing, a diamond for each key, a bar for each move with its ease, a thin line where the thing rests. A press on a
// diamond goes to its moment; a drag retimes it. A press on a bar opens the six eases (the hands' one menu); a drag on
// it moves the move, both its keys; a drag on its left end says when the move starts: the thing rests until then (a
// key that repeats what it held). A press on a row's line moves the playhead. Delete removes the selected key, or
// else the selected thing. Under the rows, "+ Text" puts a text in the stage's middle, ready to type in; two clicks on
// a text change its words (a press elsewhere, or Escape, keeps them; a text with no words goes). A picture that is
// dropped or pasted is an image on the stage, where it was dropped: Erga keeps the file and asks where it goes
// (window.ergaDrop). A comment (⌘⌥M) is on the selected thing at the playhead's moment, in words (window.ergaAbout:
// "Selected: dot, at 1.50 s"), which an agent tagged in it reads. A selected thing that moves shows its path, to look at: a dashed line, with a dot at each key.
// A thing that is unseen at the playhead's moment (opacity 0) has a dashed outline, so a hand still finds it. In a
// narrow window (a phone) the timeline is one row, the selected thing's.
// A page that is over one of an animation's limits (motion.js, over) says so under the rows. Every change is one of the page's own edits (api.js), which Erga makes: one step of undo each.
// Its controls are in a shadow root: no part of the page's text.

import { button, icons, openMenu } from "../controls.js";
import { dropFiles } from "../local.js";
import { baseOf, over, PROPS, tracks } from "./motion.js";

const round = (n, to = 1) => Math.round(n / to) * to;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
/** From one pair of points to another: how many times as far apart they are, and their turn in degrees, the short way. */
function spread(p0, q0, p, q) {
  const far = (a, b) => Math.hypot(b.x - a.x, b.y - a.y),
    angle = (a, b) => (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
  return { times: far(p, q) / far(p0, q0), turn: ((((angle(p, q) - angle(p0, q0) + 540) % 360) + 360) % 360) - 180 };
}
const EASES = { linear: "Linear", in: "In", out: "Out", "in-out": "In-out", spring: "Spring", hold: "Hold" };
const STYLE = `
  :host { position: fixed; inset: 0; z-index: 4; pointer-events: none; font: 500 13px/1.3 var(--erga-ui, system-ui, sans-serif); color: var(--ink, #1b2330); }
  .box { position: fixed; box-sizing: border-box; border: 1.5px solid #3b7cf0; border-radius: 2px; }
  .box::after { content: ""; position: absolute; left: 50%; top: 100%; width: 1.5px; height: 16px; margin-left: -0.75px; background: #3b7cf0; }
  .turn { left: 50%; top: calc(100% + 20px); border-radius: 50%; cursor: grab; }
  .path { position: fixed; overflow: visible; pointer-events: none; }
  .path[hidden] { display: none; }
  .path polyline { fill: none; stroke: #3b7cf0; stroke-width: 1.5; stroke-dasharray: 5 4; vector-effect: non-scaling-stroke; opacity: 0.75; }
  .path circle { fill: #fff; stroke: #3b7cf0; stroke-width: 1.5; vector-effect: non-scaling-stroke; }
  .probe { position: absolute; visibility: hidden; }
  .ghost { position: fixed; box-sizing: border-box; border: 1px dashed rgb(59 124 240 / 0.65); border-radius: 2px; }
  @media (max-width: 639px) {
    .nm { width: 64px; padding: 0 8px; }
    .lane { margin: 0 14px; }
  }
  .badge { position: fixed; margin: 0; padding: 4px 10px; border-radius: 99px; background: #3b7cf0; color: #fff; font-size: 12px; font-weight: 600;
    white-space: nowrap; transform: translate(-50%, -100%); }
  .tl { position: fixed; left: 50%; bottom: calc(74px + env(safe-area-inset-bottom)); transform: translateX(-50%); box-sizing: border-box;
    width: min(900px, calc(100vw - 24px)); max-height: 132px; overflow-y: auto; border-radius: 14px; pointer-events: auto; user-select: none;
    -webkit-user-select: none; background: color-mix(in srgb, var(--bg, #fff) 94%, transparent);
    box-shadow: 0 0 0 0.5px rgb(0 0 0 / 0.14), 0 8px 30px rgb(0 0 0 / 0.08); touch-action: none; }
  .row { display: flex; align-items: center; height: 30px; border-bottom: 1px solid color-mix(in srgb, var(--ink, #000) 7%, transparent); }
  .row:last-child { border-bottom: 0; }
  .row.on { background: rgb(59 124 240 / 0.08); }
  .nm { flex: none; box-sizing: border-box; width: 120px; padding: 0 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: default; }
  .lane { position: relative; flex: 1; height: 100%; margin: 0 16px; cursor: pointer; }
  .lane > * { position: absolute; top: 50%; }
  .bar { height: 16px; margin-top: -8px; box-sizing: border-box; border-radius: 5px; background: rgb(59 124 240 / 0.14);
    box-shadow: inset 0 0 0 1px rgb(59 124 240 / 0.35); color: #3559b0; font-size: 10px; font-weight: 600; line-height: 16px; text-align: center;
    overflow: hidden; white-space: nowrap; cursor: pointer; }
  .bar.rest { height: 2px; margin-top: -1px; border-radius: 1px; background: rgb(59 124 240 / 0.3); box-shadow: none; pointer-events: none; }
  .grip { position: absolute; top: 0; bottom: 0; width: 11px; cursor: ew-resize; }
  .grip::after { content: ""; position: absolute; left: 4.5px; top: 4px; bottom: 4px; width: 2px; border-radius: 1px; background: rgb(59 124 240 / 0.55); }
  .erga-menu { position: fixed; pointer-events: auto; }
  .foot { position: sticky; bottom: 0; display: flex; padding: 3px 6px; background: inherit; }
  .foot .erga-btn { height: 28px; font-size: 13px; }
  .warn { align-self: center; margin-left: 10px; color: #b45309; font-size: 12px; }
  .k { width: 11px; height: 11px; margin: -5.5px 0 0 -5.5px; box-sizing: border-box; transform: rotate(45deg); border-radius: 2px;
    background: var(--ink, #3f3f46); cursor: ew-resize; }
  .k::after { content: ""; position: absolute; inset: -8px; }
  .k.on { background: #3b7cf0; box-shadow: 0 0 0 2px var(--bg, #fff), 0 0 0 3.5px #3b7cf0; }
  .ph { top: 0; bottom: 0; width: 1.5px; margin-left: -0.75px; background: #3b7cf0; pointer-events: none; }
`;

/** Starts the hands. `P` is the player's: now(), seek(t), pause(), length(), and hook, which it calls after each build. */
export default function mount(P) {
  const stage = () => document.querySelector(".stage");
  const thing = (id) => (id ? document.getElementById(id) : null);
  let sel = null; // The selected thing's id.
  let selKey = null; // The selected key's time, of that thing.
  let frame = 0,
    beat = 0;

  const host = document.createElement("div");
  host.className = "anim-ed";
  host.setAttribute("data-erga-noedit", "");
  const ui = host.attachShadow({ mode: "open" });
  ui.innerHTML = `<link rel="stylesheet" href="/erga/erga.css"><style>${STYLE}</style><svg class="path" hidden><polyline/><g/></svg><i class="probe"></i><div class="ghosts"></div><div class="box" hidden><i class="erga-handle" data-handle="se" style="left: 100%; top: 100%"></i><i class="erga-handle turn"></i></div><p class="badge" hidden></p><div class="tl"></div><div class="erga-menu erga-pop" role="menu" aria-label="Ease" hidden></div>`;
  const [, , path, probe, ghosts, box, badge, tl, menu] = ui.children;
  const small = () => innerWidth < 640; // A phone: the timeline is one row.
  let easeOf = null; // The key whose eases the menu shows: { id, t }.
  let typing = null; // The text that is typed in: { id, p, was }.
  let finger = null; // A finger that is down on a thing: its pointerdown.
  let two = false; // A second finger came down: the two scale and turn, and the first moves nothing.
  // (A finger that is down on a thing is the hands': the browser neither scrolls nor zooms with it.)
  const mine = (e) => finger && e.preventDefault();
  const TEXT = button({ icon: icons.plus, label: "Text", act: "text" }).html;
  /** Under the rows: "+ Text", and what of the page is over a limit. */
  function foot() {
    const st = stage();
    const said = !st
      ? []
      : over({
          width: st.offsetWidth,
          height: st.offsetHeight,
          duration: P.length(),
          things: st.querySelectorAll(":scope > .thing").length,
          keys: st.querySelectorAll(":scope > .thing > .key").length,
        });
    return `<div class="foot">${TEXT}${said.length ? `<span class="warn" role="status">Over a limit: ${said.join("; ")}.</span>` : ""}</div>`;
  }

  const call = async (edit, input) => {
    const r = await window.ergaEditor.call(edit, input);
    // (Erga puts the focus in the page's text after an edit. This page has none: the keys stay the page's.)
    if (document.activeElement == document.body) document.body.blur();
    return !!r?.ok;
  };
  /**
   * A thing's keys in time's order. Each has `before`, what the thing held of the key's own properties until it, and
   * `rest`: it repeats that, so the thing waits there.
   */
  function keysOf(el) {
    const held = baseOf(el.style);
    return [...el.querySelectorAll(":scope > .key")]
      .map((k) => ({ t: Number(k.dataset.t), ease: k.dataset.ease || "out", data: k.dataset }))
      .sort((a, b) => a.t - b.t)
      .map(({ t, ease, data }) => {
        const own = PROPS.filter((p) => data[p] != null);
        const before = Object.fromEntries(own.map((p) => [p, held[p]]));
        for (const p of own) held[p] = Number(data[p]);
        return { t, ease, before, rest: own.every((p) => before[p] == held[p]) };
      });
  }
  /** The playhead's moment as a key's time: 0 at the start, a key of the thing that is near, or two decimals. */
  function moment(el) {
    const t = round(P.now(), 0.01);
    if (t < 0.005) return 0;
    return (el ? keysOf(el).find((k) => Math.abs(k.t - t) < 0.03)?.t : null) ?? Number(t.toFixed(2));
  }

  /** What a hand changed of a thing, written: at 0 s the thing itself, later a key at that moment (which it gives). */
  async function put(el, what) {
    const t = moment(el);
    if (Object.keys(what).length)
      await (t == 0 ? call("change", { things: [{ id: el.id, ...what }] }) : call("keys", { set: [{ id: el.id, t, ...what }] }));
    return t;
  }
  /** A thing's scale and turn now, as the page writes them. */
  function held(el) {
    const cs = getComputedStyle(el);
    return {
      scale: cs.scale == "none" ? 1 : Number(Number.parseFloat(cs.scale).toFixed(2)),
      rotate: cs.rotate == "none" ? 0 : Math.round(Number.parseFloat(cs.rotate)),
    };
  }

  /** The timeline's rows, from the page: the thing in front first. */
  function rows() {
    if (!host.isConnected) document.body.append(host);
    const len = P.length();
    const pct = (t) => `${(t / len) * 100}%`;
    const wide = Math.max(1, tl.clientWidth - (small() ? 92 : 152)); // A row's line, in px.
    tl.innerHTML = [...(stage()?.querySelectorAll(":scope > .thing") ?? [])]
      .reverse()
      .filter((el) => !small() || el.id == sel)
      .map((el) => {
        const keys = keysOf(el);
        const bars = keys.map((k, i) => {
          const from = keys[i - 1]?.t ?? 0;
          const at = `data-from="${from}" data-t="${k.t}" style="left: ${pct(from)}; width: ${pct(k.t - from)}"`;
          if (k.rest) return `<div class="bar rest" ${at}></div>`;
          // (Its left end to drag, where the bar has room: beside the diamond of the key it starts at, which a press
          // takes for 19 px around.)
          const grip = ((k.t - from) / len) * wide >= 48 ? `<span class="grip" style="left: ${from ? 20 : 0}px"></span>` : "";
          return `<div class="bar" ${at}>${grip}${k.ease.includes("(") ? "custom" : k.ease}</div>`;
        });
        const marks = keys.map(
          (k) => `<i class="k${el.id == sel && k.t == selKey ? " on" : ""}" data-t="${k.t}" style="left: ${pct(k.t)}"></i>`
        );
        return `<div class="row${el.id == sel ? " on" : ""}" data-id="${el.id}"><span class="nm">${el.id}</span><div class="lane">${bars.join("")}${marks.join("")}<b class="ph"></b></div></div>`;
      })
      .join("")
      .concat(foot());
    trace();
    if (sel && !thing(sel)) select(null);
    if (easeOf && !(thing(easeOf.id) && keysOf(thing(easeOf.id)).some((k) => k.t == easeOf.t))) closeMenu();
  }
  function closeMenu() {
    menu.hidden = true;
    easeOf = null;
  }
  /**
   * The selected thing's path, where its place has keys: a probe has the thing's own moves of place, and is read at 49
   * moments. The line is in the stage's px.
   */
  function trace() {
    const el = thing(sel);
    const keys = [...(el?.querySelectorAll(":scope > .key") ?? [])]
      .map(({ dataset: d }) => ({
        t: Number(d.t),
        ease: d.ease,
        ...(d.x != null && { x: Number(d.x) }),
        ...(d.y != null && { y: Number(d.y) }),
      }))
      .filter((k) => "x" in k || "y" in k);
    path.toggleAttribute("hidden", !keys.length); // (An svg has no "hidden" of its own.)
    if (!keys.length) return;
    const base = baseOf(el.style),
      len = P.length();
    Object.assign(probe.style, { left: `${base.x}px`, top: `${base.y}px` });
    const moves = Object.values(tracks(base, keys, len)).map((frames) => probe.animate(frames, { duration: len * 1000, fill: "both" }));
    const at = (t) => {
      for (const m of moves) m.currentTime = t * 1000;
      const cs = getComputedStyle(probe);
      return `${Number.parseFloat(cs.left).toFixed(1)},${Number.parseFloat(cs.top).toFixed(1)}`;
    };
    for (const m of moves) m.pause();
    path.setAttribute("viewBox", `0 0 ${stage().offsetWidth} ${stage().offsetHeight}`);
    path.firstElementChild.setAttribute("points", Array.from({ length: 49 }, (_, i) => at((i / 48) * len)).join(" "));
    path.lastElementChild.innerHTML = keys
      .filter((k) => k.t <= len)
      .map((k) => at(k.t).split(","))
      .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="5"/>`)
      .join("");
    for (const m of moves) m.cancel();
  }
  function select(id, key = null) {
    sel = id;
    selKey = id ? key : null;
    rows();
  }
  /** Each frame: the selection's box and the badge follow the thing, and the playhead's line the moment. */
  function tick() {
    const el = thing(sel);
    box.hidden = !el;
    const t = el ? moment(el) : 0;
    badge.hidden = !el || t == 0;
    if (el) {
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
      Object.assign(badge.style, { left: `${r.left + r.width / 2}px`, top: `${r.top - 12}px` });
      const text = `${keysOf(el).some((k) => k.t == t) ? "Edit" : "Add"} key at ${t.toFixed(2)} s`;
      if (badge.textContent != text) badge.textContent = text;
    }
    if (!path.hasAttribute("hidden")) {
      const r = stage().getBoundingClientRect();
      Object.assign(path.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    }
    // (Now and then: which things are unseen at this moment, each with its outline.)
    if (++beat % 6 == 0) {
      const unseen = [...(stage()?.querySelectorAll(":scope > .thing") ?? [])]
        .filter((t) => t != el && Number(getComputedStyle(t).opacity) < 0.05)
        .map((t) => t.getBoundingClientRect())
        .map((r) => `<i class="ghost" style="left: ${r.left}px; top: ${r.top}px; width: ${r.width}px; height: ${r.height}px"></i>`)
        .join("");
      if (ghosts.innerHTML != unseen) ghosts.innerHTML = unseen;
    }
    const left = `${(P.now() / P.length()) * 100}%`;
    for (const ph of tl.querySelectorAll(".ph")) if (ph.style.left != left) ph.style.left = left;
    frame = requestAnimationFrame(tick);
  }

  /** A press that may become a drag: `move(dx, dy)` while it goes, `end(moved)` at its end. */
  function drag(e, move, end) {
    const x0 = e.clientX,
      y0 = e.clientY;
    let moved = false;
    const on = (ev) => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 3) return;
      moved = true;
      move(ev.clientX - x0, ev.clientY - y0);
    };
    const up = () => {
      removeEventListener("pointermove", on, true);
      removeEventListener("pointerup", up, true);
      removeEventListener("pointercancel", up, true);
      end(moved);
    };
    addEventListener("pointermove", on, true);
    addEventListener("pointerup", up, true);
    addEventListener("pointercancel", up, true);
  }

  // --- The stage: select, and move ----------------------------------------------------------------------------------
  function press(e) {
    if (typing?.p.contains(e.target)) return;
    typing?.p.blur();
    if (!e.composedPath().includes(menu)) closeMenu();
    if (e.button || e.composedPath().includes(host) || e.target.closest?.(".anim-ctl")) return;
    if (finger && !two && e.pointerType == "touch" && thing(sel)) return (e.preventDefault(), pinch(thing(sel), finger, e));
    const el = e.target.closest?.(".stage > .thing");
    if (!el)
      return void (e.target.closest?.(".stage") || e.target == document.body || e.target == document.documentElement ? select(null) : 0);
    e.preventDefault();
    P.pause();
    if (el.id != sel) select(el.id);
    finger = e.pointerType == "touch" ? e : null;
    const k = stage().getBoundingClientRect().width / stage().offsetWidth; // The stage's scale in the window.
    let shown = null,
      by = [0, 0];
    drag(
      e,
      (dx, dy) => {
        if (two) return;
        by = [dx / k, dy / k];
        // (The move shows as an animation of its own: the page's style is the edit's to change.)
        const at = `calc(-50% + ${by[0]}px) calc(-50% + ${by[1]}px)`;
        if (shown) shown.effect.setKeyframes({ translate: [at, at] });
        else shown = el.animate({ translate: [at, at] }, { duration: 1, fill: "forwards" });
      },
      async (moved) => {
        const pinched = two;
        finger = null;
        two = false;
        if (!moved || pinched) return void shown?.cancel();
        const cs = getComputedStyle(el);
        const to = {};
        if (Math.abs(by[0]) >= 0.5) to.x = Math.round(Number.parseFloat(cs.left) + by[0]);
        if (Math.abs(by[1]) >= 0.5) to.y = Math.round(Number.parseFloat(cs.top) + by[1]);
        const t = await put(el, to);
        shown?.cancel();
        if (t > 0) select(el.id, t);
      }
    );
  }

  /** Two fingers on the stage: as they spread and turn, the selected thing scales and turns, around its centre. */
  function pinch(el, a, b) {
    two = true;
    const at = new Map([a, b].map((e) => [e.pointerId, { x: e.clientX, y: e.clientY }]));
    const [p0, q0] = at.values(),
      was = held(el);
    let to = was,
      shown = null;
    const on = (e) => {
      if (!at.has(e.pointerId)) return;
      at.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const by = spread(p0, q0, ...at.values());
      to = { scale: Math.max(0.05, Number((was.scale * by.times).toFixed(2))), rotate: Math.round(was.rotate + by.turn) };
      const frame = { scale: [String(to.scale), String(to.scale)], rotate: [`${to.rotate}deg`, `${to.rotate}deg`] };
      if (shown) shown.effect.setKeyframes(frame);
      else shown = el.animate(frame, { duration: 1, fill: "forwards" });
    };
    const up = async (e) => {
      if (!at.has(e.pointerId)) return;
      removeEventListener("pointermove", on, true);
      removeEventListener("pointerup", up, true);
      removeEventListener("pointercancel", up, true);
      const t = await put(el, Object.fromEntries(Object.entries(to).filter(([p, v]) => v != was[p])));
      shown?.cancel();
      if (t > 0) select(el.id, t);
    };
    addEventListener("pointermove", on, true);
    addEventListener("pointerup", up, true);
    addEventListener("pointercancel", up, true);
  }

  // (The box's corner sizes the selected thing, and its knob turns it, around its centre: at 0 s the thing itself, later a key.)
  box.addEventListener("pointerdown", (e) => {
    const el = thing(sel),
      size = !e.target.classList.contains("turn");
    if (!el || e.button || !e.target.classList.contains("erga-handle")) return;
    e.preventDefault();
    P.pause();
    const r = el.getBoundingClientRect(),
      c = { x: r.left + r.width / 2, y: r.top + r.height / 2 },
      was = size ? held(el).scale : held(el).rotate;
    let to = was,
      shown = null;
    drag(
      e,
      (dx, dy) => {
        // (From the centre to the pointer: as far as the drag took it, and a turn of under half a turn.)
        const by = spread(c, { x: e.clientX, y: e.clientY }, c, { x: e.clientX + dx, y: e.clientY + dy });
        to = size ? Math.max(0.05, Number((was * by.times).toFixed(2))) : Math.round(was + by.turn);
        const frame = size ? { scale: [String(to), String(to)] } : { rotate: [`${to}deg`, `${to}deg`] };
        if (shown) shown.effect.setKeyframes(frame);
        else shown = el.animate(frame, { duration: 1, fill: "forwards" });
      },
      async (moved) => {
        const t = await put(el, !moved || to == was ? {} : size ? { scale: to } : { rotate: to });
        shown?.cancel();
        if (moved && t > 0) select(el.id, t);
      }
    );
  });

  // --- The timeline: go to a moment, select a key, retime it --------------------------------------------------------
  tl.addEventListener("pointerdown", (e) => {
    const row = e.target.closest(".row");
    if (!row || e.button) return;
    e.preventDefault();
    const lane = row.querySelector(".lane").getBoundingClientRect();
    const at = (x) => Math.max(0, Math.min(P.length(), ((x - lane.left) / lane.width) * P.length()));
    const key = e.target.closest(".k"),
      bar = e.target.closest(".bar");
    P.pause();
    if (bar && !key) return pressBar(e, row, bar, lane.width / P.length());
    if (!key) {
      if (e.target.closest(".nm")) return select(row.dataset.id);
      P.seek(at(e.clientX));
      return drag(
        e,
        (dx) => P.seek(at(e.clientX + dx)),
        () => {}
      );
    }
    const from = Number(key.dataset.t);
    select(row.dataset.id, from);
    P.seek(from);
    const mark = [...tl.querySelectorAll(".row")].find((r) => r.dataset.id == row.dataset.id)?.querySelector(".k.on");
    let to = from;
    drag(
      e,
      (dx) => {
        to = Math.max(0.05, round(at(lane.left + (from / P.length()) * lane.width + dx), 0.05));
        to = Number(to.toFixed(2));
        if (mark) mark.style.left = `${(to / P.length()) * 100}%`;
        P.seek(to);
      },
      async (moved) => {
        if (!moved || to == from) return;
        if (await call("keys", { move: [{ id: row.dataset.id, from, to }] })) select(row.dataset.id, to);
        else rows();
      }
    );
  });

  /**
   * A press on a move's bar. With no drag it opens the eases. A drag on its left end is when the move starts: the thing
   * rests until then. A drag on the bar moves the move: both its keys, or from 0 s the rest before it and its key.
   * `per`: the line's px for a second.
   */
  function pressBar(e, row, bar, per) {
    const id = row.dataset.id,
      from = Number(bar.dataset.from),
      t = Number(bar.dataset.t);
    const all = keysOf(thing(id)),
      i = all.findIndex((k) => k.t == t);
    const grip = !!e.target.closest(".grip");
    const fix = (n) => Number(round(n, 0.05).toFixed(2));
    const pct = (s) => `${(s / P.length()) * 100}%`;
    // How far it may go: its start not to the key before (or under 0 s), its end not to the key after (or the end).
    const lo = grip ? 0.05 : from ? (all[i - 2]?.t ?? 0) + 0.05 - from : 0,
      hi = grip ? t - from - 0.05 : (all[i + 1] ? all[i + 1].t - 0.05 : P.length()) - t;
    const marks = [from, t].map((at) => row.querySelector(`.k[data-t="${at}"]`));
    let by = 0;
    drag(
      e,
      (dx) => {
        by = fix(clamp(dx / per, lo, hi));
        bar.style.left = pct(from + by);
        if (grip) bar.style.width = pct(t - from - by);
        else marks.forEach((m, n) => m && (m.style.left = pct([from, t][n] + by)));
      },
      async (moved) => {
        if (!moved) return openEases(id, t, bar.getBoundingClientRect());
        const rest = { id, t: fix(from + by), ...all[i].before };
        const move = (at) => ({ id, from: at, to: fix(at + by) });
        if (by > 0 && grip) await call("keys", { set: [rest] });
        else if (by && from) await call("keys", { move: [move(from), move(t)] });
        else if (by > 0) await call("keys", { set: [rest], move: [move(t)] });
        select(id, grip ? rest.t : fix(t + by));
        P.seek(selKey);
      }
    );
  }
  function openEases(id, t, at) {
    select(id, t);
    P.seek(t);
    const now = keysOf(thing(id)).find((k) => k.t == t)?.ease;
    const anchor = { getBoundingClientRect: () => at, setAttribute() {} };
    const items = Object.entries(EASES).map(([name, label]) => ({ act: "ease", label, on: name == now, data: { ease: name } }));
    openMenu(menu, anchor, items, { left: 0, top: 0, width: innerWidth, height: innerHeight }, false);
    easeOf = { id, t };
  }
  menu.addEventListener("click", (e) => {
    const name = e.target.closest(".erga-mi")?.dataset.ease;
    if (!name || !easeOf) return;
    // (Out is a move's own ease: the key says nothing.)
    call("keys", { set: [{ ...easeOf, ease: name == "out" ? "" : name }] });
    closeMenu();
  });

  // --- Words and pictures -------------------------------------------------------------------------------------------
  /** The text `id` is typed in, its words selected. */
  function write(id) {
    const p = thing(id)?.querySelector(":scope > p");
    if (!p || typing) return;
    P.pause();
    select(id);
    typing = { id, p, was: p.textContent };
    p.contentEditable = "plaintext-only";
    p.focus();
    getSelection().selectAllChildren(p);
    p.addEventListener("blur", written, { once: true });
  }
  async function written() {
    const { id, p, was } = typing;
    typing = null;
    p.removeAttribute("contenteditable");
    const text = p.textContent.replace(/\n$/, "");
    if (!text.trim()) await call("delete", { ids: [id] });
    else if (text != was) await call("change", { things: [{ id, text }] });
  }
  /** "+ Text": a new text in the stage's middle, at once typed in. */
  async function addText() {
    let n = 1;
    while (thing(`t${n}`)) n++;
    const id = `t${n}`;
    if (!(await call("add", { things: [{ kind: "text", id, x: stage().offsetWidth / 2, y: stage().offsetHeight / 2, text: "Text" }] })))
      return;
    // (The page has it a moment after the edit.)
    for (let tries = 0; !thing(id) && tries < 60; tries++) await new Promise(requestAnimationFrame);
    write(id);
  }
  tl.addEventListener("click", (e) => e.target.closest('[data-act="text"]') && addText());
  const twice = (e) => write(e.target.closest?.(".stage > .thing.text")?.id);
  /** Where dropped images land (Erga asks, and makes the edit): on the stage, around the pointer. */
  function drop({ x, y, files }) {
    const st = stage();
    if (!st || !files.length || files.some((f) => f.kind != "image")) return null;
    const r = st.getBoundingClientRect(),
      k = r.width / st.offsetWidth;
    const at = { x: Math.round(clamp((x - r.left) / k, 0, st.offsetWidth)), y: Math.round(clamp((y - r.top) / k, 0, st.offsetHeight)) };
    // (The size that the edit gives the first of them: api.js, add.)
    const f = files[0],
      w = Math.min(f.width > 0 ? f.width : 320, st.offsetWidth / 2) * k,
      h = f.width > 0 && f.height > 0 ? (w * f.height) / f.width : (w * 2) / 3;
    return {
      box: { x: r.left + at.x * k - w / 2, y: r.top + at.y * k - h / 2, width: w, height: h },
      label: "on the stage",
      edit: "add",
      input: at,
    };
  }
  /** An event of a field or of one of Erga's own parts: not this editor's. */
  function others(e) {
    const path = e.composedPath();
    return path[0]?.closest?.("input, textarea, [contenteditable]") || path.some((n) => n != host && n.localName?.startsWith("erga-"));
  }
  function paste(e) {
    const images = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
    if (!images.length || e.defaultPrevented || others(e) || !stage()) return;
    e.preventDefault();
    const r = stage().getBoundingClientRect();
    dropFiles(images, r.left + r.width / 2, r.top + r.height / 2);
  }

  function keys(e) {
    if (typing && e.key == "Escape") return typing.p.blur();
    if (others(e)) return;
    if (e.key == "Escape" && easeOf) return closeMenu();
    if (e.key == "Escape" && sel) return select(null);
    if ((e.key != "Delete" && e.key != "Backspace") || !sel) return;
    e.preventDefault();
    if (selKey != null) call("keys", { remove: [{ id: sel, t: selKey }] }).then(() => select(sel));
    else call("delete", { ids: [sel] }).then(() => select(null));
  }

  addEventListener("pointerdown", press, true);
  addEventListener("touchmove", mine, { passive: false, capture: true });
  addEventListener("keydown", keys);
  addEventListener("dblclick", twice);
  addEventListener("resize", rows);
  document.addEventListener("paste", paste);
  window.ergaDrop = drop;
  // (A new comment with no text selected is on this: Erga's Comment, ⌘⌥M. An agent tagged in it reads the same words.)
  window.ergaAbout = () => `${thing(sel) ? `Selected: ${sel}, at` : "At"} ${moment(thing(sel)).toFixed(2)} s`;
  P.hook = rows;
  rows();
  frame = requestAnimationFrame(tick);
  return {
    stop() {
      cancelAnimationFrame(frame);
      removeEventListener("pointerdown", press, true);
      removeEventListener("keydown", keys);
      removeEventListener("dblclick", twice);
      removeEventListener("resize", rows);
      document.removeEventListener("paste", paste);
      delete window.ergaDrop;
      delete window.ergaAbout;
      removeEventListener("touchmove", mine, true);
      typing?.p.blur();
      P.hook = null;
      host.remove();
    },
  };
}
