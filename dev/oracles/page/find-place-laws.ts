// Find used to leave the reader at the match. This law holds the return to the original
// selection when the query changes and the page moves (comments.e2e.ts checks the browser).
import { Arbitrary, Schema } from "effect";
import { mountPageFind } from "../../../page-runtime/reader/page-find.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { SimDocument } from "./input-sim.ts";
import { saveGlobals } from "./room-timers.ts";

const changes = ["start-node", "start-offset", "end-node", "end-offset", "clear", "remove", "none"] as const;
const history = Schema.Struct({
  top: Schema.Literals([108, -8, -17, 800]),
  change: Schema.Literals(["same", ...changes]),
  growth: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 900 })),
});
type History = typeof history.Type;

function search(h: History) {
  const doc = new SimDocument("<article>To <b>Lis</b>bon</article><p>Oslo</p>");
  const win = doc.defaultView,
    sel = win.getSelection();
  const pane = doc.querySelector("article")!,
    text = doc.querySelector("b")!.firstChild!,
    end = pane.lastChild!,
    match = doc.querySelector("p")!;
  if (h.change !== "none") sel.setBaseAndExtent(text, 0, end, 3);

  // One picture moves the pane down the page. A second grows inside the pane.
  let above = 0,
    inside = 0,
    paneScroll = 0,
    detachedReads = 0;
  const box = pane.getBoundingClientRect();
  pane.computedStyle = { overflowY: "auto" };
  pane.getBoundingClientRect = () => ({ ...box, top: above - win.scrollY });
  Object.assign(pane, {
    scrollBy: ({ top = 0 }: ScrollToOptions) => {
      paneScroll += top;
    },
  });
  win.scrollBy = ({ top = 0 }: ScrollToOptions = {}) => {
    win.scrollY += top;
  };
  Object.assign(match, {
    scrollIntoView: () => {
      win.scrollY = 1400;
    },
  });
  const get = sel.getRangeAt.bind(sel);
  sel.getRangeAt = (i) => {
    if (!text.isConnected) detachedReads++;
    return Object.assign(get(i), {
      cloneRange: () =>
        Object.assign(get(i), {
          getClientRects() {
            const top = pane.getBoundingClientRect().top + h.top + inside - paneScroll;
            return [{ ...box, top, bottom: top + 16 }];
          },
        }),
    });
  };
  const globals = saveGlobals(["Node", "MutationObserver"]);
  try {
    globals.set("Node", { ELEMENT_NODE: 1, TEXT_NODE: 3 });
    globals.set("MutationObserver", win.MutationObserver);
    const find = mountPageFind(win as unknown as Window, () => {}, win.location.origin);
    find.search("Os");
    const first = win.scrollY;
    find.search("Oslo");
    above = 37;
    inside = h.growth;
    // Change just one endpoint or offset of “Lisbon” at a time.
    if (h.change === "start-node") sel.setBaseAndExtent(pane.firstChild!, 0, end, 3);
    if (h.change === "start-offset") sel.setBaseAndExtent(text, 1, end, 3);
    if (h.change === "end-node") sel.setBaseAndExtent(text, 0, text, 3);
    if (h.change === "end-offset") sel.setBaseAndExtent(text, 0, end, 2);
    if (h.change === "clear") sel.removeAllRanges();
    if (h.change === "remove") {
      pane.remove();
      // Removing the starting paragraph retargets the selection to its parent.
      // Abandon the return before consulting that replacement range.
      sel.collapse(doc.body, 0);
    }
    find.close();
    return { first, scroll: win.scrollY, paneScroll, detachedReads };
  } finally {
    globals.restore();
  }
}

defineOracle<History>({
  id: "page.find-place",
  owns: ["page-runtime/reader/page-find.ts"],
  law: {
    id: "return-on-close",
    statement:
      "Refining Find keeps the first visible selection's place in the page and pane. Closing leaves a newer or offscreen selection alone and never reads a replacement range after removal.",
    authority: "page-runtime/reader/page-find.ts",
  },
  arbitrary: Arbitrary.schema(history),
  histories: {
    fixedSeeds: [6],
    runs: 12,
    fixed: [
      { name: "refine", history: { top: 108, change: "same", growth: 860 } },
      { name: "partly-visible", history: { top: -8, change: "same", growth: 25 } },
      { name: "above", history: { top: -17, change: "same", growth: 10 } },
      { name: "below", history: { top: 800, change: "same", growth: 10 } },
      ...changes.map((change) => ({ name: change, history: { top: 108 as const, change, growth: 10 } })),
    ],
  },
  model: (h) => {
    const back = h.change === "same" && (h.top === 108 || h.top === -8);
    return { first: 1400, scroll: back ? 37 : 1400, paneScroll: back ? h.growth : 0, detachedReads: 0 };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        observe("place", search(h));
      },
    },
  ],
  check: (_h, trace, expected) => differs("return-on-close", "place", trace[0]?.value, expected) ?? pass,
});
