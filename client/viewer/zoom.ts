// The document's zoom, on a document's page (server/pages/viewer.ts), viewing and editing alike: ⌘+, ⌘− (Ctrl off a
// Mac), ⌘0, a pinch on the trackpad and ctrl with the wheel zoom the document, never Erga's bars or the agent. This
// keeps the zoom (shared/browser/zoom.ts: one state, one function) and does what it says: it hears the keys and the
// gestures here and from the page (page-runtime/reader/page-zoom.ts sends them), draws the page's frame at the level
// (viewer-band.css, html.erga-zoomed: viewing, laid out for its place at the level; editing, at the width it has at
// 100%, magnified; during a pinch, the picture scaled),
// shows the level in the bar (#btn-zoom, right of Full screen, from 100%; on a phone #zoom-pill in the corner, while it
// isn't 100%), which opens the zoom's menu (server/pages/viewer.ts, ZOOM_PARTS: 100%, Fit, the levels; Fit follows the
// page's place as it gets another size: zoom.ts), says each level to a screen reader
// (#zoom-said), and tells the page
// ("erga-zoom-aim": the point that stays where it is as the page is laid out again, before its frame gets the new size;
// "erga-zoomed": the levels, and the part of it in sight). Each
// page of a document keeps its own level on this browser (from the first frame: viewer-layout-early.ts), but on a phone (zoom.ts,
// PHONE): there it opens at 100%, and a zoom lasts until the page loads again, as the browser's own pinch does. (A
// phone kept one pinch's 62% for good: small text between wide margins, and the level only in the corner, under the
// keyboard.) A page that zooms itself (window.ergaZoom: a canvas's camera) gets the gestures instead, and is drawn at
// 100%, and its kept level goes; so is the page in full screen.
// A page that fits itself to its window (a deck) keeps its layout and is drawn larger, and the wheel moves around in it.
// Editing, the page keeps its width (zoom.ts, Keep): the readers' layout, magnified; the wheel moves it across.
// A column page over the whole window (a paper: html.erga-whole) has for its place the part beside the agent's panel
// (`place`, `pads`; zoom.ts, pictureOf), and html.erga-column says that it keeps the layout it has at 100%: band.ts
// then says what covers it in its px at 100%.
// The editor (client/shell/main.ts) hears an "erga-zoom-level" event when a key changed the level: its toast says it.
//
// Trap: ⌘0 at 100% is the browser's. It puts back a tab that the browser's own menu zoomed, which nothing else can.
//
// Trap: the frame's scale and its size never change in the same screen frame (`draw`: the scale, then the size in the
// next one). The page is in a process of its own, and Chromium gives each size and scale of its frame a name (a
// surface id), which the viewer's picture waits for. A new size gets its name before the viewer's picture is made.
// A new scale gets it after: the picture then has an older name than the page was told, and the page draws only the
// newest. With both in one screen frame, twice in a row (two zoom keys), Chromium held the viewer's picture for 4
// screen frames, for a name that the page never drew. When it drew in that time (the pointer moved), it made its
// record of where each frame is from the viewer's picture before, and did not make it again when the held picture
// showed (viz, HitTestAggregator: only a new record makes it read). From then on the page got no pointer at all: each
// move, press and wheel on it came to the viewer, on the frame's element (1 run in 20 on Linux with 4 cores). With the
// size last and alone, the last picture that moves the frame has the page's newest name.

import { decodeFromPage } from "../../contracts/page/messages";
import { isMac } from "../../shared/browser/app-keys";
import {
  catchZoomGestures,
  keepFor,
  keepZoom,
  keptZoom,
  layOf,
  padOf,
  PHONE,
  pictureOf,
  REST_MS,
  zoomAim,
  zoomFactor,
  zoomKey,
  zoomPlace,
  zoomStep,
  type Band,
  type Keep,
  type Pad,
  type Point,
  type Zoom,
  type ZoomAim,
  type ZoomBy,
  type ZoomEvent,
  type Zoomed,
} from "../../shared/browser/zoom";

export function mountZoom(): void {
  const root = document.documentElement;
  const meta = (name: string) => document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content;
  // (The page shown: client/viewer/nav.ts keeps its meta, before the page says hello.)
  const pageKey = () => zoomPlace(meta("erga-doc")!, meta("erga-page"));
  let KEY = pageKey();
  const handheld = matchMedia(PHONE);
  const savedAt = (key: string) => {
    try {
      if (handheld.matches) localStorage.removeItem(key);
      else return keptZoom(localStorage.getItem(key));
    } catch {}
    return { fit: false, level: 1 };
  };
  const saved = savedAt(KEY);
  const editing = () => document.body.classList.contains("erga-editing") && !document.body.classList.contains("erga-closing");
  // (What it keeps, and its place across: keep(), as it starts.)
  let zoom: Zoom = { phase: "still", keep: "none", band: null, ...saved, x: 0, y: 0 },
    // The page fits itself (a deck: erga/steps says so).
    fits = false,
    // Its text is a column, from here to there across, and its slide, where it shows (the page says so: erga-edges).
    column: Band | null = null,
    slide: Band | null = null,
    rest = 0,
    // A change of the layout waits a screen frame after the page heard its aim (erga-zoom-aim), so that the page has
    // it before its window gets the new size.
    due = 0,
    zoomsItself = false,
    told = "",
    // What the agent's panel covered as the page's place was last said (`keep`).
    padded = "";
  const frame = () => ergaFrames.frame;
  const full = () => root.classList.contains("erga-full");
  /** The browser has the whole window zoomed (its own pinch): a pinch stays the browser's (zoom.ts, the trap). */
  const windowZoomed = () => (window.visualViewport?.scale ?? 1) > 1.01;
  const button = () => document.getElementById("btn-zoom");
  /** What the agent's panel covers of the frame at its sides (client/agent/layout.ts; zoom.ts, padOf). */
  const pads = (): Pad => {
    const px = (name: string) => parseFloat(root.style.getPropertyValue(name)) || 0;
    return padOf(root.classList.contains("erga-whole"), full(), px("--frame-l"), px("--frame-r"));
  };
  /** The frame's box on the screen, from the zoom it is drawn at now (its laid-out size, scaled and moved). */
  const box = () => {
    const r = frame().getBoundingClientRect(),
      v = (name: string, or: number) => {
        // (A % from the first frame, viewer-layout-early.ts: of the frame's own width.)
        const s = root.style.getPropertyValue(name);
        return (s.endsWith("%") ? (parseFloat(s) / 100) * frame().offsetWidth : parseFloat(s)) || or;
      },
      level = v("--erga-zoom", 1),
      left = r.left - v("--erga-x", 0),
      top = r.top - v("--erga-y", 0);
    return { left, top, width: (r.width / level) * v("--erga-lay-w", 1), height: (r.height / level) * v("--erga-lay-h", 1) };
  };
  /** The page's place on the screen: its frame's box; a column page's (`keep`), the part of it beside the agent's panel. */
  const place = (keep: Keep = zoom.keep) => {
    const b = box(),
      pad = keep == "column" ? pads() : { l: 0, r: 0 };
    return { left: b.left + pad.l, top: b.top, width: b.width - pad.l - pad.r, height: b.height };
  };
  const menu = document.getElementById("zoom-menu"),
    pill = () => document.getElementById("zoom-pill"),
    said = document.getElementById("zoom-said");

  function draw() {
    cancelAnimationFrame(due);
    due = 0;
    const shown = !zoomsItself && !full(),
      level = shown ? zoom.level : 1,
      now = (name: string) => Number(root.style.getPropertyValue(name)) || 1,
      laid = { w: now("--erga-lay-w"), h: now("--erga-lay-h") },
      next = shown ? layOf(zoom) : { w: 1, h: 1 },
      // The scale changes, and the size too: the size waits for the next screen frame (the trap).
      late = level != now("--erga-zoom") && (next.w != laid.w || next.h != laid.h),
      lay = late ? laid : next,
      plain = level == 1 && lay.w == 1 && lay.h == 1,
      b = box(),
      keeps = shown ? zoom.keep : "none",
      // (Until then, a page that is laid out again for its place is larger or smaller about the middle of its top.)
      { x, clip, shows } = pictureOf({
        keep: keeps,
        level,
        lay,
        x: !shown ? 0 : late && zoom.phase == "still" && zoom.keep == "none" ? (b.width * (1 - level / lay.w)) / 2 : zoom.x,
        y: shown ? zoom.y : 0,
        w: b.width,
        h: b.height,
        pad: pads(),
      }),
      y = shown ? zoom.y : 0,
      fit = shown && zoom.fit,
      pct = fit ? "Fit" : `${Math.round(level * 100)}%`,
      round = (n: number) => Math.round(n * 100) / 100,
      f = frame(),
      css = (name: string, v: string | null) => (v == null ? root.style.removeProperty(name) : root.style.setProperty(name, v));
    // (A new size at once, not by the frame's transition, which is for the agent's pane.)
    if (laid.w != lay.w || laid.h != lay.h) {
      f.style.transition = "none";
      requestAnimationFrame(() => (f.style.transition = ""));
    }
    css("--erga-zoom", plain ? null : String(level));
    css("--erga-lay-w", plain ? null : String(lay.w));
    css("--erga-lay-h", plain ? null : String(lay.h));
    css("--erga-x", x ? `${round(x)}px` : null);
    css("--erga-y", y ? `${round(y)}px` : null);
    // (Larger than its place or moved, the picture shows only in the place: px of the frame, before its scale.)
    css(
      "--erga-clip",
      level != lay.w || level != lay.h || x || y
        ? `inset(${round(clip.top)}px ${round(Math.max(0, b.width / lay.w - clip.right))}px ${round(Math.max(0, b.height / lay.h - clip.bottom))}px ${round(clip.left)}px)`
        : null
    );
    root.classList.toggle("erga-zoomed", !plain);
    // (A column page keeps the layout it has at 100%: band.ts says what covers it in those px.)
    root.classList.toggle("erga-column", keeps == "column");
    // (No will-change while a pinch goes on: the browser would draw the page again as the pinch rests.)
    root.classList.toggle("erga-vv-pinched", windowZoomed());
    // (The page zooms itself: a test sees it here.)
    root.classList.toggle("erga-page-zooms", zoomsItself);
    // (The bar's from 100%, but on a page that zooms itself; the corner's while it isn't 100%.)
    for (const b of [button(), pill()])
      if (b) {
        b.hidden = b == button() ? zoomsItself : level == 1 && !fit;
        b.textContent = pct;
        b.setAttribute("aria-label", `Zoom ${pct}`);
      }
    if (menu)
      for (const it of menu.querySelectorAll<HTMLElement>("[data-level]"))
        it.setAttribute(
          "aria-checked",
          String(it.dataset.level == "fit" ? fit : !fit && Math.abs(Number(it.dataset.level) - level) < 0.001)
        );
    // (Its opener gone: nothing to open it from.)
    if (opener?.hidden) openMenu(null);
    const m: Zoomed = {
      type: "erga-zoomed",
      zoom: level,
      lay,
      pinched: windowZoomed(),
      off: full(),
      keep: keeps,
      shows: { left: round(shows.left), right: round(shows.right), top: round(shows.top), bottom: round(shows.bottom) },
    };
    const said = JSON.stringify(m);
    if (said != told) ergaFrames.send(m);
    told = said;
    if (late) due = requestAnimationFrame(draw);
  }

  function send(e: ZoomEvent) {
    const p = place(),
      next = zoomStep(zoom, e),
      aim = zoomAim(zoom, next.state, p.width, p.height);
    zoom = next.state;
    for (const effect of next.effects)
      if (effect == "draw") {
        if (!aim || zoomsItself || full()) draw();
        else {
          ergaFrames.send({ type: "erga-zoom-aim", ...aim } satisfies ZoomAim);
          cancelAnimationFrame(due);
          due = requestAnimationFrame(draw);
        }
      } else if (effect == "wait") {
        clearTimeout(rest);
        rest = window.setTimeout(() => {
          const p = place();
          send({ type: "rest", w: p.width, h: p.height });
        }, REST_MS);
      } else if (effect == "save") {
        if (said) said.textContent = `Zoom ${zoom.fit ? "Fit" : `${Math.round(zoom.level * 100)}%`}`;
        if (!handheld.matches)
          try {
            const v = keepZoom(zoom);
            if (v == null) localStorage.removeItem(KEY);
            else localStorage.setItem(KEY, v);
          } catch {}
      } else window.dispatchEvent(new CustomEvent("erga-zoom-level", { detail: { level: zoom.level } }));
  }

  /** `at`: where in the window (null: the middle of the page's place). */
  function zoomBy(by: ZoomBy, at: Point | null) {
    if (full()) return;
    if (zoomsItself) return ergaFrames.send({ type: "erga-page-zoom", by: zoomFactor(by) });
    const p = place();
    send({ type: "zoom", by, at: at && { x: at.x - p.left, y: at.y - p.top }, w: p.width, h: p.height });
  }

  /** What of its layout the page keeps (zoom.ts, Keep): a deck all of it, editing its width on wide screens, else reflow. */
  const phone = matchMedia("(max-width: 759.98px)");
  function keep() {
    const k = keepFor({ fits, column: !!column, editing: editing(), narrow: phone.matches }),
      p = place(k),
      l = pads().l;
    padded = JSON.stringify(pads());
    // (A column's edges: from its place's corner.)
    send({
      type: "keep",
      keep: k,
      band: fits ? slide : column && { ...column, l: column.l - l, r: column.r - l },
      w: p.width,
      h: p.height,
    });
  }
  phone.addEventListener("change", keep);

  /** A zoom key: whether this took it from the browser. */
  function key(dir: 1 | -1 | "reset"): boolean {
    if (full()) return false;
    if (dir != "reset") return (zoomBy({ step: dir }, null), true);
    if (zoomsItself) return (ergaFrames.send({ type: "erga-page-zoom", by: 0 }), true);
    if (zoom.level == 1 && !zoom.fit) return false;
    send({ type: "reset" });
    // (A window the browser has zoomed itself: the key is the browser's too, for its own way back.)
    return !windowZoomed();
  }

  window.addEventListener(
    "keydown",
    (e) => {
      const dir = zoomKey(e, isMac);
      if (dir && !e.defaultPrevented && key(dir)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );
  // (A pinch over the bars zooms around the middle; one on a window the browser has zoomed is the browser's. One on the
  // page comes here, not to the page, when the browser can't say yet that the page is under the pointer, as its frame
  // gets another size: around the pointer, as the page's own.)
  catchZoomGestures(
    window,
    (by, at) => zoomBy(by, document.elementFromPoint(at.clientX, at.clientY) == frame() ? { x: at.clientX, y: at.clientY } : null),
    (by) => !full() && !(windowZoomed() && (!by || "by" in by))
  );
  // Touch pinch reaching the viewer (over #frame during an OOPIF resize, or over the bars) zooms the page too.
  let touchSpan = 0;
  const touchApart = (t: TouchList) => Math.hypot(t[0].screenX - t[1].screenX, t[0].screenY - t[1].screenY);
  const onTouchEdge = (e: TouchEvent) => {
    touchSpan = e.touches.length == 2 && !(e.target instanceof Element && e.target.closest("#agent")) ? touchApart(e.touches) : 0;
  };
  window.addEventListener("touchstart", onTouchEdge, { passive: true });
  window.addEventListener("touchend", onTouchEdge, { passive: true });
  window.addEventListener("touchcancel", () => (touchSpan = 0), { passive: true });
  window.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length != 2 || !touchSpan || e.defaultPrevented || full() || windowZoomed()) return;
      e.preventDefault();
      const d = touchApart(e.touches);
      if (d) {
        const x = (e.touches[0].clientX + e.touches[1].clientX) / 2,
          y = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        zoomBy({ by: d / touchSpan }, document.elementFromPoint(x, y) == frame() ? { x, y } : null);
      }
      touchSpan = d;
    },
    { passive: false }
  );
  window.addEventListener("message", (e) => {
    if (!ergaFrames.from(e)) return;
    const m = decodeFromPage(e.data);
    if (!m) return;
    const scale = ergaFrames.scale();
    if (m.type == "erga-hello") {
      // (A page in the frame, again: it hears the zoom, and says whether it zooms itself. Another page has its own
      // level, 100% if it kept none; on a phone the level stays, as the browser's own pinch does.)
      // (It starts as on a first load, from nothing of the page before: keep() and draw() below lay it out.)
      if (KEY != pageKey()) {
        KEY = pageKey();
        if (!handheld.matches) zoom = { phase: "still", keep: zoom.keep, band: null, ...savedAt(KEY), x: 0, y: 0 };
      }
      zoomsItself = false;
      told = "";
      sizes.disconnect();
      sizes.observe(frame());
      fits = false;
      column = slide = null;
      keep();
      draw();
    } else if (m.type == "erga-steps") {
      fits = m.on;
      keep();
    } else if (m.type == "erga-edges") {
      column = m.text;
      slide = m.slide;
      keep();
    } else if (m.type == "erga-pan") {
      const p = place();
      send({ type: "pan", dx: m.dx, dy: m.dy, w: p.width, h: p.height });
    } else if (m.type == "erga-zooms") {
      zoomsItself = m.on;
      // (Its level kept from before would draw the next load's first frame at it, then jump to 100% at the page's load.)
      if (m.on)
        try {
          localStorage.removeItem(KEY);
        } catch {}
      draw();
    } else if (m.type == "erga-zoom-key") key(m.dir);
    else if (m.type == "erga-zoom") {
      const r = frame().getBoundingClientRect(),
        at = m.x != null && m.y != null ? { x: r.left + m.x * scale, y: r.top + m.y * scale } : null;
      zoomBy(m.zoom, at);
    }
  });
  // The zoom's menu, under the level in the bar or over the one in the corner. A level or Fit is set and closes it, and
  // the keys are the page's again; Escape, a press elsewhere or the arrows, as a menu.
  let opener: HTMLElement | null = null;
  const items = () => [...(menu?.querySelectorAll<HTMLElement>("button") ?? [])];
  function openMenu(by: HTMLElement | null) {
    if (!menu) return;
    opener?.setAttribute("aria-expanded", "false");
    opener = by;
    menu.hidden = !by;
    if (!by) return;
    by.setAttribute("aria-expanded", "true");
    const r = by.getBoundingClientRect(),
      w = menu.offsetWidth,
      below = r.top < window.innerHeight / 2;
    menu.style.left = Math.max(12, Math.min(window.innerWidth - w - 12, r.right - w)) + "px";
    menu.style.top = below ? r.bottom + 8 + "px" : Math.max(12, r.top - 8 - menu.offsetHeight) + "px";
    menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
  }
  for (const b of [button(), pill()])
    b?.addEventListener("click", (e) => {
      e.stopPropagation();
      openMenu(opener == b ? null : b);
    });
  menu?.addEventListener("click", (e) => {
    const t = (e.target as Element).closest<HTMLElement>("button");
    if (!t) return;
    const p = place();
    if (!t.dataset.level) return;
    openMenu(null);
    send(
      t.dataset.level == "fit"
        ? { type: "fit", w: p.width, h: p.height }
        : { type: "to", level: Number(t.dataset.level), w: p.width, h: p.height }
    );
    frame().focus();
  });
  document.addEventListener(
    "pointerdown",
    (e) => {
      const path = e.composedPath();
      if (opener && menu && !path.includes(menu) && !path.includes(opener)) openMenu(null);
    },
    true
  );
  // (Before the editor's own keys, client/shell/shortcuts.ts: its Escape would fade the bars.)
  window.addEventListener(
    "keydown",
    (e) => {
      if (!opener) return;
      if (e.key == "Escape") {
        const b = opener;
        openMenu(null);
        b.focus();
      } else if (e.key == "ArrowDown" || e.key == "ArrowUp") {
        const all = items(),
          at = all.indexOf(document.activeElement as HTMLElement);
        all[(at + (e.key == "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );
  // The page's place got another size (the window, the agent's panel): Fit fits it again, also while a new layout waits
  // for its frame, and the page hears what of it shows (then, as that layout draws).
  // (A load of the page again makes a new frame: viewer-frames.ts. It is watched as its page says hello.)
  let sizeRaf = 0;
  const resized = () => {
      if (sizeRaf) return;
      sizeRaf = requestAnimationFrame(() => {
        sizeRaf = 0;
        const p = place();
        if (zoom.fit) send({ type: "size", w: p.width, h: p.height });
        // (Fit at the level it has, or no Fit: the same picture, for the new size.)
        if (!due) draw();
      });
    },
    sizes = new ResizeObserver(resized);
  window.addEventListener("resize", resized);
  sizes.observe(frame());
  window.visualViewport?.addEventListener("resize", draw);
  window.addEventListener("erga-full", draw);
  // Into the editor or out of it (client/viewer/edit-boot.ts): the level stays, the layout changes. (Only then: the body's
  // classes change often, as the bars fade, and keep() reads the layout.)
  let wasEditing = editing();
  new MutationObserver(() => wasEditing != editing() && ((wasEditing = editing()), keep())).observe(document.body, {
    attributes: true,
    attributeFilter: ["class"],
  });
  // The agent's panel opened, closed or got another width over a page that has the whole window: its place changed.
  new MutationObserver(() => padded != JSON.stringify(pads()) && (keep(), draw())).observe(root, {
    attributes: true,
    attributeFilter: ["style", "class"],
  });
  keep();
  draw();
}
