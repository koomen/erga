// The speaker's window of a talk (talk.js loads this file when the steps' bar asks for the window, and in that window):
// the same page in a window of its own, with a column at its right for the speaker alone: a clock, the next step's
// picture, and the notes of the stop that shows (its <aside class="notes">, which the talk itself never shows). The
// two windows keep to the same step, whichever one steps: the window that the audience sees, and this one.
//
// In Erga the new window is Erga's viewer, with the talk in its frame: the frame cannot read the window's name. The
// talk that opens the window (talk.js, in the press) leaves a mark in the page's own storage (localStorage, under
// "ergaSpeaker" and the page's path: the time), and the same talk that loads within 15 s takes it, and keeps it for
// its window (sessionStorage, under the same name): a load after an edit is still the speaker's. The path makes the
// mark this talk's alone: another talk of the same site that loads in those 15 s is no speaker's window.

const steps = () => window.ergaSteps;

let wire = null;
/** This window says its step when it changes, goes to the step it hears, and answers a window that asks ("?"). */
export function join() {
  if (wire) return;
  wire = new BroadcastChannel(`erga-talk ${location.pathname}`);
  let said = steps().current();
  addEventListener("ergastep", () => {
    const at = steps().current();
    if (at != said) wire.postMessage((said = at));
  });
  wire.addEventListener("message", ({ data }) => {
    if (data == "?") return void wire.postMessage(steps().current());
    if (!Number.isInteger(data) || data == steps().current()) return;
    said = data;
    steps().go(data);
  });
}

const STYLE = `
:host { all: initial; }
.side { position: fixed; z-index: 2147483645; inset: 0 0 0 auto; width: var(--w); box-sizing: border-box; display: flex; flex-direction: column; gap: 14px;
  padding: calc(18px + var(--erga-inset-top, 0px)) 18px 18px; overflow: auto; background: #18181b; color: #e4e4e9; font: 400 15px/1.45 "Erga Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
.clock { display: flex; justify-content: space-between; align-items: baseline; font-variant-numeric: tabular-nums; }
.clock b { font-size: 34px; font-weight: 600; line-height: 1; }
h2 { margin: 0 0 6px; color: #8f8f99; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; }
.next { aspect-ratio: 16 / 9; display: grid; place-items: center; overflow: hidden; border-radius: 6px; background: #27272a; color: #8f8f99; }
.next > * { display: block; width: 100%; height: 100%; object-fit: contain; }
.notes { font-size: 19px; line-height: 1.5; }
.notes :first-child { margin-top: 0; }
.notes.none { color: #8f8f99; font-size: 15px; }
`;

/** In the speaker's window: the column, and the talk in the room that it leaves. */
export function speak(mark) {
  localStorage.removeItem(mark);
  sessionStorage[mark] = 1;
  join();
  wire.postMessage("?");
  const host = document.createElement("talk-speaker"),
    root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${STYLE}</style><div class="side" role="complementary" aria-label="For the speaker"><div class="clock"><b class="ran"></b><span class="now"></span></div><section><h2>Next</h2><div class="next"></div></section><section><h2>Notes</h2><div class="notes"></div></section></div>`;
  document.documentElement.append(host);
  document.title = `Speaker: ${document.title}`;
  const $ = (s) => root.querySelector(s),
    side = $(".side"),
    two = (n) => String(n).padStart(2, "0"),
    start = Date.now();
  // The talk has the window but the column: its camera and the steps' bar keep to that room, with what Erga's bars
  // cover (Erga says that to the page, and in the page's style: --erga-inset-top and the others).
  const inset = window.ergaInset,
    erga = (edge) => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(`--erga-inset-${edge}`)) || 0;
  let w = 0;
  window.ergaInset = (to) => {
    inset({ ...to, right: (+to?.right || 0) + w });
    document.querySelector("erga-steps")?.style.setProperty("--erga-inset-right", `${(+to?.right || 0) + w}px`);
  };
  const room = () => {
    w = Math.round(Math.min(440, innerWidth * 0.36));
    side.style.setProperty("--w", `${w}px`);
    window.ergaInset({ top: erga("top"), right: erga("right"), bottom: erga("bottom"), left: erga("left") });
  };
  const tick = () => {
    const s = Math.floor((Date.now() - start) / 1000),
      d = new Date();
    $(".ran").textContent = `${two(Math.floor(s / 60))}:${two(s % 60)}`;
    $(".now").textContent = `${d.getHours()}:${two(d.getMinutes())}`;
  };
  let shown = 0;
  const show = async () => {
    const at = steps().current(),
      turn = ++shown,
      // (The stop that shows is the talk's current one.)
      notes = document.querySelector(".stop.current > aside.notes"),
      to = $(".notes"),
      next = $(".next");
    to.classList.toggle("none", !notes);
    if (notes) to.innerHTML = notes.innerHTML;
    else to.textContent = "This stop has no notes.";
    if (at + 1 >= steps().count()) return void (next.textContent = "The talk ends here.");
    const pic = await steps().image(at + 1, { width: 640, height: 360 });
    if (turn == shown && pic instanceof Node) next.replaceChildren(pic);
  };
  room();
  tick();
  void show();
  setInterval(tick, 1000);
  addEventListener("resize", room);
  for (const type of ["ergastep", "ergaedit"]) addEventListener(type, () => void show());
}
