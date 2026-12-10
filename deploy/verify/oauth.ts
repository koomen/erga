// OAuth gate-inside checks and real-browser journey (setting 1: cf-oauth, deploy/verify/main.ts).
// Nobody signs in at a provider here: OAuth mode's providers are GitHub and Google, which take no scripted person.
// ada's sign-in cookie is made as the gate inside the server makes it (gate/core.ts, signInCookies), with the key that
// comes from the server's SESSION_SECRET, which the run made. So the gate's check of each request runs for real; its
// sign-in's start is checked up to GitHub's address, and the callback's exchange is not.

import { type BrowserType, chromium, firefox, webkit } from "playwright-core";
import { openEditor } from "../../tests/e2e/helpers/editor";
import type { Tab } from "../../tests/e2e/helpers/fixtures";
import { clickOn } from "../../tests/e2e/helpers/press";
import type { Server } from "../../tests/e2e/helpers/server";
import { seal } from "../../gate/core.ts";
import { webPort } from "../../gate/port.ts";
import { edgeKey } from "../../server/identity/caller.ts";
import { ADA, adaCookie, agentChecks, ergas, tool } from "./erga.ts";
import { type Answer, ask, type Jar, type Report, type Run as VerifyRun } from "./run.ts";

const TYPES: Record<string, BrowserType> = { chromium, firefox, webkit };

/** Waits until `read` gives a value (asked each 100 ms); null after `limit`. */
async function seen<T>(read: () => Promise<T>, limit: number): Promise<T | null> {
  const end = Date.now() + limit;
  for (;;) {
    const v = await read().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await Bun.sleep(100);
  }
}

/**
 * One OAuth journey with the real editor, in one browser, as ada: the document opens, takes text typed with real keys,
 * the room's socket connects, a new tab shows the text, what the document's page may read and ask, and sign-out by the
 * account menu.
 */
export async function oauthJourney(
  report: Report,
  name: string,
  label: string,
  o: { root: string; pages: string; session: string; address: string | null }
) {
  const { root, pages, session, address } = o;
  const add = (check: string, ok: boolean | null, note = "") => report.add(check, ok, note, label);
  const url = new URL(root);
  /** A document's page is on a host of its own, under the pages' domain. */
  const onPages = (host: string) => host.endsWith(`.${pages}`);
  const rows = [
    `The real editor opens the document (headless ${name})`,
    "Text typed with real keys shows on the page",
    "The room's WebSocket connects",
    "The typed text is saved: the document shows it again in a new tab",
  ];
  if (!address) {
    for (const row of rows) add(row, null, "no document");
    return;
  }
  if (!(name in TYPES)) throw new Error(`The journeys run in chromium, firefox and webkit: no "${name}".`);
  const browser = await TYPES[name].launch();
  try {
    if (label) add("The browser", true, `${name} ${browser.version()}`);
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    // (After another browser's sign-out: a sign-in later than it.)
    const cookie = await adaCookie(session, url.host, label ? 5000 : 0);
    await context.addCookies([{ ...cookie, domain: url.hostname, path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
    /** Each socket a tab or its frames opened: where to, the frames each way, and how it ended. */
    const sockets: { to: string; got: number; sent: number; end: string }[] = [];
    const errors: string[] = [];
    /** The requests of a frame's own document (the pages' host), and those of them to another origin. */
    const own = { n: 0, away: new Set<string>() };
    context.on("request", (r) => {
      try {
        const f = r.frame();
        if (!f.parentFrame() || r.isNavigationRequest() || !onPages(new URL(f.url()).host)) return;
        own.n++;
        if (new URL(r.url()).origin != new URL(f.url()).origin) own.away.add(`${new URL(r.url()).host}${new URL(r.url()).pathname}`);
      } catch {
        // (A service worker's request has no frame.)
      }
    });
    const tabOf = async (): Promise<Tab> => {
      const page = await context.newPage();
      page.on("pageerror", (e) => errors.push(e.message.split("\n")[0]));
      page.on("websocket", (ws) => {
        // (The query holds the document's key: left out.)
        const s = { to: new URL(ws.url()).host + new URL(ws.url()).pathname, got: 0, sent: 0, end: "open" };
        sockets.push(s);
        ws.on("framereceived", () => s.got++);
        ws.on("framesent", () => s.sent++);
        ws.on("socketerror", (e) => (s.end = `error: ${e}`));
        ws.on("close", () => (s.end = s.end == "open" ? "closed" : s.end));
      });
      return { page, errors: [], strict: false, own: () => Promise.reject(new Error("no server of its own")) };
    };
    const server = { fixture: async () => ({ dir: "", address }) } as unknown as Server;
    const first = await tabOf();
    const open = async (tab: Tab) => openEditor(tab, server, "", { allowErrors: true, timescale: 1 });

    const t = Date.now();
    const ed = await open(first);
    const frameAt = new URL(await ed.frame<string>("location.href")).host;
    add(rows[0], true, `${Date.now() - t} ms; the page's frame is on ${frameAt}`);
    const words = `Typed with real keys in ${name} at ${new Date().toISOString()}`;
    await ed.clickEnd("[data-erga-text]:not(.erga-locked)");
    await ed.type(` ${words}`);
    add(rows[1], !!(await seen(async () => (await ed.visible()).includes(words), 10_000)));
    const connected = await ed.eval<boolean>("ergaPage.room.connected");
    add(
      rows[2],
      connected && sockets.some((s) => s.to.startsWith(url.host) && s.got > 0),
      `the editor says connected: ${connected}; ${sockets.map((s) => `${s.to}: ${s.got} frames in, ${s.sent} out, ${s.end}`).join("; ") || "no socket"}`
    );
    const before = sockets.length;
    const again = await open(await tabOf());
    add(
      rows[3],
      !!(await seen(async () => (await again.visible()).includes(words), 15_000)),
      `its sockets: ${
        sockets
          .slice(before)
          .map((s) => `${s.to}: ${s.got} in`)
          .join("; ") || "none"
      }`
    );
    if (!label) return;

    add(
      "The document's frame is on a host under the pages' domain: another site than the app's",
      onPages(frameAt),
      `${frameAt}; the app: ${url.host}`
    );
    const read = await ed.frame<string>("document.cookie");
    add("A3: the document's script reads no cookie", read == "", read || "document.cookie is empty");
    const lost = [
      ...own.away,
      ...sockets.filter((s) => !s.to.startsWith(url.host) && !onPages(s.to.split("/")[0])).map((s) => `a socket to ${s.to}`),
    ];
    add(
      "Invariant 4: the document's own requests go only to its own origin",
      own.n > 0 && !lost.length,
      `${own.n} requests in the document's frames${lost.length ? `; away: ${lost.slice(0, 4).join(", ")}` : ""}`
    );
    add("No script error", !errors.length, [...new Set(errors)].slice(0, 4).join("; "));
    const tab = first.page;
    await tab.goto(`${root}/documents`);
    await clickOn(tab, "[data-erga-account] button");
    await clickOn(tab, `.erga-account-menu a[href="/auth/logout"]`);
    const gone = await seen(async () => !(await context.cookies()).some((c) => c.name == cookie.name), 15_000);
    // (With the cookies that the browser still has: the sign-out's page goes on by itself, so no script of the tab asks.)
    const left = (await context.cookies(root)).map((c) => `${c.name}=${c.value}`).join("; ");
    const after = await ask(`${root}/api/tools/whoami`, {
      body: "{}",
      headers: { "content-type": "application/json", origin: root, ...(left ? { cookie: left } : {}) },
    });
    add(
      "Sign-out by the account menu: the gate inside ends its cookie, and Erga knows nobody",
      !!gone && after.status == 401,
      `the sign-in cookie is ${gone ? "gone" : "still there"}; whoami with the browser's cookies then: ${after.status}; the tab is at ${new URL(tab.url()).pathname}`
    );
  } catch (e) {
    add("The journey", false, String(e).split("\n")[0]);
  } finally {
    await browser.close();
  }
}

/**
 * OAuth gate-inside checks with requests: the gate's own answers (agents' metadata and token endpoint, sign-in start
 * to GitHub), who Erga hears for each kind of proof, and an agent's whole way in.
 */
export async function gateInsideChecks(report: Report, o: { root: string; session: string; githubClient: string; seedDocs: boolean }) {
  const { root, session, githubClient, seedDocs } = o;
  const host = new URL(root).host;
  const as = { shell: host, who: "oauth" } as VerifyRun;
  const c = await adaCookie(session, host);
  const ada: Jar = new Map([[`=${host}`, new Map([[c.name, c.value]])]]);
  const whoami = (req: { jar?: Jar; headers?: Record<string, string> } = {}) =>
    ask(`${root}/api/tools/whoami`, {
      jar: req.jar,
      body: "{}",
      headers: { "content-type": "application/json", origin: root, ...req.headers },
    });
  const loginOf = (a: Answer) => {
    try {
      return String(JSON.parse(a.text).result?.login ?? `${a.status}`);
    } catch {
      return `${a.status}`;
    }
  };
  const by = (a: Answer) => (ergas(a) ? "Erga" : "the gate");

  // --- the gate's own answers
  const [meta, tokenGet, tokenPost, none] = await Promise.all([
    ask(`${root}/.well-known/oauth-authorization-server`),
    ask(`${root}/oauth/token`),
    ask(`${root}/oauth/token`, { body: "" }),
    ask(`${root}/_edge/none`),
  ]);
  report.add(
    "The gate inside answers its own addresses: the agents' metadata, the token endpoint, and a 404 for any other of /_edge/",
    [meta, tokenGet, tokenPost, none].every((a) => !ergas(a)) &&
      meta.status == 200 &&
      JSON.parse(meta.text).token_endpoint == `${root}/oauth/token` &&
      tokenGet.status == 405 &&
      tokenPost.status == 400 &&
      none.status == 404,
    `${meta.status} ${tokenGet.status} ${tokenPost.status} ${none.status}; each from ${[meta, tokenGet, tokenPost, none].map(by).join(", ")}`
  );
  const start = await ask(`${root}/_edge/sign-in?idp=github&next=${encodeURIComponent("/documents")}`, { dest: "document" });
  const to = new URL(start.headers.get("location") ?? "http://none.invalid/");
  const state = start.set.find((l) => l.startsWith("__Host-signin=")) ?? "";
  report.add(
    "Sign-in starts at the gate: on to GitHub with the server's client, the gate's callback, a state and a PKCE challenge; the state cookie is __Host-, HttpOnly, Lax",
    start.status == 302 &&
      `${to.origin}${to.pathname}` == "https://github.com/login/oauth/authorize" &&
      to.searchParams.get("client_id") == githubClient &&
      to.searchParams.get("redirect_uri") == `${root}/_edge/callback` &&
      to.searchParams.get("code_challenge_method") == "S256" &&
      to.searchParams.get("code_challenge")?.length == 43 &&
      !!to.searchParams.get("state") &&
      /; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/.test(state),
    `${start.status} ${to.origin}${to.pathname}?${[...to.searchParams.keys()].join("&")}; ${state.replace(/=[^;]*/, "=…")}`
  );
  const stolen = await ask(`${root}/_edge/callback?code=x&state=y`, { dest: "document" });
  report.add(
    "A callback with no state cookie is refused",
    stolen.status == 400 && !stolen.set.length && !ergas(stolen),
    `${stolen.status} ${stolen.text.slice(0, 40)}`
  );

  // --- who Erga hears
  const nobody = await whoami();
  const me = await whoami({ jar: ada });
  const admin = await tool<{ login: string; adminPower: boolean }>(as, ada, "whoami").catch((e: Error) => ({
    login: e.message,
    adminPower: false,
  }));
  report.add(
    "With no proof a request goes on to Erga as nobody; with ada's sign-in cookie Erga hears ada, an admin",
    ergas(nobody) && nobody.status == 401 && loginOf(me) == "ada" && admin.adminPower,
    `no proof: ${nobody.status} from ${by(nobody)}; ada: ${loginOf(me)}, admin power: ${admin.adminPower}`
  );
  const now = Math.floor(Date.now() / 1000);
  const key = await edgeKey(session);
  const good = [...ada.get(`=${host}`)!][0];
  const person = { ...ADA, i: Date.now() };
  const flip = (v: string) => v.replace(/\.(.)/, (_m, ch) => `.${ch == "A" ? "B" : "A"}`);
  const bad: Record<string, Record<string, string>> = {
    "a forged cookie": { cookie: `${good[0]}=${flip(good[1])}` },
    "an expired cookie": { cookie: `${good[0]}=${await seal(webPort, key, "s", person, now - 5)}` },
    "a cookie of another key": {
      cookie: `${good[0]}=${await seal(webPort, "another-edge-key-of-thirty-two-chars", "s", person, now + 3600)}`,
    },
    "a caller's header from outside": {
      "x-erga-caller": Buffer.from(JSON.stringify({ kind: "person", ...person, e: now + 3600 })).toString("base64url"),
    },
  };
  const heard = await Promise.all(Object.entries(bad).map(async ([what, headers]) => `${what}: ${loginOf(await whoami({ headers }))}`));
  report.add(
    "A forged, an expired and another key's sign-in cookie, and a caller's header from outside, each name nobody",
    heard.every((h) => h.endsWith(": 401")),
    heard.join("; ")
  );
  const both = await whoami({ jar: ada, headers: { authorization: "Bearer a.b.c" } });
  report.add(
    "A bad token gets the gate's 401, whatever cookie comes with it",
    both.status == 401 &&
      !ergas(both) &&
      (both.headers.get("www-authenticate") ?? "").includes(`${root}/.well-known/oauth-protected-resource`),
    `${both.status} from ${by(both)}`
  );

  // --- an agent's whole way in (three documents first when not already seeded: it lists them)
  if (seedDocs)
    for (const n of [1, 2, 3])
      await tool(as, ada, "documents", {
        op: "create_document",
        title: `Verify ${n}`,
        files: {
          "index.html": `<!doctype html><meta charset="utf-8"><title>Verify ${n}</title><body><h1>Verify ${n}</h1><p>The seed wrote this.</p>`,
        },
      });
  await agentChecks(as, report, ada);
}

/** OAuth sign-out with requests: ada signs out, and a copy of her cookie from before it names nobody. */
export async function oauthSignOutChecks(report: Report, o: { root: string; session: string }) {
  const { root, session } = o;
  const host = new URL(root).host;
  const c = await adaCookie(session, host, 10_000);
  const cookie = `${c.name}=${c.value}`;
  const whoami = () =>
    ask(`${root}/api/tools/whoami`, { body: "{}", headers: { "content-type": "application/json", origin: root, cookie } });
  const before = await whoami();
  const out = await ask(`${root}/auth/logout`, { dest: "document", headers: { cookie, "sec-fetch-site": "same-origin" } });
  const after = await whoami();
  // (A request that is not a page gets the refusal only; a page gets a redirect to itself that ends the cookie:
  // server/identity/admit.ts, signedOut.)
  const page = await ask(`${root}/documents`, { dest: "document", headers: { cookie } });
  const ends = (a: Answer) => a.set.some((l) => l.startsWith(`${c.name}=;`) && l.includes("Max-Age=0"));
  report.add(
    "Sign-out ends the gate's cookie; a copy of the cookie from before it names nobody, and a page has the gate end it",
    before.status == 200 &&
      out.status == 200 &&
      ends(out) &&
      !out.headers.has("x-erga-gate") &&
      after.status == 401 &&
      page.status == 302 &&
      ends(page) &&
      !page.headers.has("x-erga-gate"),
    `before: ${before.status}; sign-out: ${out.status}, the cookie ${ends(out) ? "ends" : "stays"}; the copy after: ${after.status}; its page: ${page.status}, the cookie ${ends(page) ? "ends" : "stays"}`
  );
}
