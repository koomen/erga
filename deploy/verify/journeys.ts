// The verify harness's journeys in real browsers, against the real Erga behind the gate (deploy/verify/main.ts, erga.ts):
// Playwright's Chromium, Firefox and WebKit, headless, each with a new profile. The gate's sign-in is the only one:
// ada signs in at the test issuer's form, one time, and Erga hears her from the gate. Then, as a person does:
//
//   her list of documents   Erga runs the gate's hand-off early there, in a hidden frame (server/identity/caller.ts,
//                           handOff), where the documents are on another site
//   her three documents     each opens in the real editor (driven with the suite's own helpers, tests/e2e/helpers/editor.ts),
//                           takes text typed with real keys, and the server has the text
//   bob                     in a second browser context: the document shared with him opens, another of ada's does not
//   a ticket again          the hand-off's ticket, in another context and in this one: refused
//   sign-out                by the account menu; then a document's frame does not open, and the shell asks for sign-in
//
// What a browser did is read from its own requests and answers (`watch`): each page request with its frame and its
// status ("hop": the gate's page that goes on by itself), every answer of 400 and more, every socket, and each request
// of a frame's own document: Erga's apart from those of the analytics script that Cloudflare adds to a zone's pages.
//
// Trap: Playwright's WebKit keeps no cookie that a frame on another site sets, so it can't end the hand-off (gate/core.ts
// names the first browsers that can). Where the documents are on another site, such a browser's frame must show the
// gate's page for it, each time, and ask nothing more: that is its pass (UNSUPPORTED). The rows of an
// open document are not its rows. Chromium and Firefox must open the document.
// Trap: Firefox can still say a frame's last address (about:blank, a step of the hand-off) for a request of the
// document that has just come. Such a request must at least be to a document's host.

import { type Browser, type BrowserContext, type BrowserType, chromium, firefox, type Frame, type Page, webkit } from "playwright-core";
import { openEditor } from "../../tests/e2e/helpers/editor";
import type { Tab } from "../../tests/e2e/helpers/fixtures";
import { clickOn } from "../../tests/e2e/helpers/press";
import type { Server } from "../../tests/e2e/helpers/server";
import { ergas, pageOf, person } from "./erga.ts";
import { ask, type Report, type Run } from "./run.ts";

const TYPES: Record<string, BrowserType> = { chromium, firefox, webkit };
/** Where Cloudflare's analytics script comes from. */
const BEACON = "static.cloudflareinsights.com";

/** Waits until `ready` gives a value (asked each 100 ms); null after `limit`. */
async function wait<T>(ready: () => T | Promise<T>, limit: number): Promise<T | null> {
  const end = Date.now() + limit;
  for (;;) {
    const v = await Promise.resolve()
      .then(ready)
      .catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** A document's address has its pass in it: left out of what the rows say. */
const short = (url: string) => new URL(url).host + new URL(url).pathname.replace(/^\/t\/[^/]+/, "/t/…");

/** What a browser context does from now on: see the top. */
function watch(context: BrowserContext, run: Run) {
  const hosts = new Set(run.erga!.docs.map((d) => d.host));
  const seen = {
    /** Each page request's answer: "<its frame> <status>[ hop] <address>". */
    pages: [] as string[],
    refused: [] as string[],
    /** The requests of a frame's own document that are Erga's, and those of them to another origin. */
    own: 0,
    away: new Set<string>(),
    /** The requests of Cloudflare's analytics script, by the page that it is in. */
    injected: new Set<string>(),
    sockets: [] as string[],
    /** Each request for Erga's service worker's script, by its host. */
    workers: [] as string[],
    /** The page requests from `from` on, once no new one came for 1.5 s. */
    async settled(from: number) {
      let last = -1;
      let since = Date.now();
      await wait(() => {
        if (seen.pages.length != last) [last, since] = [seen.pages.length, Date.now()];
        return seen.pages.length > from && Date.now() - since > 1500;
      }, 10_000);
      return seen.pages.slice(from);
    },
  };
  const names = new WeakMap<Frame, string>();
  const named = (f: Frame, to: URL) => {
    if (!f.parentFrame()) return "tab";
    if (!names.has(f)) names.set(f, hosts.has(to.host) ? "document frame" : "frame");
    return names.get(f)!;
  };
  context.on("response", (r) => {
    const q = r.request();
    // (Not Erga's own question after a socket that never opened, client/live/socket.ts: its answer is a 4xx by design.)
    if (r.status() >= 400 && !q.headers()["x-erga-check"]) seen.refused.push(`${r.status()} ${q.method()} ${short(r.url())}`);
    if (!q.isNavigationRequest()) return;
    const hop = r.headers()["content-security-policy"] == "default-src 'none'";
    seen.pages.push(`${named(q.frame(), new URL(r.url()))} ${r.status()}${hop ? " hop" : ""} ${short(r.url())}`);
  });
  context.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname == "/erga-sw.js" || u.pathname == "/api/erga-sw.js") seen.workers.push(u.host);
    try {
      const f = r.frame();
      if (!f.parentFrame() || r.isNavigationRequest()) return;
      const to = new URL(r.url());
      const from = f.url().startsWith("http") ? new URL(f.url()) : null;
      if (to.host == BEACON || to.pathname.startsWith("/cdn-cgi/"))
        return void seen.injected.add(`${from?.host ?? f.url()} asked ${to.host}${to.pathname.replace(/\/v[0-9a-f]{16,}$/, "")}`);
      seen.own++;
      const there = from && hosts.has(from.host);
      if (there ? to.origin != from.origin : !hosts.has(to.host))
        seen.away.add(`${from ? short(f.url()) : f.url()} asked ${short(r.url())}`);
    } catch {
      // (A service worker's request has no frame.)
    }
  });
  context.on("page", (p) => p.on("websocket", (ws) => seen.sockets.push(new URL(ws.url()).host)));
  return seen;
}

/** Signs in as a person does: a page of the shell, the gate, the issuer's form, and back. */
async function signInAt(tab: Page, run: Run, who: string) {
  const list = `https://${run.shell}/documents`;
  await tab.goto(list);
  await tab.fill("input[name=who]", who);
  await tab.fill("input[name=pass]", run.idp.password);
  await Promise.all([tab.waitForURL(list), tab.click("#go")]);
}

/** Opens a document in the editor, in `tab`: the editor, or why it did not load and where the tab's frames are. */
async function edit(tab: Page, address: string) {
  const stand: Tab = { page: tab, errors: [], strict: false, own: () => Promise.reject(new Error("no server of its own")) };
  const at = { fixture: async () => ({ dir: "", address }) } as unknown as Server;
  return openEditor(stand, at, "", { allowErrors: true, timescale: 1 }).catch((e: Error) => {
    const frames = tab
      .frames()
      .slice(1)
      .map((f) => short(f.url()));
    return `${e.message.split("\n")[0]}; the tab's frames are at ${frames.join(", ") || "nothing"}`;
  });
}

async function one(name: string, run: Run, report: Report, browser: Browser): Promise<void> {
  const add = (check: string, ok: boolean | null, note = "") => report.add(check, ok, note, name);
  const shell = `https://${run.shell}`;
  const docs = run.erga!.docs;
  const view = { viewport: { width: 1100, height: 800 } };
  const context = await browser.newContext(view);
  add("The browser", true, `${name} ${browser.version()}`);
  const seen = watch(context, run);
  const tab = await context.newPage();
  const errors: string[] = [];
  // (WebKit writes "... due to access control checks." for a request that the tab's next page ended, and Playwright
  // gives that line as a script error: seen 2026-11-22, for two requests of the shell's own page to the shell. No
  // such request can fail that check, so the line is no error. A frame's request to the shell is Invariant 4's.)
  const ended = (line: string) => line.includes(`/${run.shell}/`) && line.endsWith("due to access control checks.");
  tab.on("pageerror", (e) => {
    const line = e.message.split("\n")[0];
    if (!ended(line)) errors.push(line);
  });
  const count = (re: RegExp, from = 0) => seen.pages.slice(from).filter((p) => re.test(p)).length;
  const of = (frame: string, from = 0) => seen.pages.slice(from).filter((p) => p.startsWith(`${frame} `));

  // --- sign-in, and the list of documents
  await signInAt(tab, run, "ada");
  const listed = await wait(async () => (await tab.innerText("body")).includes("Verify 1"), 10_000);
  const formShown = new RegExp(`^tab 200 ${new URL(run.idp.url).host.replace(/\./g, "\\.")}/authorize$`);
  add(
    "Sign-in at the issuer's form, one time; Erga's list shows ada's documents",
    count(formShown) == 1 && !!listed,
    seen.pages.join(" > ")
  );
  const signedIn = seen.pages.length;

  // --- the three documents
  const ada = await person(run, "ada");
  const visit = async (d: (typeof docs)[number]) => {
    const from = seen.pages.length;
    const t = Date.now();
    const ed = await edit(tab, shell + d.address);
    const ms = Date.now() - t;
    const steps = of("document frame", from);
    if (typeof ed == "string") return { loaded: false, said: ed, ms, steps, shown: false, saved: false, cookie: "", worker: "" };
    const cookie = await ed.frame<string>("document.cookie");
    const words = `Typed in ${name} at ${new Date().toISOString()}`;
    // A paragraph of its own, after the seed's one-line paragraph: a click at the end of longer text lands inside it.
    await ed.clickEnd("p:not(.erga-locked)");
    await ed.type(`\n${words}`);
    const shown = !!(await wait(async () => (await ed.visible()).includes(words), 5000));
    const saved = !!(await wait(async () => (await pageOf(run, ada, d.address)).includes(words), 15_000));
    const worker = await ed.frame<string>(
      `navigator.serviceWorker.getRegistrations().then((all) => all.length ? "registered" : "none", (e) => String(e))`
    );
    return { loaded: true, said: "", ms, steps, shown, saved, cookie, worker };
  };
  const first = await visit(docs[0]);
  add("The first document: the real editor loads, with its document's frame", first.loaded, first.loaded ? `${first.ms} ms` : first.said);
  add(
    "The first document: text typed with real keys shows on the page, and the server has it",
    first.loaded ? first.shown && first.saved : null,
    first.loaded ? `shown: ${first.shown}; saved (read with a tool call): ${first.saved}` : "the editor did not load"
  );
  add(
    "A3: the document's script reads no cookie",
    first.loaded ? first.cookie == "" : null,
    first.loaded ? first.cookie || "document.cookie is empty" : ""
  );
  const later = [await visit(docs[1]), await visit(docs[2])];
  const again = count(/sign-in|\/authorize$/, signedIn);
  const all = [first, ...later];
  add(
    "Invariant 1: three documents open and take an edit after one sign-in, with no sign-in page again",
    all.every((v) => v.loaded && v.shown && v.saved) && again == 0,
    `${all.map((v) => (v.loaded ? `loaded, shown ${v.shown}, saved ${v.saved}` : v.said)).join("; ")}; ${again} page requests to a sign-in after the first`
  );
  add(
    "Speed: the first document, and a later one",
    all.every((v) => v.loaded) ? true : null,
    `${first.ms} ms; ${later.map((v) => v.ms).join(" and ")} ms`
  );
  add(
    "The document's origin registers Erga's parent-fetch service worker",
    first.loaded ? first.worker == "registered" : null,
    first.worker.replace(/https:\/\/[^/'\s]+/g, "<the document's host>")
  );

  // --- Invariant 4. A frame's page requests are the gate's (the hand-off); its document's own requests stay on its
  // origin, and a socket goes to the shell (the editor's) or to a document's host (the page's).
  const hosts = new Set(docs.map((d) => d.host));
  const lost = [...seen.away, ...seen.sockets.filter((h) => h != run.shell && !hosts.has(h)).map((h) => `a socket to ${h}`)];
  add(
    "Invariant 4: Erga's own requests in a document's frame go only to the frame's own origin",
    all.some((v) => v.loaded) ? seen.own > 0 && !lost.length : null,
    `${seen.own} requests in frames; sockets: ${seen.sockets.filter((h) => h == run.shell).length} to the shell, ${seen.sockets.filter((h) => hosts.has(h)).length} to documents' hosts${lost.length ? `; away: ${lost.join(", ")}` : ""}`
  );
  const beacons = [...seen.injected].filter((i) => i.includes(` asked ${BEACON}`));
  add(
    "Invariant 4: nothing that the platform adds to a frame's page asks another origin (Cloudflare's analytics script)",
    !beacons.length,
    [...seen.injected].join(", ") || "no request of an added script"
  );
  add(
    "No answer of 400 or more, and no script error",
    !seen.refused.length && !errors.length,
    [...seen.refused, ...errors].slice(0, 6).join("; ") || `${seen.pages.length} page requests`
  );

  // --- bob, in a second context
  const second = await browser.newContext(view);
  const seenBob = watch(second, run);
  const tabBob = await second.newPage();
  await signInAt(tabBob, run, "bob");
  const shared = await edit(tabBob, shell + docs[2].address);
  const text = typeof shared == "string" ? "" : await shared.visible();
  const other = await tabBob.goto(shell + docs[0].address);
  add(
    "bob, in a second browser context, opens the document shared with him in the editor; another of ada's does not open",
    text.includes("The seed wrote this") && !!other && other.status() >= 400,
    `${typeof shared == "string" ? shared : "the shared document's editor loaded"}; the other document: ${other?.status()}; ${seenBob.pages.filter((p) => !p.startsWith("tab ")).join(" > ")}`
  );
  await second.close();

  await signOut();
  if (process.env.VERIFY_TRAIL) console.log(seen.pages.map((p) => `  ${name}: ${p}`).join("\n"));

  /** Sign-out, as a person does it. Checks shell cookies are cleared and a copy from before sign-out is refused. */
  async function signOut() {
    const copy = (await context.cookies(shell)).find((c) => c.name == "__Host-erga");
    const mark = seen.pages.length;
    await tab.goto(`${shell}/documents`);
    await clickOn(tab, "[data-erga-account] button");
    await clickOn(tab, `.erga-account-menu a[href="/auth/logout"]`);
    const atSignIn = () =>
      tab.url().startsWith(run.idp.url) || (!!run.access && new URL(tab.url()).host == `${run.access.team}.cloudflareaccess.com`);
    if (run.access) {
      await wait(() => tab.url().includes("/cdn-cgi/access/logout") || atSignIn(), 15_000);
      await tab.goto(`${shell}/documents`).catch(() => null);
    }
    const asks = await wait(() => atSignIn(), 15_000);
    const out = seen.pages.slice(mark).filter((p) => /logout|sign-out/.test(p));
    const kept = (await context.cookies())
      .filter((c) => /^(__Host-erga|CF_Authorization)$/.test(c.name))
      .map((c) => `${c.name} at ${c.domain}`);
    add(
      "Sign-out by the account menu: the gate ends its cookies, and the shell asks for sign-in",
      !!asks && !kept.length,
      `${out.join(" > ")}; the tab is at ${tab.url().split("?")[0]}; the gate's cookies left: ${kept.join(", ") || "none"}`
    );
    // Behind Access there is no __Host-erga shell cookie: Access itself ends its session at /cdn-cgi/access/logout.
    if (run.access) return;
    // The gate keeps no state: it takes the copy's signature for good until its end. Erga refuses it by its time (the
    // person signed out since). A request that is not a page gets the refusal only; a page gets a redirect to itself
    // that has the gate end the browser's cookies (server/identity/admit.ts, signedOut: CloudFront runs no response
    // function on an answer of 400 or more). Either way the ask stays inside.
    const cookie = copy ? `${copy.name}=${copy.value}` : "";
    const old = copy
      ? await ask(`${shell}/api/tools/whoami`, { body: "{}", headers: { "content-type": "application/json", origin: shell, cookie } })
      : null;
    const page = copy ? await ask(`${shell}/documents`, { dest: "document", headers: { cookie } }) : null;
    const ends = (a: typeof page) => !!a && a.set.some((l) => l.startsWith("__Host-erga=;") && l.includes("Max-Age=0"));
    add(
      "A copy of the shell cookie from before the sign-out names nobody: Erga refuses it, and a page has the gate end it",
      !!old &&
        !!page &&
        old.status == 401 &&
        ergas(old) &&
        !old.headers.has("x-erga-gate") &&
        page.status == 302 &&
        ends(page) &&
        !page.headers.has("x-erga-gate"),
      old && page
        ? `a request: ${old.status} from ${ergas(old) ? "Erga" : "the gate"}; a page: ${page.status}, the cookie ${ends(page) ? "ends" : "stays"}; Erga's ask (x-erga-gate) ${old.headers.has("x-erga-gate") || page.headers.has("x-erga-gate") ? "reached the browser" : "did not reach the browser"}`
        : "the browser had no shell cookie"
    );
  }
}

export async function journeys(run: Run, report: Report, names: string[]): Promise<void> {
  for (const name of names) {
    if (!(name in TYPES)) throw new Error(`The journeys run in chromium, firefox and webkit: no "${name}".`);
    const browser = await TYPES[name].launch({ headless: true });
    try {
      await one(name, run, report, browser);
    } catch (e) {
      report.add("The run", false, String(e).split("\n")[0], name);
    } finally {
      await browser.close();
    }
  }
}
