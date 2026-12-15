// One run of the live checks (deploy/live/checks.ts), and what each check does as a test person: the run's report,
// the sign-in at the issuer, a person's tool call from their page, a new document, a document's frame, and what a
// page's frames show when a check fails.

import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserContext, Page } from "playwright-core";
import type { AwsEntry, Entry } from "../cli/config.ts";
import type { Evidence } from "./evidence.ts";
import {
  formatPageTrace,
  issuerLanding,
  maskCallbackUrl,
  maskLiveUrl,
  longestPause,
  oldestWaiting,
  type Pause,
  pauseNote,
  probeAddress,
  STALL_PROBE_MS,
  stallNote,
  TICK_MS,
  traceOf,
  watchCallback,
  watchPage,
} from "./helpers.ts";
import { type Live, type Person } from "./setup.ts";

export const WAIT = 20_000;

/** `sec`: the seconds the check took (`timed`; a failed one's include keeping its evidence), for the telemetry row. */
export type Ok = { ok: boolean | null; note: string; sec?: number };
export const pass = (note = ""): Ok => ({ ok: true, note });
export const fail = (note: string): Ok => ({ ok: false, note });
export const secondsSince = (t: number) => Math.round((Date.now() - t) / 100) / 10;
/** A check's result with the seconds it took. */
export const timed = async (body: () => Promise<Ok>): Promise<Ok> => {
  const t = Date.now();
  return { ...(await body()), sec: secondsSince(t) };
};

/** The run's lines, as they come. */
export class Report {
  rows: { check: string; browser: string; ok: boolean | null; note: string; sec?: number }[] = [];
  add(check: string, browser: string, r: Ok) {
    this.rows.push({ check, browser, ...r });
    const mark = r.ok == null ? "SKIP" : r.ok ? "PASS" : "FAIL";
    console.log(`${mark}  ${browser ? `[${browser}] ` : ""}${check}${r.note ? `: ${r.note}` : ""}`);
  }
}

/** A row's name in the run's telemetry row. */
export const rowName = (r: { check: string; browser: string }) => `${r.check}${r.browser ? ` (${r.browser})` : ""}`;
/** Each timed check's seconds, by its name: a slow run's telemetry row names its check. */
export const checkSeconds = (rows: Report["rows"]): Record<string, number> =>
  Object.fromEntries(rows.flatMap((r) => (r.sec == null ? [] : [[rowName(r), r.sec]])));

/** One instance's run: its file, its addresses, and what the run made. */
export interface Run {
  l: Live;
  /** The .erga folder: the instance's file is in it (setPending). */
  dir: string;
  entry: Entry | null;
  aws: AwsEntry | null;
  origin: string;
  issuer: string;
  report: Report;
  stamp: string;
  docs: string[];
  tokens: string[];
  /** Where its failed checks keep their traces (evidence.ts). */
  evidence: Evidence;
}

export const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);

/** Summarises every frame's masked URL, body text, DOM state, and recorded network/navigation trace for failure diagnostics. */
export async function describeFrames(page: Page): Promise<string> {
  const dom = await page
    .evaluate(() => ({
      readyState: document.readyState,
      htmlLen: document.documentElement?.outerHTML.length ?? 0,
      hasFrame: !!document.getElementById("frame"),
      opacity: document.getElementById("frame")?.style.opacity ?? null,
    }))
    .catch(() => null);
  const parts = await Promise.all(
    page.frames().map(async (f) => {
      const text = (await f.innerText("body", { timeout: 2000 }).catch(() => "<unreadable>")).replace(/\s+/g, " ").trim().slice(0, 140);
      return `${maskLiveUrl(f.url())} [${JSON.stringify(text)}]`;
    })
  );
  const trace = traceOf(page);
  const stalled = oldestWaiting(trace);
  // The note goes first: a check's line is cut at 300 characters (short), and the addresses after it are long (2026-12-11 01:37Z).
  const stall = stalled ? `${stallNote(await probeStall(page, stalled.url))} ` : "";
  return `${stall}${parts.join(" | ")}${formatPageTrace(trace, dom)}`;
}

/** Asks a stalled address's server (helpers.ts, StallProbe): never the address itself, which may hold a one-time code. */
async function probeStall(page: Page, stalledUrl: string) {
  const timed = async (ask: () => Promise<number>) => {
    const at = Date.now();
    const status = await Promise.race([ask(), new Promise<null>((r) => setTimeout(() => r(null), STALL_PROBE_MS))]).catch(() => null);
    return status == null ? null : { status, ms: Date.now() - at };
  };
  const visit = async (ctx: BrowserContext, url: string) => {
    const p = await ctx.newPage();
    try {
      return (await p.goto(url, { waitUntil: "commit", timeout: STALL_PROBE_MS }))?.status() ?? 0;
    } finally {
      void p.close().catch(() => {});
    }
  };
  const health = probeAddress(stalledUrl);
  const browser = page.context().browser();
  const [runner, fresh, same, script] = await Promise.all([
    timed(() => fetch(health, { redirect: "manual", signal: AbortSignal.timeout(STALL_PROBE_MS) }).then((r) => r.status)),
    timed(async () => {
      const ctx = await browser!.newContext();
      try {
        return await visit(ctx, health);
      } finally {
        void ctx.close().catch(() => {});
      }
    }),
    timed(() => visit(page.context(), `${new URL(stalledUrl).origin}/`)),
    timed(() => page.evaluate(() => 1)),
  ]);
  return {
    name: browser?.browserType().name() ?? "browser",
    runner,
    browser: browser ? fresh : null,
    same,
    script: script && { ms: script.ms },
  };
}

/** What a check's gotos had to do twice (gotoPage), for its line: one list per check, as checks run side by side. */
const gotoNotes = new AsyncLocalStorage<string[]>();

/** The run's own pauses: each tick of TICK_MS that came 250 ms or more late. */
const pauses: Pause[] = [];
let meter: ReturnType<typeof setInterval> | null = null;

/** The longest pause of this run's event loop from `from` until now (the live row's maxPauseMs). */
export function runPausedSince(from: number): number {
  return longestPause(pauses, from, Date.now());
}

/** Starts the pause meter, once: a tick every TICK_MS; one that comes late says how long the run stood still. */
export function meterPauses(): void {
  if (meter) return;
  let last = Date.now();
  meter = setInterval(() => {
    const now = Date.now();
    if (now - last - TICK_MS >= 250) pauses.push({ at: now, ms: now - last - TICK_MS });
    last = now;
  }, TICK_MS);
  meter.unref();
}

/** Runs one check's body; its line says which of its gotos was tried a second time, and how long the run stood still. */
export async function withCheckNotes(body: () => Promise<Ok>): Promise<Ok> {
  meterPauses();
  const notes: string[] = [];
  const from = Date.now();
  const r = await gotoNotes.run(notes, body);
  const paused = pauseNote(runPausedSince(from));
  if (paused) notes.push(paused);
  return notes.length ? { ...r, note: [r.note, ...notes].filter(Boolean).join("; ") } : r;
}

/**
 * `page.goto` that watches network/navigation state and reports target URL, frames, and trace on timeout or failure.
 * Firefox, under load, aborts a new tab's first goto before the server is asked (NS_ERROR_ABORT, no answer at all:
 * 2026-12-09 22:18Z, 2026-12-10 13:41Z). That goto is tried once more, and the check's line says so; an answer, or
 * any other error, is never tried again.
 */
export async function gotoPage(page: Page, url: string): Promise<void> {
  const trace = watchPage(page);
  for (let again = true; ; again = false) {
    const before = trace.lastDoc;
    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      return;
    } catch (e) {
      if (again && /NS_ERROR_ABORT/.test(short(e)) && trace.lastDoc === before) {
        gotoNotes.getStore()?.push(`goto ${maskLiveUrl(url)} tried twice: the browser aborted the first before any answer`);
        continue;
      }
      throw new Error(`goto ${maskLiveUrl(url)}: ${short(e)} — frames: ${await describeFrames(page)}`);
    }
  }
}
export async function until<T>(ready: () => T | Promise<T>, ms = WAIT): Promise<T | null> {
  for (const end = Date.now() + ms; ; ) {
    const v = await Promise.resolve()
      .then(ready)
      .catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** The instance's Worker, by the name of its issuer (setup.ts: erga-live-<Worker>). */
export const workerName = (run: Run) => run.l.issuer.worker.replace(/^erga-live-/, "");

/** The issuer's form, as a person fills it: their name, the password. False: no form showed. */
export async function atIssuer(run: Run, page: Page, who: Person | "cancel", doneAt?: string): Promise<boolean> {
  const landed = await until(async () => {
    const at = issuerLanding(page.url(), { origin: run.origin, issuer: run.issuer, doneAt });
    if (at == "issuer") return (await page.locator("input[name=who]").isVisible()) ? "form" : null;
    return at;
  });
  if (landed != "form") return false;
  await page.fill("input[name=who]", who);
  await page.fill("input[name=pass]", run.l.password);
  await page.click("#go", { noWaitAfter: true });
  return true;
}

/** Back on the instance, at `path` (a prefix of the path): or null. Bails early when `aborted()` turns true. */
export const backAt = (run: Run, page: Page, path: string, aborted?: () => boolean) =>
  until(() => {
    if (aborted?.()) return "aborted";
    const u = new URL(page.url());
    return u.origin == run.origin && u.pathname.startsWith(path) ? u.pathname : null;
  }).then((v) => (v == "aborted" ? null : v));

/** Completes the first-sign-in username step when `usernames` is `choose`, or waits until landing at `next`. */
export async function finishUsername(run: Run, page: Page, who: Person, next: string, aborted?: () => boolean): Promise<void> {
  const at = await until(() => {
    if (aborted?.()) return "aborted";
    const u = new URL(page.url());
    return u.origin != run.origin ? null : u.pathname == "/auth/username" ? "username" : u.pathname.startsWith(next) ? "in" : null;
  });
  if (at == "username") {
    await page.fill("#username", who);
    await page.click("form.username button[type=submit]");
  }
}

/** Signs `who` in from a new page of `context`, at `next`: whether the issuer showed its form. Throws when it doesn't end at `next`. */
export async function signIn(run: Run, context: BrowserContext, who: Person, next = "/documents"): Promise<{ page: Page; form: boolean }> {
  const page = await context.newPage();
  const cb = watchCallback(page, run.origin);
  const start = run.l.mode == "open" ? `/auth/oidc?next=${encodeURIComponent(next)}` : next;
  await gotoPage(page, run.origin + start);
  const form = await atIssuer(run, page, who, next);
  // A new member's first sign-in, where the setting usernames is choose: they choose their name, as a person does.
  await finishUsername(run, page, who, next, cb.failed);
  if (cb.failed() || !(await backAt(run, page, next, cb.failed))) {
    throw new Error(`${who}'s sign-in ended at ${maskCallbackUrl(page.url())}${await cb.detail()}`);
  }
  return { page, form };
}

/** A tool of the instance (POST /api/tools/<name>), as the person of `page` runs it from the site's own page. */
export async function tool<T = Record<string, unknown>>(run: Run, page: Page, name: string, args: Record<string, unknown>): Promise<T> {
  const r = await page.request.post(`${run.origin}/api/tools/${name}`, { headers: { Origin: run.origin }, data: args });
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: T; error?: string };
  if (!r.ok() || body.ok === false) throw new Error(`${name}: ${r.status()} ${body.error ?? ""}`);
  return body.result as T;
}

/** A document of `page`'s person, with an editable paragraph, an image, a stylesheet, a linked page and a PDF: its address and id. */
export async function newDoc(run: Run, page: Page, what: string, own = false): Promise<{ address: string; id: string; marker: string }> {
  const uniq = Buffer.from(crypto.getRandomValues(new Uint8Array(3))).toString("hex");
  const marker = `Live check ${what} ${run.stamp} ${uniq}`;
  const pdf =
    "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
  const made = await tool<{ id: string; address: string }>(run, page, "create_document", {
    title: marker,
    files: {
      "index.html": `<!doctype html><link rel="stylesheet" href="style.css"><h1>${marker}</h1><p id="body">Ready to edit.</p><p><img id="img" src="dot.svg" width="24" height="24" alt="dot"> <a id="next" href="other.html">Other page</a> <a id="pdf" href="file.pdf">PDF</a></p>`,
      "other.html": `<!doctype html><h1>Other ${marker}</h1>`,
      "style.css": "h1 { color: teal }",
      "dot.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="teal"/></svg>`,
      "file.pdf": pdf,
    },
  });
  if (!own) run.docs.push(made.id);
  return { address: new URL(made.address, run.origin).pathname, id: made.id, marker };
}

/** The frame of a document's page in `page` (the viewer's), once it shows `text`; or null. */
export const docFrame = (page: Page, text: string, ms = WAIT) =>
  until(async () => {
    for (const f of page.frames()) {
      if (f == page.mainFrame()) continue;
      if ((await f.innerText("body").catch(() => "")).includes(text)) return f;
    }
    return null;
  }, ms);

/** Whether `page` shows a way to sign in (the instance's page, or the issuer's form). */
export const asksSignIn = async (run: Run, page: Page) =>
  new URL(page.url()).origin == run.issuer ||
  new URL(page.url()).pathname.startsWith("/auth/") ||
  /Sign in to open this document|Continue with /.test(await page.innerText("body").catch(() => ""));
