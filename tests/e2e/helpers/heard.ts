// What a step's tabs heard from the server, for a wait that fails: said with the failure, so that the run's log names
// what was lost. A wait that times out says only what the page did not show: not whether a request was refused, got no
// answer, or was never made, nor whether the server's news came. The failure's screen and the server's output go with
// the run's folder, and a flaky failure does not come again when asked (tokens.e2e.ts, 4 December: a click's rows
// that never came, and a box changed in a second tab that the first never showed; neither failed again in 580 rounds
// with the tabs and the server slowed).
//
// For every tab of the test's browser context (a journey's second tab too), from the step's start:
//   - a request that was refused (400 and up) or failed;
//   - a request of the page's scripts with no answer yet, and since when;
//   - each socket: open or closed, how many messages it heard, the last one and when;
//   - a console error or an uncaught error;
//   - the server, asked now: how long a fresh request for a static file takes, and its processes (vite, workerd) with
//     their state and CPU time, so a note tells a server that went quiet (B: every request and socket silent, 12-12:
//     6 to 17 s) from one request that got no answer from a server that is up (A: steady.e2e's DELETE after a reset,
//     12-12 and 12-14). A stopped process shows state T: a gate paused it;
//   - for a request to the agent's panel with no answer: the server's lines on the agent's requests since it was asked
//     (worker/agent-trace.ts): each route's answer, each call to the person's agent object as the Worker heard it
//     return, and its end inside the object, so A says which side lost the answer.

import { spawnSync } from "node:child_process";
import { loadavg } from "node:os";
import type { BrowserContext, Page, Request } from "playwright-core";
import { descendants } from "../../../dev/workflow/pid";
import { PING, PONG } from "../../../contracts/room/socket";
import { agentTrace } from "./server";

interface Heard {
  context: BrowserContext;
  /** When the step started: older lines are another step's. */
  from: number;
  lines: [at: number, text: string][];
  waiting: Map<Request, [at: number, what: string]>;
  sockets: { what: string; n: number; at: number; last: string; closed: boolean }[];
}

const all = new WeakMap<BrowserContext, Heard>();
let now: Heard | null = null;

const path = (url: string) => url.replace(/^\w+:\/\/[^/]+/, "").slice(0, 120);

/** A step starts in `context`: its tabs are heard from here on (from the context's first step), and the failure's note starts here. */
export function hear(context: BrowserContext): void {
  let h = all.get(context);
  if (!h) {
    const made: Heard = (h = { context, from: 0, lines: [], waiting: new Map(), sockets: [] });
    all.set(context, made);
    const tab = (p: Page | null) => `tab ${p ? context.pages().indexOf(p) + 1 : "?"}`;
    const of = (r: Request) => {
      try {
        return tab(r.frame().page());
      } catch {
        return tab(null);
      }
    };
    const say = (text: string) => made.lines.push([Date.now(), text.slice(0, 300)]);
    context.on("request", (r) => {
      if (/^(fetch|xhr)$/.test(r.resourceType())) made.waiting.set(r, [Date.now(), `${of(r)}: ${r.method()} ${path(r.url())}`]);
    });
    context.on("requestfinished", (r) => made.waiting.delete(r));
    context.on("requestfailed", (r) => {
      made.waiting.delete(r);
      const why = r.failure()?.errorText ?? "failed";
      if (why != "net::ERR_ABORTED") say(`${of(r)}: ${why} ${r.method()} ${path(r.url())}`);
    });
    context.on("response", (r) => {
      if (r.status() >= 400) say(`${of(r.request())}: ${r.status()} ${r.request().method()} ${path(r.url())}`);
    });
    context.on("console", (m) => {
      if (m.type() == "error") say(`${tab(m.page())}: console.error: ${m.text()}`);
    });
    context.on("weberror", (e) => say(`${tab(e.page())}: ${e.error().message}`));
    const sockets = (p: Page) =>
      p.on("websocket", (ws) => {
        const s = { what: `${tab(p)}: socket ${path(ws.url())}`, n: 0, at: Date.now(), last: "", closed: false };
        // (A tab that loads again opens its sockets again: the ones of the page before count no more.)
        made.sockets = [...made.sockets.filter((x) => x.what != s.what), s];
        ws.on("framereceived", (f) => {
          const text = String(f.payload);
          if (text == PING || text == PONG) return;
          s.n++;
          s.at = Date.now();
          s.last = text.slice(0, 200);
        });
        ws.on("close", () => {
          s.closed = true;
          s.at = Date.now();
        });
      });
    context.pages().forEach(sockets);
    context.on("page", sockets);
  }
  h.from = Date.now();
  now = h;
}

/** For a wait that failed: what the step's tabs heard, or nothing to say. */
export async function heardNote(): Promise<string> {
  const h = now;
  if (!h) return "";
  const t = Date.now(),
    ago = (at: number) => `${t - at} ms ago`;
  const out = [
    ...h.lines.filter(([at]) => at >= h.from).map(([at, text]) => `${text} (${ago(at)})`),
    ...[...h.waiting.values()].filter(([at]) => t - at > 1000).map(([at, what]) => `${what}: no answer yet, asked ${ago(at)}`),
    ...h.sockets
      .filter((s) => !s.closed || s.at >= h.from)
      .map((s) =>
        s.closed ? `${s.what}: closed ${ago(s.at)}` : `${s.what}: open, heard ${s.n}${s.n ? `, the last ${ago(s.at)}: ${s.last}` : ""}`
      ),
  ];
  const server = await serverNow(h.context);
  // A request to the agent's panel with no answer: what the server said of the agent's requests since it was asked.
  const agent = [...h.waiting.values()].filter(([at, what]) => t - at > 1000 && / \/api\/agent\b/.test(what)).map(([at]) => at);
  const origin = originOf(h.context);
  const traced = agent.length && origin ? agentTrace(origin).filter(([at]) => at >= Math.min(...agent) - 1000) : [];
  return (
    (out.length ? `\nwhat the step's tabs heard:\n${out.slice(-30).join("\n")}` : "") +
    (traced.length
      ? `\nthe server's agent requests since:\n${traced
          .slice(-30)
          .map(([at, what]) => `${what} (${ago(at)})`)
          .join("\n")}`
      : "") +
    (server.length ? `\nthe server, asked now:\n${server.join("\n")}` : "")
  );
}

/** The step's server: its root, from a tab's address. */
const originOf = (context: BrowserContext) =>
  context
    .pages()
    .map((p) => /^http:\/\/127\.0\.0\.1:\d+/.exec(p.url())?.[0])
    .find(Boolean);

/**
 * The step's server, asked now (a wait failed): a fresh request's time, and, if it was slow (over 1 s) or refused, the
 * server's processes. (Only then: finding them blocks the worker for some 200 ms at load 30, and a few waits fail on
 * purpose, as openAgent's for a panel that did not open by itself.) Nothing for a tab with no server.
 */
async function serverNow(context: BrowserContext): Promise<string[]> {
  const origin = originOf(context);
  if (!origin) return [];
  const t = Date.now();
  const answer = await fetch(`${origin}/logo.png`, { signal: AbortSignal.timeout(3000) }).then(
    async (r) => (await r.arrayBuffer(), `answered ${r.status}`),
    (e: Error) => (e.name == "TimeoutError" ? "no answer" : e.message)
  );
  const ms = Date.now() - t;
  const said = `GET /logo.png ${answer} in ${ms} ms; the machine's load ${loadavg()
    .map((x) => x.toFixed(0))
    .join(" ")}`;
  if (answer == "answered 200" && ms <= 1000) return [said];
  const port = origin.split(":")[2];
  const listen = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 5000 }).stdout ?? "";
  const pids = [...new Set(listen.split("\n").filter(Boolean).map(Number))].flatMap((p) => [p, ...descendants(p)]);
  const ps = pids.length
    ? (spawnSync("ps", ["-o", "pid=,stat=,%cpu=,time=,comm=", "-p", pids.join(",")], { encoding: "utf8", timeout: 5000 }).stdout ?? "")
        .split("\n")
        .map((l) =>
          l
            .trim()
            .replace(/\s+/g, " ")
            .replace(/ \S*\/(?=[^/ ]+$)/, " ")
        )
        .filter(Boolean)
    : [];
  return [said, ...ps.map((l) => `process (pid state %cpu time name): ${l}`)];
}

/** `e`, a wait's failure, with the note. */
export async function withHeard(e: unknown): Promise<unknown> {
  if (e instanceof Error && !/what the step's tabs heard|the server, asked now/.test(e.message)) e.message += await heardNote();
  return e;
}
