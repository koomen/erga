// What a step costs the browser, as counts that a journey holds exactly: the elements that the page's process styles
// again and the layout objects it lays out again, from the step's start until its change is drawn (Chromium's own
// trace: UpdateLayoutTree's elementCount, Layout's dirtyObjects); and the bytes that the tab sends on its sockets (the
// room's frames go through the viewer's socket: page-runtime/room/frame.ts, relay). A count is the same at each run, on
// a busy machine too; a time is not. Pete found the slow zoom by hand (a3f4078c): each step styled the whole paper
// again, and a test that read the time would have said nothing on one run.
//
// A count that differs says what was styled and laid out, when: each pass of the step, and whether the page was quiet
// when it began (ms from its start).
//
// Times are for `bun run perf <case>` (dev/perf.ts): with ERGA_COST_OUT set, each step's times go to that file, a JSON
// line for each, and no test reads them.
//
// Trap: the counts are of the page's process alone. The viewer's has timers of its own (the save mark, the bars that
// hide while someone types), which land in the step or after it as the machine goes: its counts differ from run to run.
// Trap: a step starts when both processes have done no styling and no layout for three looks in a row, and while it
// runs the animations stand still (the caret's blink styles 8 elements at each of its steps). Without either, a count
// was one of two or three values.
// Trap: an answer that the page waits for (its worker's) comes inside the step or after it, as the machine goes.
// What the page writes at that answer must change nothing when nothing changed: the same text written again is a
// new node, laid out again, and `hidden` set again on a hidden element is styled again (the paper's count and its
// draft line, templates/shared/typeset/pages.js and typeset.js: 48 and 13 for 46 and 8, one gate run in ten).

import { appendFileSync } from "node:fs";
import type { CDPSession, Frame, Page } from "playwright-core";
import { PING } from "../../../contracts/room/socket";
import { expect } from "./fixtures";

export interface Cost {
  /** Elements that the page's process styled again. */
  styled: number;
  /** Layout objects that it laid out again. */
  laidOut: number;
}

interface TraceEvent {
  name: string;
  ph: string;
  pid: number;
  tid: number;
  ts: number;
  dur?: number;
  args?: { elementCount?: number; beginData?: { dirtyObjects?: number }; data?: { message?: string }; name?: string };
}

const QUIET_LOOKS = 3;
const QUIET_MS = 3000;

/**
 * That `step` costs the page in `frame` `want`: from a quiet page until `drawn` (an expression in the frame) is true, and
 * the frame after it is drawn. `name` is the case for `bun run perf`.
 */
export async function cost(name: string, frame: Frame, step: () => Promise<unknown>, drawn: string, want: Cost): Promise<void> {
  const tab = frame.page();
  const browser = tab.context().browser()!;
  const sessions: CDPSession[] = [];
  let events: TraceEvent[] = [];
  let quiet = false;
  try {
    for (const at of [tab, frame]) {
      const s = await tab.context().newCDPSession(at);
      sessions.push(s);
      await s.send("Performance.enable");
      await s.send("Animation.enable");
      await s.send("Animation.setPlaybackRate", { playbackRate: 0 });
    }
    const work = async () => {
      let n = 0;
      for (const s of sessions)
        for (const m of (await s.send("Performance.getMetrics")).metrics)
          if (m.name == "RecalcStyleCount" || m.name == "LayoutCount") n += m.value;
      return n;
    };
    for (let was = -1, same = 0, end = Date.now() + QUIET_MS; same < QUIET_LOOKS && Date.now() < end; ) {
      await frame.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))`);
      const n = await work();
      same = n == was ? same + 1 : 0;
      was = n;
      quiet = same >= QUIET_LOOKS;
    }
    await browser.startTracing(undefined, { categories: ["devtools.timeline", "toplevel"] });
    try {
      await frame.evaluate(
        `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(console.timeStamp("erga-cost-from")))))`
      );
      await step();
      await frame.evaluate(
        `new Promise((r) => (function go() { (${drawn}) ? requestAnimationFrame(() => requestAnimationFrame(() => r(console.timeStamp("erga-cost-to")))) : requestAnimationFrame(go); })())`
      );
    } finally {
      events = JSON.parse((await browser.stopTracing()).toString()).traceEvents;
    }
  } finally {
    for (const s of sessions) {
      await s.send("Animation.setPlaybackRate", { playbackRate: 1 }).catch(() => {});
      await s.detach().catch(() => {});
    }
  }
  const mark = (m: string) => events.find((e) => e.name == "TimeStamp" && e.args?.data?.message == m)!;
  const from = mark("erga-cost-from"),
    to = mark("erga-cost-to");
  const mine = events.filter((e) => e.pid == from.pid && e.ph == "X" && e.ts >= from.ts && e.ts <= to.ts);
  const sum = (kind: string, n: (e: TraceEvent) => number) => mine.filter((e) => e.name == kind).reduce((s, e) => s + n(e), 0);
  const out = {
    styled: sum("UpdateLayoutTree", (e) => e.args?.elementCount ?? 0),
    laidOut: sum("Layout", (e) => e.args?.beginData?.dirtyObjects ?? 0),
  };
  const passes = mine
    .filter((e) => e.name == "UpdateLayoutTree" || e.name == "Layout")
    .map(
      (e) =>
        `${e.name == "Layout" ? `laid out ${e.args?.beginData?.dirtyObjects ?? 0}` : `styled ${e.args?.elementCount ?? 0}`} at ${Math.round((e.ts - from.ts) / 1000)} ms`
    );
  if (process.env.ERGA_COST_OUT) {
    // The page's main thread: its busy time (its top-level tasks), and the step's whole time, to the frame drawn.
    const main = events.find((e) => e.pid == from.pid && e.name == "thread_name" && e.args?.name == "CrRendererMain")?.tid ?? from.tid;
    const busy = mine.filter((e) => e.tid == main && e.name == "ThreadControllerImpl::RunTask").reduce((s, e) => s + (e.dur ?? 0), 0);
    appendFileSync(process.env.ERGA_COST_OUT, `${JSON.stringify({ name, busyMs: busy / 1000, ms: (to.ts - from.ts) / 1000, ...out })}\n`);
  }
  expect(out, `${name}: ${passes.join(", ")}${quiet ? "" : `; the page was not quiet in ${QUIET_MS} ms before it`}`).toEqual(want);
}

/** The bytes that the tab sends on its sockets from now on, but the idle sockets' pings: `sent()` reads the sum. */
export async function socketBytes(page: Page): Promise<{ sent: () => number }> {
  const s = await page.context().newCDPSession(page);
  let n = 0;
  s.on("Network.webSocketFrameSent", (e) => {
    const { opcode, payloadData } = e.response;
    // (A text frame's payload is its text; a binary frame's, base64.)
    if (opcode == 1 && payloadData != PING) n += Buffer.byteLength(payloadData);
    else if (opcode == 2) n += Buffer.from(payloadData, "base64").length;
  });
  await s.send("Network.enable");
  return { sent: () => n };
}
