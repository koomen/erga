// Histories of `client.live.release-and-reload` (./live-runtime.ts), each with its model: when an open page asks the
// server about its code and what it does with the answer ("asks"), and what the corner of the page says while a
// connection is down or the person is signed out ("said").

import { Schema } from "effect";
import type { Live } from "../../../client/live/client.ts";
import { mountLive } from "../../../client/live/live.ts";
import { MISS_MS } from "../../../client/live/release-state.ts";
import { FakeElement, type FakeDocument, type LiveHarness, withLiveEnv } from "./live-dom-harness.ts";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A stylesheet's element: its address is its attribute, and a copy of it is one more. */
class Sheet extends FakeElement {
  constructor(doc: FakeDocument, href: string) {
    super(doc, "link");
    Object.defineProperty(this, "href", { get: () => this.attrs.get("href") ?? "", set: (v: string) => void this.attrs.set("href", v) });
    this.setAttribute("rel", "stylesheet");
    this.href = href;
  }
  override cloneNode(): FakeElement {
    return new Sheet(this.doc, this.href);
  }
}

let loads = 0;
/** live.ts as a page loads it: a copy of its own, which mounts itself. */
export const loadLive = (): Promise<unknown> => {
  const path = "../../../client/live/live.ts";
  return import(`${path}?load=${++loads}`);
};

// ================================================================ asks

const OLD = {
  "style.css": "/_erga/style-aaaa1111.css",
  "main.js": "/_erga/main-aaaa1111.js",
  "frame.js": "/_erga/frame-aaaa1111.js",
  "admin.js": "/_erga/admin-aaaa1111.js",
};
const NEW_STYLE = "/_erga/style-bbbb2222.css";
/** The editor's file that didn't load in the page (`missed`), on the pages origin. */
const MISSED = "https://pages.example.com/_erga/chunk-aaaa1111.js";
/** A second file that didn't load, which the server truly lacks (`file`: "one of two comes"). */
const MISSED_TOO = "https://pages.example.com/_erga/chunk-cccc3333.js";
/** The release changes this long after the page loaded; in a deploy that rolls out, a moment after the page asks. */
const CHANGE_AT = 5000;
const ROLLS_OUT_MS = 5000;
/** The page is watched this long after it had its reason to ask. */
const WATCH_MS = 70_000;
const KNOB_MS = 7000;

export const AsksSchema = Schema.Struct({
  kind: Schema.Literal("asks"),
  /** The page says which inline code it carries. */
  meta: Schema.Boolean,
  signedIn: Schema.Boolean,
  /** What the new release changed: files this page uses, its inline code, the release's name. (It always changes a file the page doesn't use.) */
  changed: Schema.Struct({
    style: Schema.Boolean,
    main: Schema.Boolean,
    frame: Schema.Boolean,
    page: Schema.Boolean,
    version: Schema.Boolean,
  }),
  /** The server has the new release; or fails, with the new release in its answer; or still answers with the old one at first. */
  answers: Schema.Literals(["new", "error", "old first"]),
  /**
   * A file of the editor's that didn't load (`missed`): it comes when asked again; or the server truly lacks it; or of two
   * that didn't load, only one comes; or the second ask has no answer (offline again); or it comes in part (206: any
   * 2xx is the file); or the answer is 304 (no file: an ask past the browser's copies has none to keep).
   */
  file: Schema.Literals(["comes", "gone", "one of two comes", "no answer", "comes in part", "304"]),
  by: Schema.Union([
    Schema.Struct({ what: Schema.Literal("poll"), every: Schema.Literals(["minute", "knob"]) }),
    Schema.Struct({ what: Schema.Literal("shown"), hiddenMs: Schema.Literals([20_000, 30_000, 30_001, 65_000]) }),
    Schema.Struct({
      what: Schema.Literal("connection"),
      was: Schema.Literals(["new", "up", "down", "gone"]),
      now: Schema.Literals(["up", "down", "gone", "left"]),
    }),
    /** A script says that one of the editor's files didn't load in the page. */
    Schema.Struct({ what: Schema.Literal("missed") }),
    /**
     * The page says that one of the editor's files didn't load in it (`pageMissed`): true or not, a document's own
     * script can say it, as each load of the page would. `finds`: what the tab's own ask for the file gets: the file;
     * an answer that it isn't there (then later asks as `file` says); or no answer (the page waited until the browser
     * was offline: oracle-layout, 2026-12-11; later asks as `file` says).
     */
    Schema.Struct({ what: Schema.Literal("page"), finds: Schema.Literals(["it", "nothing", "no answer", 500, 403, 304]) }),
    Schema.Struct({
      what: Schema.Literal("request"),
      to: Schema.Literals(["api", "page", "elsewhere"]),
      as: Schema.Literals(["text", "url", "request"]),
      answer: Schema.Literals([200, 400, 401, 404, 500, 502, "TypeError", "AbortError", "TimeoutError"]),
      token: Schema.Boolean,
      omit: Schema.Boolean,
    }),
  ]),
});
export type Asks = typeof AsksSchema.Type;

const pollMs = (h: Asks) => (h.by.what == "poll" && h.by.every == "knob" ? KNOB_MS : 60_000);
/** When the page has its reason to ask: its first poll after the change, or 100 s in. */
const reasonAt = (h: Asks) => (h.by.what == "poll" ? pollMs(h) : 100_000);
/** (A tab that is hidden and shown again: the release comes while it is hidden, after its ask as it was hidden.) */
const newFrom = (h: Asks) =>
  h.answers == "old first" ? reasonAt(h) + ROLLS_OUT_MS : h.by.what == "shown" ? reasonAt(h) - h.by.hiddenMs + 1000 : CHANGE_AT;

/**
 * The page asks every minute, as it is hidden, when shown again after more than 30 s, when a connection that was down is up
 * (then again 10 s and 60 s later), and when a request fails as a server going away fails. It asks for the page's own
 * inline code too only for the last two reasons or when the release's name changed. A new stylesheet alone is taken in
 * place; any other change of a file it uses, or of its inline code, reloads it; an answer that fails does nothing. A
 * 401 to the page's own request, made as the signed-in person, signs the page out. A script whose page couldn't load
 * one of the editor's files (Pete's, 2026-12-10) has it ask as a connection back up does: it reloads only for another
 * release in an answer, never when no answer comes (offline: the live check's round of 2026-12-10). An answer with the
 * page's own release, 10 s or more after the miss, has it ask for the file again, and reload when it comes (Pete's,
 * 2026-12-11: a chunk that the old version, still answering as a release rolled out, didn't have), once every file
 * that didn't load comes. A file the server truly lacks, or an ask with no answer, reloads nothing (loading again would
 * not bring it). The file is asked for without the person's cookies, ever (an Erga file is anyone's). The page's word
 * that a file didn't load is a request that failed, each time: it reloads for another release only, never for its own
 * (oracle-layout, 2026-12-11: a document's script said so of a present file, and every reader's tab reloaded, again
 * and again). The tab asks for that file itself: when it isn't there, the page's word is a miss as a script of Erga's
 * says it.
 */
/** A file that didn't load, as the tab saw it: told so by a script of Erga's, or by the page, when the tab's own ask fails. */
const missedOf = (by: Asks["by"]) => by.what == "missed" || (by.what == "page" && by.finds == "nothing");

export function asksModel(h: Asks) {
  const at = reasonAt(h);
  const asks: { at: number; strong: boolean }[] = [];
  let signedOut = false;
  let gave: string | null = null;
  const by = h.by;
  if (by.what == "poll") for (let t = at; t <= at + WATCH_MS; t += pollMs(h)) asks.push({ at: t, strong: false });
  else if (by.what == "shown") {
    // (As it is hidden, and when shown again after more than 30 s.)
    asks.push({ at: at - by.hiddenMs, strong: false });
    if (by.hiddenMs > 30_000) asks.push({ at, strong: false });
  } else if (by.what == "page" && by.finds != "nothing") {
    asks.push({ at, strong: true });
  } else if (by.what == "missed" || by.what == "page" || by.what == "connection") {
    if (missedOf(by) || (by.what == "connection" && by.was == "down" && by.now == "up"))
      asks.push({ at, strong: true }, { at: at + 10_000, strong: false }, { at: at + 60_000, strong: false });
    // (A second file that didn't load asks once more, as strongly.)
    if (missedOf(by) && h.file == "one of two comes") asks.push({ at, strong: true });
  } else {
    const failed =
      typeof by.answer == "number"
        ? by.answer >= 500 || ((by.answer == 400 || by.answer == 404) && by.to != "page")
        : by.answer == "TypeError";
    if (failed) asks.push({ at, strong: true });
    // (A 404 of an API is asked again MISS_MS later, as the person; this one's answer is the same, so the page asks the
    // server once more, as refused: a release that rolled out meanwhile is found then.)
    if (by.answer == 404 && by.to != "page") asks.push({ at: at + MISS_MS, strong: true });
    signedOut = by.answer == 401 && by.to != "elsewhere" && !by.token && !by.omit && h.signedIn;
    gave = typeof by.answer == "number" ? "the answer" : "the error";
  }
  let seen = "v1";
  let pageAsks = 0;
  let reloads = 0;
  let reloadAt = Infinity;
  let sheet = OLD["style.css"];
  // (In the order of time: a second file's miss asks at once, before the asks 10 s and a minute on.)
  for (const a of asks.sort((x, y) => x.at - y.at)) {
    const isNew = a.at >= newFrom(h);
    if (isNew && h.answers == "error") continue;
    const version = isNew && h.changed.version ? "v2" : "v1";
    const stale: string[] = [];
    if (isNew && h.changed.style && sheet != NEW_STYLE) stale.push("style.css");
    if (isNew && h.changed.main) stale.push("main.js");
    if (isNew && h.changed.frame) stale.push("frame.js");
    if (h.meta && (a.strong || version != seen)) {
      pageAsks++;
      if (isNew && h.changed.page) stale.push("page");
    }
    seen = version;
    const comes =
      missedOf(by) && (h.file == "comes" || h.file == "comes in part") && stale.every((n) => n == "style.css") && a.at - at >= MISS_MS;
    if (comes) {
      reloads = 1;
      reloadAt = a.at;
      break;
    }
    if (!stale.length) continue;
    if (stale.every((n) => n == "style.css")) {
      sheet = NEW_STYLE;
      continue;
    }
    reloads = 1;
    reloadAt = a.at;
    break;
  }
  return {
    // (A page that went before its reason to ask, as it was hidden, asks no more.)
    asked: asks.some((a) => a.at == at && a.at <= reloadAt) ? 1 : 0,
    pageAsks,
    reloads,
    sheets: [sheet],
    gave,
    heard: signedOut ? 1 : 0,
    late: signedOut ? 1 : 0,
    cookies: 0,
  };
}

function requestOf(by: Extract<Asks["by"], { what: "request" }>): [RequestInfo | URL, RequestInit | undefined] {
  const url =
    by.to == "elsewhere" ? "https://other.example.com/api/item" : `https://app.example.com${by.to == "api" ? "/api/item" : "/docs/item"}`;
  const headers = by.token ? { Authorization: "Bearer token" } : undefined;
  if (by.as == "request") {
    const req = new Request(url, { headers });
    if (by.omit) Object.defineProperty(req, "credentials", { value: "omit" });
    return [req, undefined];
  }
  const init: RequestInit = { ...(headers ? { headers } : {}), ...(by.omit ? { credentials: "omit" } : {}) };
  const input = by.as == "url" ? new URL(url) : by.to == "elsewhere" ? url : new URL(url).pathname;
  return [input, Object.keys(init).length ? init : undefined];
}

export async function asksDrive(h: Asks): Promise<ReturnType<typeof asksModel>> {
  const at = reasonAt(h);
  const by = h.by;
  let start = 0;
  let asks = 0;
  let pageAsks = 0;
  let heard = 0;
  let cookies = 0;
  /** The files that didn't load that the tab asked for. */
  const fileAsked = new Set<string>();
  /** The browser's copy of each file's first answer: what an ask that doesn't go past it (`cache: "reload"`) gets. */
  const kept = new Map<string, number>();
  const answer = by.what == "request" && typeof by.answer == "number" ? new Response("", { status: by.answer }) : null;
  const failure = by.what == "request" && typeof by.answer == "string" ? Object.assign(new Error("no answer"), { name: by.answer }) : null;
  return await withLiveEnv(
    {
      url: "https://app.example.com/doc/a?edit=1",
      withIdle: false,
      pollMs: by.what != "poll" ? 600_000 : by.every == "knob" ? KNOB_MS : undefined,
      // (A script that ran before live.js loaded: its call waited in the queue.)
      preQueue: [(l) => l.signedOut(() => heard++)],
      fetchImpl: async (input, init) => {
        const isNew = Date.now() - start >= newFrom(h);
        // (Before a reload, whether the server answers at all: offline, the reload would get the browser's old copy.)
        if (new Headers(init?.headers).get("X-Erga-Check") == "reach")
          return new Response("", { status: isNew && h.answers == "error" ? 503 : 200 });
        if (String(input) == "/api/release") {
          asks++;
          const files = {
            ...OLD,
            ...(isNew ? { "admin.js": "/_erga/admin-bbbb2222.js" } : {}),
            ...(isNew && h.changed.style ? { "style.css": NEW_STYLE } : {}),
            ...(isNew && h.changed.main ? { "main.js": "/_erga/main-bbbb2222.js" } : {}),
            ...(isNew && h.changed.frame ? { "frame.js": "/_erga/frame-bbbb2222.js" } : {}),
          };
          return jsonRes({ version: isNew && h.changed.version ? "v2" : "v1", files }, isNew && h.answers == "error" ? 503 : 200);
        }
        if (new Headers(init?.headers).get("X-Erga-Check") == "build") {
          pageAsks++;
          return new Response("", { headers: { "x-erga-build": isNew && h.changed.page ? "build-2" : "build-1" } });
        }
        if (String(input) == MISSED || String(input) == MISSED_TOO) {
          const first = !fileAsked.has(String(input));
          fileAsked.add(String(input));
          // (The file is asked for as anyone would: never with the person's cookies.)
          if (init?.credentials != "omit") cookies++;
          const was = kept.get(String(input));
          if (was != null && init?.cache != "reload") return new Response("", { status: was });
          // (The page said it didn't load: the tab's own first ask finds what `finds` says, every ask if "it".)
          const page = by.what == "page" && (by.finds == "it" || first) ? by.finds : null;
          if (page == "no answer" || (page == null && h.file == "no answer")) throw new TypeError("Failed to fetch");
          // (A server may say the second file is gone for good: 410.)
          // (Another answer to the first ask (a server error, a refusal, the browser's copy as is) is no word that the file
          // isn't there: only 404 and 410 are.)
          const status = page
            ? typeof page == "number"
              ? page
              : page == "it"
                ? 200
                : String(input) == MISSED
                  ? 404
                  : 410
            : String(input) == MISSED && h.file != "gone"
              ? h.file == "comes in part"
                ? 206
                : h.file == "304"
                  ? 304
                  : 200
              : 404;
          kept.set(String(input), status);
          return new Response("", { status });
        }
        if (failure) throw failure;
        return answer!;
      },
    },
    async (env) => {
      start = env.nowMs();
      const add = (tag: string, attrs: Record<string, string>, to = env.doc.head) => {
        const e = env.doc.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
        to.append(e);
      };
      if (h.meta) add("meta", { name: "erga-build", content: "build-1" });
      add("script", { src: OLD["main.js"] });
      env.doc.head.append(new Sheet(env.doc, OLD["style.css"]));
      env.win.ergaBuilt = { "frame.js": OLD["frame.js"] };
      if (h.signedIn) add("div", { "data-erga-account": "in" }, env.doc.body);
      await loadLive();
      await env.flushMicrotasks();
      const api = env.api();
      const to = async (t: number) => {
        for (let left = t - (env.nowMs() - start); left > 0; left -= 10_000) await env.advance(Math.min(left, 10_000));
        // (The browser loads a stylesheet as soon as it is in the page.)
        for (const l of env.doc.head.querySelectorAll('link[rel="stylesheet"]')) l.onload?.();
      };

      let gave: string | null = null;
      let before = 0;
      if (by.what == "poll") {
        await to(at - 1);
        before = asks;
        await to(at);
      } else if (by.what == "shown") {
        await to(at - by.hiddenMs);
        env.doc.visibilityState = "hidden";
        env.doc.dispatchEvent({ type: "visibilitychange" });
        await to(at);
        before = asks;
        env.doc.visibilityState = "visible";
        env.doc.dispatchEvent({ type: "visibilitychange" });
      } else if (by.what == "connection") {
        await to(at - 20_000);
        if (by.was != "new") api.connection("room", by.was, null);
        await to(at);
        before = asks;
        api.connection("room", by.now == "left" ? null : by.now, null);
      } else if (by.what == "missed") {
        await to(at);
        before = asks;
        api.missed("an editor file didn't load", MISSED);
        if (h.file == "one of two comes") api.missed("another editor file didn't load", MISSED_TOO);
      } else if (by.what == "page") {
        await to(at);
        before = asks;
        api.pageMissed("the page's editor file didn't load", MISSED);
        if (by.finds == "nothing" && h.file == "one of two comes")
          api.pageMissed("another of the page's editor files didn't load", MISSED_TOO);
      } else {
        await to(at);
        before = asks;
        try {
          gave = (await (env.win.fetch as typeof fetch)(...requestOf(by))) === answer ? "the answer" : "another answer";
        } catch (e) {
          gave = e === failure ? "the error" : "another error";
        }
      }
      await to(at + 900);
      const asked = asks - before;
      await to(at + WATCH_MS);
      let late = 0;
      api.signedOut(() => late++);
      const sheets = env.doc.head.querySelectorAll('link[rel="stylesheet"]').map((l) => l.href);
      return { asked, pageAsks, reloads: env.reloaded, sheets, gave, heard, late, cookies };
    }
  );
}

// ================================================================ said

export const SaidSchema = Schema.Struct({
  kind: Schema.Literal("said"),
  steps: Schema.Array(
    Schema.Struct({
      after: Schema.Literals([0, 1000, 3999, 4000, 6000]),
      /** A connection's news (`left`: its page left), or the browser's own: it is offline, or back. */
      what: Schema.Literals(["up", "down", "gone", "left", "offline", "online"]),
      name: Schema.Literals(["room", "events"]),
      /** What the connection asks the corner to say while it is down: its own words, the usual ones, nothing. */
      note: Schema.Literals(["its own", "the usual", "silent"]),
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  /** The server answers 401 to the page's own request: after the last step, after the first half, or never. */
  signedOut: Schema.Literals(["never", "at the end", "midway"]),
});
export type Said = typeof SaidSchema.Type;

type Note = { text: string; role: string | null; clickable: boolean };
const SAID_URL = "https://app.example.com/docs/42?tab=edit#sec";
const noteOf = (name: string, note: Said["steps"][number]["note"]) =>
  note == "its own" ? `${name}: edits sync later` : note == "silent" ? null : undefined;
const signedOutAfter = (h: Said) =>
  h.signedOut == "never" ? -1 : h.signedOut == "midway" ? Math.floor((h.steps.length - 1) / 2) : h.steps.length - 1;

/**
 * One line in the corner while a connection that was up is down: once the one longest down has been so for 4 s, at
 * once when the browser is offline; at once and for good for one that is gone. It says what the first such connection
 * asked for, else "Reconnecting…"; a connection that asked for silence doesn't count. It goes when none is left, and
 * until the 4 s have passed again when the one that was down for long is back. Signed out, it says so, with the way in.
 */
export function saidModel(h: Said) {
  let now = 0;
  let online = true;
  let out = false;
  let due: number | null = null;
  let shown: Note | null = null;
  const conns = new Map<string, { state: string; since: number; wasUp: boolean; note: string | null | undefined }>();
  const look = () => {
    due = null;
    const all = [...conns.values()];
    const gone = all.filter((c) => c.state == "gone");
    const down = gone.length ? gone : all.filter((c) => c.state == "down" && c.wasUp && c.note !== null);
    if (!out && !down.length) {
      shown = null;
      return;
    }
    const wait = out || !online || gone.length ? 0 : Math.min(...down.map((c) => c.since)) + 4000 - now;
    if (wait > 0) {
      due = now + wait;
      shown = null;
    } else if (out) shown = { text: "You are signed out. Sign in", role: "alert", clickable: true };
    else shown = { text: down.find((c) => c.note)?.note ?? "Reconnecting…", role: "status", clickable: false };
  };
  const pass = (ms: number) => {
    const end = now + ms;
    while (due != null && due <= end) {
      now = due;
      look();
    }
    now = end;
  };
  const seen: (Note | null)[] = [];
  h.steps.forEach((s, i) => {
    pass(s.after);
    if (s.what == "offline" || s.what == "online") {
      online = s.what == "online";
      look();
    } else if (s.what == "left") {
      conns.delete(s.name);
      look();
    } else {
      const c = conns.get(s.name);
      if (!c || c.state != s.what) {
        conns.set(s.name, { state: s.what, since: now, wasUp: c ? c.state == "up" : s.what != "up", note: noteOf(s.name, s.note) });
        look();
      }
    }
    if (i == signedOutAfter(h) && !out) {
      out = true;
      look();
    }
    seen.push(shown);
  });
  pass(6000);
  seen.push(shown);
  const next = `/auth/sign-in?next=${encodeURIComponent("/docs/42?tab=edit#sec")}`;
  return { seen, link: out ? ["/auth/sign-in", next] : null };
}

/** A connection that was down is back while another is still down. */
export function backWhileAnotherIsDown(h: Said): boolean {
  const at = new Map<string, string>();
  return h.steps.some((s) => {
    const back = s.what == "up" && at.get(s.name) == "down" && [...at].some(([name, state]) => name != s.name && state == "down");
    if (s.what == "left") at.delete(s.name);
    else if (s.what != "offline" && s.what != "online") at.set(s.name, s.what);
    return back;
  });
}

export async function saidDrive(h: Said): Promise<ReturnType<typeof saidModel>> {
  return await withLiveEnv(
    {
      url: SAID_URL,
      pollMs: 600_000,
      fetchImpl: async (input) =>
        String(input) == "/api/release" ? jsonRes({ version: "v1", files: {} }) : new Response("", { status: 401 }),
    },
    async (env: LiveHarness) => {
      const account = env.doc.createElement("div");
      account.setAttribute("data-erga-account", "in");
      env.doc.body.append(account);
      // (A browser makes no element without a name, and finds none.)
      const make = env.doc.createElement.bind(env.doc);
      env.doc.createElement = (tag) => {
        if (!tag) throw new Error("InvalidCharacterError");
        const e = make(tag);
        const find = e.querySelector.bind(e);
        e.querySelector = (sel) => {
          if (!sel) throw new Error("SyntaxError");
          return find(sel);
        };
        return e;
      };
      mountLive(() => null);
      await env.flushMicrotasks();
      const api: Live = env.api();
      const corner = () => env.doc.body.children.find((c) => c.className == "erga-live-note");
      const look = (): Note | null => {
        const n = corner();
        const a = n?.querySelector("a");
        return n
          ? { text: n.textContent + (a?.textContent ?? ""), role: n.getAttribute("role"), clickable: n.style.pointerEvents == "auto" }
          : null;
      };
      const seen: (Note | null)[] = [];
      for (const [i, s] of h.steps.entries()) {
        await env.advance(s.after);
        if (s.what == "offline" || s.what == "online") {
          env.navigator.onLine = s.what == "online";
          env.win.dispatchEvent({ type: s.what });
        } else api.connection(s.name, s.what == "left" ? null : s.what, noteOf(s.name, s.note));
        if (i == signedOutAfter(h)) await (env.win.fetch as typeof fetch)("/api/me");
        await env.flushMicrotasks();
        seen.push(look());
      }
      await env.advance(6000);
      seen.push(look());
      const a = corner()?.querySelector("a");
      const before = a?.href;
      a?.dispatchEvent({ type: "click" });
      return { seen, link: a ? [before ?? "", a.href] : null };
    }
  );
}

// ================================================================ the histories that are always run

const asks = (by: Asks["by"], change: Partial<Asks["changed"]> = {}, rest: Partial<Asks> = {}): Asks => ({
  kind: "asks",
  meta: true,
  signedIn: true,
  changed: { style: false, main: false, frame: false, page: false, version: true, ...change },
  answers: "new",
  file: "comes",
  by,
  ...rest,
});
const request = (over: Partial<Extract<Asks["by"], { what: "request" }>>): Asks["by"] => ({
  what: "request",
  to: "api",
  as: "text",
  answer: 401,
  token: false,
  omit: false,
  ...over,
});
const named = <H>(prefix: string, list: readonly [string, readonly string[], H][]) =>
  list.map(([name, enters, history]) => ({ name: `${prefix}-${name}`, enters, history }));

const down = (was: "new" | "up" | "down" | "gone", now: "up" | "down" | "gone" | "left"): Asks["by"] => ({ what: "connection", was, now });
const RELOADS = ["live:asked-and-reloaded"];

export const asksFixed = named<Asks>("asks", [
  ["a-new-stylesheet-alone-is-taken-in-place", ["live:asked-and-restyled"], asks({ what: "poll", every: "minute" }, { style: true })],
  ["a-new-script-reloads-the-page", RELOADS, asks({ what: "poll", every: "knob" }, { main: true })],
  ["a-stylesheet-and-a-script-reload-it", RELOADS, asks({ what: "poll", every: "minute" }, { style: true, main: true })],
  [
    "the-deploy-rolls-out-between-two-polls",
    ["live:asked-and-restyled"],
    asks({ what: "poll", every: "knob" }, { style: true }, { answers: "old first" }),
  ],
  ["the-minute-asks-for-the-page-only-of-another-release", RELOADS, asks({ what: "poll", every: "minute" }, { page: true })],
  ["the-minute-leaves-the-page-of-the-same-release", [], asks({ what: "poll", every: "minute" }, { page: true, version: false })],
  ["an-answer-that-fails-changes-nothing", [], asks({ what: "poll", every: "minute" }, { main: true }, { answers: "error" })],
  ["shown-after-more-than-half-a-minute", RELOADS, asks({ what: "shown", hiddenMs: 30_001 }, { frame: true })],
  ["shown-after-half-a-minute", [], asks({ what: "shown", hiddenMs: 30_000 }, { main: true })],
  ["an-editor-file-missed-offline-reloads-nothing", [], asks({ what: "missed" }, { main: true }, { answers: "error" })],
  ["an-editor-file-missed-on-the-same-release-reloads-once-it-comes", RELOADS, asks({ what: "missed" }, {}, { answers: "new" })],
  ["an-editor-file-the-server-lacks-reloads-nothing", [], asks({ what: "missed" }, {}, { file: "gone" })],
  // (Each file that didn't load must come: one that comes while another doesn't would load the tab again to the same
  // dead editor. And no answer to the second ask is no file: offline again.)
  ["of-two-editor-files-missed-one-comes-reloads-nothing", [], asks({ what: "missed" }, {}, { file: "one of two comes" })],
  ["an-editor-file-asked-again-with-no-answer-reloads-nothing", [], asks({ what: "missed" }, {}, { file: "no answer" })],
  ["an-editor-file-missed-with-a-new-stylesheet-alone-reloads-once-it-comes", RELOADS, asks({ what: "missed" }, { style: true })],
  ["an-editor-file-missed-offline-asks-for-it-never", [], asks({ what: "missed" }, {}, { answers: "error" })],
  // (The gate of 2026-12-11 08:24Z, seed 2931596481360647: the page took the new stylesheet in place just before it
  // loaded again for the file that came. It goes as it is.)
  [
    "an-editor-file-that-comes-as-a-new-stylesheet-rolls-out-reloads-with-the-old-one",
    RELOADS,
    asks({ what: "missed" }, { style: true }, { answers: "old first", meta: false, signedIn: false }),
  ],
  [
    "an-editor-file-missed-as-a-release-rolls-out-asks-again-later",
    RELOADS,
    asks({ what: "missed" }, { frame: true }, { answers: "old first" }),
  ],
  ["an-editor-file-missed-in-a-new-release", RELOADS, asks({ what: "missed" }, { main: true })],
  // (oracle-layout, 2026-12-11: a document's own script said, after each load, that a present file of Erga's didn't
  // load, and every reader's tab loaded again, 10 s later, then 20, 40, 80 s…: to the owner, a signed-in reader, and
  // one by a share link, signed in or not. A load that doesn't reload for it ends the loop.)
  ["the-page-says-a-present-editor-file-didnt-load-reloads-nothing", [], asks({ what: "page", finds: "it" }, { version: false })],
  [
    "the-page-says-a-present-editor-file-didnt-load-to-a-reader-signed-out-reloads-nothing",
    [],
    asks({ what: "page", finds: "it" }, { version: false }, { signedIn: false, meta: false }),
  ],
  ["the-page-says-a-present-file-didnt-load-in-a-new-release", RELOADS, asks({ what: "page", finds: "it" }, { main: true })],
  // (Pete's chunk of 2026-12-11, as the page says it: the tab's own ask doesn't find it either, and once it comes, the
  // tab loads again.)
  ["the-page-says-a-missing-file-didnt-load-reloads-once-it-comes", RELOADS, asks({ what: "page", finds: "nothing" }, { version: false })],
  ["the-page-says-a-file-the-server-lacks-didnt-load-reloads-nothing", [], asks({ what: "page", finds: "nothing" }, {}, { file: "gone" })],
  // (oracle-layout, 2026-12-11: a document's script waited until the browser was offline, then said a present file
  // didn't load. The tab's own ask had no answer, which counted as a miss, and once online again every signed-in tab
  // loaded again. No answer is no word that the file isn't there.)
  [
    "the-page-says-two-files-didnt-load-one-comes-reloads-nothing",
    [],
    asks({ what: "page", finds: "nothing" }, {}, { file: "one of two comes" }),
  ],
  // (oracle-layout's survivors of 2026-12-11: only 404 and 410 say the file isn't there; any 2xx is the file.)
  ...([500, 403, 304] as const).map((finds): [string, string[], Asks] => [
    `the-page-says-a-file-didnt-load-the-tab-s-ask-answered-${finds}-reloads-nothing`,
    [],
    asks({ what: "page", finds }, { version: false }),
  ]),
  ["an-editor-file-that-comes-in-part-reloads", RELOADS, asks({ what: "missed" }, {}, { file: "comes in part" })],
  ["an-editor-file-asked-again-answered-304-reloads-nothing", [], asks({ what: "missed" }, {}, { file: "304" })],
  ["the-page-says-a-file-didnt-load-while-offline-reloads-nothing", [], asks({ what: "page", finds: "no answer" }, { version: false })],
  ["a-connection-back-up-asks-again-later", RELOADS, asks(down("down", "up"), { main: true }, { answers: "old first" })],
  ["a-connection-back-up-asks-for-the-page-too", RELOADS, asks(down("down", "up"), { page: true, version: false })],
  ["a-connection-back-up-to-a-server-that-fails", [], asks(down("down", "up"), { main: true }, { answers: "error" })],
  ...(
    [
      ["new", "up"],
      ["up", "down"],
      ["up", "up"],
      ["down", "down"],
      ["down", "gone"],
      ["down", "left"],
      ["gone", "up"],
    ] as const
  ).map(([was, now]): [string, string[], Asks] => [
    `a-connection-${was}-then-${now}-is-no-reason`,
    [],
    asks(down(was, now), { main: true }),
  ]),
  ...(
    [
      ["api", "request", 404, true],
      ["api", "url", 400, true],
      ["api", "text", 404, true],
      ["elsewhere", "text", 404, true],
      ["page", "text", 404, false],
      ["page", "url", 400, false],
      ["page", "request", 404, false],
      ["page", "text", 500, true],
      ["elsewhere", "url", 502, true],
      ["api", "request", 200, false],
      ["api", "text", "TypeError", true],
      ["api", "url", "AbortError", false],
      ["api", "request", "TimeoutError", false],
    ] as const
  ).map(([to, as, answer, failed]): [string, string[], Asks] => [
    `a-request-${as}-to-${to}-answered-${answer}`,
    failed ? RELOADS : [],
    asks(request({ to, as, answer }), { main: true }),
  ]),
  // (The gate of 2026-12-11, seed -3140937408956687: the release rolls out between the 404 and its ask again.)
  [
    "a-404-asked-again-finds-the-release-that-rolled-out-meanwhile",
    ["live:asked-and-restyled"],
    asks(
      request({ to: "elsewhere", as: "url", answer: 404 }),
      { style: true, version: false },
      { meta: false, signedIn: false, answers: "old first", file: "comes in part" }
    ),
  ],
  ["a-failed-request-asks-for-the-page-too", RELOADS, asks(request({ answer: 502 }), { page: true, version: false })],
  ["a-request-with-no-answer-asks-for-the-page-too", RELOADS, asks(request({ answer: "TypeError" }), { page: true, version: false })],
  ["a-page-that-names-no-inline-code-is-not-asked-for", [], asks(request({ answer: 502 }), { page: true }, { meta: false })],
  ...(
    [
      [{}, true],
      [{ as: "url" }, true],
      [{ as: "request" }, true],
      [{ to: "page" }, true],
      [{ token: true }, false],
      [{ as: "url", token: true }, false],
      [{ as: "request", token: true }, false],
      [{ omit: true }, false],
      [{ as: "request", omit: true }, false],
      [{ to: "elsewhere" }, false],
      [{ to: "elsewhere", as: "request" }, false],
      [{ to: "elsewhere", as: "url" }, false],
    ] as const
  ).map(([over, out], i): [string, string[], Asks] => [
    `a-401-${i}-${out ? "signs-the-page-out" : "is-not-the-page-s-own"}`,
    out ? ["live:signed-out"] : [],
    asks(request(over)),
  ]),
  ["a-401-to-a-page-made-for-nobody", [], asks(request({}), {}, { signedIn: false })],
]);

const step = (after: Said["steps"][number]["after"], what: Said["steps"][number]["what"], rest: Partial<Said["steps"][number]> = {}) => ({
  after,
  what,
  name: "room" as const,
  note: "the usual" as const,
  ...rest,
});
const said = (steps: Said["steps"], signedOut: Said["signedOut"] = "never"): Said => ({ kind: "said", steps, signedOut });
const NOTE = ["live:note"];
const own = { note: "its own" } as const;
const events = { name: "events" } as const;

export const saidFixed = named<Said>("said", [
  ["down-for-four-seconds", NOTE, said([step(0, "down"), step(3999, "online"), step(1000, "online"), step(1000, "up")])],
  ["down-for-exactly-four-seconds", NOTE, said([step(0, "down"), step(4000, "online")])],
  ["told-twice-that-it-is-down", NOTE, said([step(0, "down"), step(3999, "down"), step(1000, "online")])],
  ["offline-says-so-at-once", NOTE, said([step(0, "down"), step(0, "offline"), step(1000, "online"), step(0, "up")])],
  ["down-while-offline", NOTE, said([step(0, "offline"), step(0, "down", own), step(1000, "left")])],
  ["gone-says-so-at-once-and-stays", NOTE, said([step(0, "gone", own), step(6000, "online"), step(1000, "left")])],
  [
    "gone-counts-before-down",
    NOTE,
    said([step(0, "down", own), step(0, "gone", events), step(1000, "left", events), step(4000, "online")]),
  ],
  ["a-silent-connection-says-nothing", [], said([step(0, "down", { note: "silent" }), step(6000, "online")])],
  ["up-then-down-says-its-own-words", NOTE, said([step(0, "up"), step(1000, "down", own), step(4000, "online"), step(0, "up")])],
  [
    "the-first-with-words-of-its-own-speaks",
    NOTE,
    said([step(0, "down"), step(1000, "down", { ...events, ...own }), step(4000, "up"), step(1000, "online")]),
  ],
  [
    "an-older-connection-s-words-go-when-it-is-back",
    [...NOTE, "live:note-after-another-is-back"],
    said([
      step(0, "up"),
      step(0, "down", own),
      step(6000, "up", events),
      step(0, "down", { ...events, ...own }),
      step(0, "up"),
      step(1000, "up"),
      step(4000, "online"),
    ]),
  ],
  [
    "the-usual-words-go-too-when-their-connection-is-back",
    [...NOTE, "live:note-after-another-is-back"],
    said([step(0, "down"), step(4000, "down", events), step(1000, "up"), step(3999, "online")]),
  ],
  ["down-after-gone-was-never-up", NOTE, said([step(0, "gone"), step(0, "down"), step(6000, "online")])],
  ["up-all-along", [], said([step(0, "up"), step(6000, "up", events), step(6000, "online")])],
  ["signed-out-while-all-is-up", NOTE, said([step(0, "up")], "at the end")],
  ["signed-out-under-a-note", NOTE, said([step(0, "down", own), step(4000, "online"), step(1000, "up"), step(1000, "down")], "midway")],
]);
