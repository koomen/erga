// Pure decision, URL-masking, failure-trace, and bounded-concurrency helpers for `bun erga live` (deploy/live/checks.ts).

import type { Page } from "playwright-core";

const AUTH_TRANSIT = /^\/(?:auth\/(?:oidc|sign-in|logout|callback)|_edge\/|oauth2\/)/;

const PASSES = "erga-pass|t|code|state";
/** The name of a query parameter whose value is a pass or a one-time code. */
export const SECRET_PARAM_NAME = new RegExp(`^(?:${PASSES})$`, "i");
/** Such a parameter in a line. Its value ends at a space or a quote too: a line holds more than its address. */
export const SECRET_PARAM = new RegExp(`([?&](?:${PASSES})=)(<masked>|[^&#\\s"'<>]*)`, "gi");
/** A share link's token (/s/#…). */
export const SHARE_TOKEN = /(\/s\/?(?:\?[^#\s]*)?#)([\w-]+)/g;

/** Masks sensitive query parameters (`erga-pass`, `t`, `code`, `state`) and a share link's token (/s/#…) in URLs before printing diagnostics. */
export const maskLiveUrl = (u: string): string => u.replace(SECRET_PARAM, "$1<masked>").replace(SHARE_TOKEN, "$1<masked>");

/** A request with no answer for this long is a stalled connection, not a slow page (the checks wait 20 s). */
export const UNANSWERED_MS = 5000;

/** A document's request that failed so had no answer either: the connection broke under it (a stall, as above). */
const LOST = /The network connection was lost/i;

/** Lightweight per-page navigation/network trace recorded on live-check pages for first-round failure diagnostics. */
export interface PageTrace {
  pendingDoc: { url: string; at: number } | null;
  lastDoc: { url: string; status: number; cl: string } | null;
  reqFailed: { type: string; url: string; err: string }[];
  pageErrors: string[];
  /** Requests the browser sent and has no answer to yet (a stalled connection: its server may have answered long ago). */
  waiting?: Map<object, { url: string; at: number }>;
  /** Documents whose connection broke with no answer ("The network connection was lost": WebKit's word for it). */
  lost?: string[];
}

export interface PageDomState {
  readyState: string;
  htmlLen: number;
  hasFrame: boolean;
  opacity: string | null;
}

const traces = new WeakMap<Page, PageTrace>();

/** Attaches idempotent main-document, request-failure, and pageerror listeners to `page` for failure diagnostics. */
export function watchPage(page: Page): PageTrace {
  const existing = traces.get(page);
  if (existing) return existing;
  const trace: PageTrace = { pendingDoc: null, lastDoc: null, reqFailed: [], pageErrors: [], waiting: new Map() };
  traces.set(page, trace);
  page.on("request", (req) => {
    trace.waiting?.set(req, { url: maskLiveUrl(req.url()), at: Date.now() });
    if (req.isNavigationRequest() && req.frame() == page.mainFrame()) {
      trace.pendingDoc = { url: maskLiveUrl(req.url()), at: Date.now() };
    }
  });
  page.on("response", (res) => {
    const req = res.request();
    trace.waiting?.delete(req);
    if (req.isNavigationRequest() && req.frame() == page.mainFrame()) {
      trace.pendingDoc = null;
      trace.lastDoc = { url: maskLiveUrl(res.url()), status: res.status(), cl: res.headers()["content-length"] ?? "" };
    }
  });
  page.on("requestfailed", (req) => {
    trace.waiting?.delete(req);
    const url = maskLiveUrl(req.url());
    if (req.isNavigationRequest() && req.frame() == page.mainFrame()) trace.pendingDoc = null;
    if (req.resourceType() == "document" && LOST.test(req.failure()?.errorText ?? "")) (trace.lost ??= []).push(url);
    if (trace.reqFailed.length < 4) {
      trace.reqFailed.push({ type: req.resourceType(), url, err: (req.failure()?.errorText ?? "failed").slice(0, 80) });
    }
  });
  page.on("pageerror", (e) => {
    if (trace.pageErrors.length < 2) trace.pageErrors.push(e.message.split("\n")[0].slice(0, 120));
  });
  return trace;
}

/** Returns the recorded trace for `page`, if `watchPage(page)` was attached. */
export const traceOf = (page: Page): PageTrace | null => traces.get(page) ?? null;

/** Formats main-document DOM and network trace into a compact single-line diagnostic suffix. */
export function formatPageTrace(trace: PageTrace | null, dom: PageDomState | null, now = Date.now()): string {
  const bits: string[] = [];
  if (dom) {
    bits.push(`dom=${dom.readyState}/${dom.htmlLen}B/iframe=${dom.hasFrame ? 1 : 0}`);
    if (dom.opacity != null && dom.opacity != "") bits.push(`opacity=${dom.opacity}`);
  }
  if (trace?.lastDoc) {
    bits.push(`doc=${trace.lastDoc.status}${trace.lastDoc.cl ? `(${trace.lastDoc.cl}B)` : ""}`);
  }
  if (trace?.pendingDoc) {
    bits.push(`pending=${trace.pendingDoc.url}(${Math.max(0, now - trace.pendingDoc.at)}ms)`);
  }
  if (trace?.reqFailed.length) {
    // Three, each address its host and path cut short, and how many more: the line is cut at 300 characters.
    const fails = trace.reqFailed;
    const shown = fails.slice(0, 3).map((f) => `${f.type} ${shortAddress(f.url)}:${f.err}`);
    bits.push(`reqfail=${fails.length}[${[...shown, ...(fails.length > 3 ? [`+${fails.length - 3}`] : [])].join("; ")}]`);
  }
  // (2026-12-10 23:01Z: the cold link's empty frame was this; the Worker had answered each of those scripts in ms.)
  // A document whose connection was lost had no answer too, and counts as one (the merger counts unanswered= as a stall).
  // It goes first, as the stall note does: the line is cut at 300 characters, and the addresses are long.
  const unanswered = waitingSince(trace, now);
  const lost = trace?.lost ?? [];
  if (unanswered.length || lost.length)
    bits.unshift(
      `unanswered=${unanswered.length + lost.length}(${unanswered.length ? `oldest ${now - unanswered[0]!.at}ms: ${unanswered[0]!.url}` : `connection lost: ${lost[0]}`})`
    );
  if (trace?.pageErrors.length) {
    bits.push(`pageerr=[${trace.pageErrors.join("; ")}]`);
  }
  return bits.length ? ` (${bits.join(", ")})` : "";
}

/** An address as host and path, cut to 60 characters. */
const shortAddress = (url: string) => {
  let at = url;
  try {
    const u = new URL(url);
    at = u.host + u.pathname;
  } catch {}
  return at.length > 60 ? `${at.slice(0, 59)}…` : at;
};

const waitingSince = (trace: PageTrace | null, now: number) =>
  [...(trace?.waiting?.values() ?? [])].filter((w) => now - w.at >= UNANSWERED_MS).sort((a, b) => a.at - b.at);

/** The request the page has waited on longest, if it waited UNANSWERED_MS or more: what a stall probe asks again. */
export const oldestWaiting = (trace: PageTrace | null, now = Date.now()) => waitingSince(trace, now)[0] ?? null;

/**
 * What a stall probe asks: the stalled address's server at /api/health, never the address itself. The address may
 * carry a one-time code (a sign-in callback's code and state, a share link's token), and asking it again replays it.
 */
export const probeAddress = (url: string) => `${new URL(url).origin}/api/health`;

/** How long a stall probe waits for each answer. */
export const STALL_PROBE_MS = 5000;

/**
 * What the stalled address's server answered after a stall: its /api/health (probeAddress) from this runner and from a
 * fresh context of the page's browser, and its home page (/) in a new page of the stalled page's own context.
 */
export interface StallProbe {
  name: string;
  runner: { status: number; ms: number } | null;
  browser: { status: number; ms: number } | null;
  same: { status: number; ms: number } | null;
  /** The stalled page's own script (an evaluate of 1): none when its page's process is stuck. */
  script: { ms: number } | null;
}

/**
 * Whose stall it was: the server's (or the network's) when the runner has no answer, the browser's when a fresh
 * context of it has none, the stalled page's own context's (its cookies, its service worker) when only a page of that
 * context has none, else one connection's. (2026-12-11 00:22Z, 01:37Z: the Worker answered the goto in 220-300 ms,
 * and the page stayed at about:blank.) Its page's script tells a stuck page process (02:00Z: /documents stopped
 * after its first three files, and no page of that context loaded) from a stuck network.
 */
export function stallNote(p: StallProbe): string {
  const said = (a: StallProbe["runner"]) => (a ? `${a.status} in ${a.ms}ms` : `none in ${STALL_PROBE_MS / 1000}s`);
  const whose = !p.runner ? "server" : !p.browser ? p.name : !p.same ? "context" : "connection";
  return `stall=${whose}(health: runner ${said(p.runner)}, fresh ${p.name} ${said(p.browser)}; / in its context ${said(p.same)}; its script ${p.script ? `in ${p.script.ms}ms` : `none in ${STALL_PROBE_MS / 1000}s`})`;
}

/** How often the run's own tick comes when nothing stops it (session.ts, the pause meter). */
export const TICK_MS = 250;

/** A pause of the run's event loop: when its late tick came, and how late. */
export interface Pause {
  at: number;
  ms: number;
}

/** The longest pause of the run's event loop that overlaps from..to (0: none). */
export const longestPause = (pauses: readonly Pause[], from: number, to: number) =>
  Math.max(0, ...pauses.filter((p) => p.at >= from && p.at - p.ms <= to).map((p) => p.ms));

/**
 * A check's words for a pause of the run itself (2026-12-10 23:01Z, 2026-12-11 00:22Z: one server's run sent nothing
 * for 8-16 s, all its browsers at once, and its checks then read their pages as stalled). Under 1 s says nothing.
 */
export const pauseNote = (ms: number) => (ms >= 1000 ? `run paused ${(ms / 1000).toFixed(1)}s` : "");

/** Match the committed page with its main document response. Keep callback parameters out of the report. */
export function albLanding(origin: string, current: string, last: PageTrace["lastDoc"]) {
  if (!last) return null;
  const page = new URL(current);
  const answer = new URL(last.url);
  if (page.origin != origin || answer.origin != origin || page.pathname != answer.pathname) return null;
  if (page.pathname == "/oauth2/idpresponse") return `callback ${last.status}`;
  return page.pathname == "/documents" ? `Documents ${last.status}` : null;
}

/** Tracks OAuth/ALB callback responses on `page` so sign-in and cold-link bail out immediately on 4xx/5xx. */
export function watchCallback(page: Page, origin: string) {
  let answer: { status: number; ray: string; body: string } | null = null;
  page.on("response", (res) => {
    try {
      const u = new URL(res.url());
      if (u.origin == origin && (u.pathname == "/_edge/callback" || u.pathname == "/oauth2/idpresponse")) {
        const status = res.status();
        // The CDN's ray names this answer in its logs: a page that is not ours (a 409 at 21:28Z) came from there.
        const ray = res.headers()["cf-ray"] ?? "";
        answer = { status, ray, body: "" };
        void res
          .text()
          .then((t) => {
            // An HTML page is read for its words: its markup's first 200 characters can be comments alone.
            const words = t.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>|<[^>]*>/gi, " ");
            answer = { status, ray, body: words.replace(/\s+/g, " ").trim().slice(0, 200) };
          })
          .catch(() => {});
      }
    } catch {
      /* ignore non-URL responses */
    }
  });
  return {
    failed: () => (answer?.status ?? 0) >= 400,
    detail: async () => {
      const body = (await page.innerText("body", { timeout: 2000 }).catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
      const text = answer?.body || body;
      if (!answer) return text ? ` (${text})` : "";
      return ` (callback ${answer.status}${answer.ray ? `, ray ${answer.ray}` : ""}${text ? `: ${text}` : ""})`;
    },
  };
}

/** Whether a browser navigating to sign in reached `issuer`, already landed at `doneAt`, or is still in transit. */
export function issuerLanding(rawUrl: string, o: { origin: string; issuer: string; doneAt?: string }): "issuer" | "done" | null {
  try {
    const u = new URL(rawUrl);
    if (u.origin == o.issuer) return "issuer";
    if (
      o.doneAt &&
      u.origin == o.origin &&
      !AUTH_TRANSIT.test(u.pathname) &&
      (u.pathname.startsWith(o.doneAt) || u.pathname == "/auth/username")
    )
      return "done";
  } catch {}
  return null;
}

/** Masks sensitive OAuth callback query parameters (`code`, `state`) before printing a URL in diagnostics. */
export function maskCallbackUrl(raw: string): string {
  try {
    const u = new URL(raw);
    for (const k of ["code", "state"]) if (u.searchParams.has(k)) u.searchParams.set(k, "<masked>");
    return u.toString();
  } catch {
    return raw;
  }
}

/** Pure decision for the frame stylesheet check: every browser must load style.css with parent-fetch. */
export function frameCssResult(o: { h1Color: string }): { ok: true; note: string } | { ok: false; error: string } {
  if (o.h1Color != "rgb(0, 128, 128)")
    return { ok: false, error: `style.css did not apply in frame (h1 color: ${o.h1Color || "missing"})` };
  return { ok: true, note: "CSS ok" };
}

/** Removes `id` from `tokens` by value (safe under concurrent checks pushing/revoking tokens). */
export function removeToken(tokens: string[], id: string): void {
  const idx = tokens.indexOf(id);
  if (idx >= 0) tokens.splice(idx, 1);
}

/** Runs async tasks with at most `concurrency` active at once, draining in order. */
export async function runPool(tasks: (() => Promise<void>)[], concurrency: number): Promise<void> {
  const queue = [...tasks];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await next();
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), queue.length) }, worker));
}

/** Per-host concurrency budget: Cloudflare scales horizontally; single-node AWS EC2 `celld` keeps gentle concurrency. */
export function liveConcurrency(isAwsHost: boolean): {
  browserParallel: boolean;
  overlapOnceWithBrowsers: boolean;
  phase1Concurrency: number;
  cleanupConcurrency: number;
} {
  return isAwsHost
    ? { browserParallel: true, overlapOnceWithBrowsers: true, phase1Concurrency: 3, cleanupConcurrency: 4 }
    : { browserParallel: true, overlapOnceWithBrowsers: true, phase1Concurrency: 3, cleanupConcurrency: 6 };
}
