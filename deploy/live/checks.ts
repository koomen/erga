// The live checks of a test instance (`bun erga live <host>`): what Pete checked by hand after each deploy, done by its
// test people (setup.ts: ada its admin, bob and cy), in real browsers, headless, each person in a new profile.
// Playwright's Chromium, Firefox and WebKit run side by side (at most 4 at once); the checks that change what the
// instance holds (a token) run once, in Chromium, after them. Each check prints one line: PASS,
// FAIL (with what it saw) or SKIP (why it can't run here), and the run ends with exit code 1 on a FAIL.
//
// What it makes it deletes at its end: its documents (named "Live check ..."), and the tokens it approved (an app's,
// and the bridge's of attach.ts, the check of a real terminal agent attached to a document's pane). The
// exception to "an agent never makes a token" (AGENTS.md, rule 1): a token for a test person on a test instance,
// made in a headless browser by that person's approval, and revoked in the same run. Never for a real person.
//
// Where anyone may come in (open): the sign-in at the issuer beside the instance's own, sign-out and the issuer's
// account chooser after it, a cold link, two tabs, Settings (a token's scope and revoke), the approval pages' words, the documents' frames (a link's address, that address in a new profile,
// a PDF), and the gate's own answers. Members only: the gate's sign-in and sign-out, a cold link through it, two tabs,
// a cancel at the issuer, and the hand-off of a document's frame (verify's journeys say how each browser passes it).
//
// Trap: Playwright's WebKit keeps no cookie that a frame on another site sets (deploy/verify/journeys.ts): where the
// documents are on another site, it gets the gate's page for an unsupported browser, and that is its pass; and a
// frame's second request (a link in it) has no pass, where the first one had it in its address.

import { loadavg } from "node:os";
import { type Browser, type BrowserContext, type BrowserType, chromium, firefox, type Page, webkit } from "playwright-core";
import { type AwsEntry, type Entry, entryOf, ergaDir, isAws, readConfig } from "../cli/config.ts";
import { ROOT } from "../root.ts";
import { checkAgentWrites } from "./agent-writes.ts";
import { checkApprovalWords, checkGrantCap, checkSettings, checkTrustedSilentConnect } from "./agents.ts";
import { type AttachWarmup, startAttachWarmup } from "./attach.ts";
import { ALB_COOKIE_PREFIX } from "../../gate/alb.ts";
import { checkAwsAlbCrossSiteBrowser, checkAwsPrivateAgent, isAlbAwsEntry, runAwsGateProbes } from "./aws.ts";
import { checkEditComments, checkOffline, type FrameCheckDeps } from "./frames.ts";
import { checkReaderRecheck, restorePending } from "./reader-recheck.ts";
import {
  formatPageTrace,
  frameCssResult,
  issuerLanding,
  liveConcurrency,
  maskCallbackUrl,
  maskLiveUrl,
  removeToken,
  runPool,
  traceOf,
  watchCallback,
  watchPage,
} from "./helpers.ts";
import { checkServiceAgent } from "./service-agent.ts";
import { type Live, loadLive, PEOPLE, type Person, refusal, setPending } from "./setup.ts";
import { machineActive, takeSlot, waitUntilClear } from "../../dev/turn.ts";
import { recordLoadSpike, recordTelemetry } from "../../dev/workflow/telemetry.ts";

const TYPES: Record<string, BrowserType> = { chromium, firefox, webkit };
export const BROWSERS = Object.keys(TYPES);
/** Distinct test person per browser so parallel `/auth/logout` (`users.endSessions`) never revokes a sibling browser's session. */
export const BROWSER_PERSON: Record<string, Person> = { chromium: "ada", firefox: "bob", webkit: "cy" };
const BROWSER_CHECKS = ["sign-in", "cold-link", "frames", "two-tabs"] as const;
const ONCE_CHECKS = [
  "edit-comments",
  "agent-writes",
  "offline",
  "settings",
  "grant-cap",
  "trusted-connect",
  "approval-words",
  "gate-answers",
  "cross-site",
  "private-agent",
  "service-agent",
  "attach",
  "cancel",
  "reader-recheck",
] as const;
/** The checks, by the names that --only takes. */
export const CHECKS: readonly string[] = [...BROWSER_CHECKS, ...ONCE_CHECKS];
const WAIT = 20_000;

type Ok = { ok: boolean | null; note: string };
const pass = (note = ""): Ok => ({ ok: true, note });
const fail = (note: string): Ok => ({ ok: false, note });

/** The run's lines, as they come. */
class Report {
  rows: { check: string; browser: string; ok: boolean | null; note: string }[] = [];
  add(check: string, browser: string, r: Ok) {
    this.rows.push({ check, browser, ...r });
    const mark = r.ok == null ? "SKIP" : r.ok ? "PASS" : "FAIL";
    console.log(`${mark}  ${browser ? `[${browser}] ` : ""}${check}${r.note ? `: ${r.note}` : ""}`);
  }
}

/** One instance's run: its file, its addresses, and what the run made. */
interface Run {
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
}

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);

/** Summarises every frame's masked URL, body text, DOM state, and recorded network/navigation trace for failure diagnostics. */
async function describeFrames(page: Page): Promise<string> {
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
  return `${parts.join(" | ")}${formatPageTrace(traceOf(page), dom)}`;
}

/** `page.goto` that watches network/navigation state and reports target URL, frames, and trace on timeout or failure. */
async function gotoPage(page: Page, url: string): Promise<void> {
  watchPage(page);
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
  } catch (e) {
    throw new Error(`goto ${maskLiveUrl(url)}: ${short(e)} — frames: ${await describeFrames(page)}`);
  }
}
async function until<T>(ready: () => T | Promise<T>, ms = WAIT): Promise<T | null> {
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
const workerName = (run: Run) => run.l.issuer.worker.replace(/^erga-live-/, "");

/** The issuer's form, as a person fills it: their name, the password. False: no form showed. */
async function atIssuer(run: Run, page: Page, who: Person | "cancel", doneAt?: string): Promise<boolean> {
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
const backAt = (run: Run, page: Page, path: string, aborted?: () => boolean) =>
  until(() => {
    if (aborted?.()) return "aborted";
    const u = new URL(page.url());
    return u.origin == run.origin && u.pathname.startsWith(path) ? u.pathname : null;
  }).then((v) => (v == "aborted" ? null : v));

/** Completes the first-sign-in username step when `usernames` is `choose`, or waits until landing at `next`. */
async function finishUsername(run: Run, page: Page, who: Person, next: string, aborted?: () => boolean): Promise<void> {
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
async function signIn(run: Run, context: BrowserContext, who: Person, next = "/documents"): Promise<{ page: Page; form: boolean }> {
  const page = await context.newPage();
  watchPage(page);
  const cb = watchCallback(page, run.origin);
  const start = run.l.mode == "open" ? `/auth/oidc?next=${encodeURIComponent(next)}` : next;
  await page.goto(run.origin + start, { waitUntil: "domcontentloaded" });
  const form = await atIssuer(run, page, who, next);
  // A new member's first sign-in, where the setting usernames is choose: they choose their name, as a person does.
  await finishUsername(run, page, who, next, cb.failed);
  if (cb.failed() || !(await backAt(run, page, next, cb.failed))) {
    throw new Error(`${who}'s sign-in ended at ${maskCallbackUrl(page.url())}${await cb.detail()}`);
  }
  return { page, form };
}

/** A tool of the instance (POST /api/tools/<name>), as the person of `page` runs it from the site's own page. */
async function tool<T = Record<string, unknown>>(run: Run, page: Page, name: string, args: Record<string, unknown>): Promise<T> {
  const r = await page.request.post(`${run.origin}/api/tools/${name}`, { headers: { Origin: run.origin }, data: args });
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: T; error?: string };
  if (!r.ok() || body.ok === false) throw new Error(`${name}: ${r.status()} ${body.error ?? ""}`);
  return body.result as T;
}

/** A document of `page`'s person, with an editable paragraph, an image, a stylesheet, a linked page and a PDF: its address and id. */
async function newDoc(run: Run, page: Page, what: string, own = false): Promise<{ address: string; id: string; marker: string }> {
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
const docFrame = (page: Page, text: string, ms = WAIT) =>
  until(async () => {
    for (const f of page.frames()) {
      if (f == page.mainFrame()) continue;
      if ((await f.innerText("body").catch(() => "")).includes(text)) return f;
    }
    return null;
  }, ms);

/** Whether `page` shows a way to sign in (the instance's page, or the issuer's form). */
const asksSignIn = async (run: Run, page: Page) =>
  new URL(page.url()).origin == run.issuer ||
  new URL(page.url()).pathname.startsWith("/auth/") ||
  /Sign in to open this document|Continue with /.test(await page.innerText("body").catch(() => ""));

// ------------------------------------------------------------------ in each browser

/** The checks that each browser runs, each browser using its own test person so parallel sign-outs never collide. */
async function inBrowser(
  run: Run,
  name: string,
  browser: Browser,
  only: (c: string) => boolean,
  browserParallel: boolean,
  onSignInDone?: () => void
): Promise<void> {
  const person: Person = BROWSER_PERSON[name] ?? "ada";
  const add = (check: string, r: Ok) => run.report.add(check, name, r);
  const fresh = () => browser.newContext({ viewport: { width: 1100, height: 800 } });
  const check = async (id: string, title: string, body: () => Promise<Ok>) => {
    if (!only(id)) return;
    let r: Ok;
    try {
      r = await body();
    } catch (e) {
      r = fail(short(e));
    }
    add(title, r);
  };
  const ownerCtx = await fresh();
  let owned: { page: Page; doc: Awaited<ReturnType<typeof newDoc>> } | null = null;
  let ownedPromise: Promise<{ page: Page; doc: Awaited<ReturnType<typeof newDoc>> }> | null = null;
  const ownerDoc = async () => {
    ownedPromise ??= (async () => {
      const page = (await signIn(run, ownerCtx, person)).page;
      owned = { page, doc: await newDoc(run, page, name, true) };
      return owned;
    })();
    return (await ownedPromise).doc;
  };

  try {
    // sign-in calls /auth/logout (`users.endSessions`), so it runs first; after it, this person never signs out again.
    try {
      await check("sign-in", "Sign-in at the test issuer, sign-out, and the issuer's account chooser after it", async () => {
        const context = await fresh();
        try {
          const page = await context.newPage();
          if (run.l.mode == "open") {
            await page.goto(`${run.origin}/auth/sign-in?next=/documents`, { waitUntil: "domcontentloaded" });
            const text = await page.innerText("body");
            if (!text.includes("Continue with Test issuer") || !text.includes("Continue with GitHub"))
              return fail(`the sign-in page offers: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
            await page.click("a.provider.oidc", { noWaitAfter: true });
          } else await page.goto(`${run.origin}/documents`, { waitUntil: "domcontentloaded" });
          if (!(await atIssuer(run, page, person))) return fail(`no issuer's form at ${page.url()}`);
          await finishUsername(run, page, person, "/documents");
          if (!(await backAt(run, page, "/documents"))) return fail(`the sign-in ended at ${page.url()}`);
          const corner = await until(async () => (await page.getAttribute("[data-erga-account]", "data-erga-account")) || null);
          // Signed in at the issuer: a second sign-in shows no form.
          const again = await signIn(run, context, person);
          if (again.form) return fail("a second sign-in showed the issuer's form, with no sign-out between");
          await again.page.close();
          await page.click("[data-erga-account] button");
          await page.click(`.erga-account-menu a[href="/auth/logout"]`);
          const out = await until(async () => {
            const u = new URL(page.url());
            const said = await page.innerText("body").catch(() => "");
            return run.l.mode == "open" ? u.origin == run.origin && u.pathname == "/" : /You signed out/.test(said) ? u.pathname : null;
          });
          if (!out) return fail(`sign-out ended at ${page.url()}`);
          const left = (await context.cookies(run.origin)).filter(
            (c) => /erga$/.test(c.name.replace(/^__Host-/, "")) || c.name.startsWith(ALB_COOKIE_PREFIX)
          );
          if (left.length) return fail(`after sign-out the browser keeps ${left.map((c) => c.name).join(", ")}`);
          if (run.l.mode == "members") {
            // The page that says so stays: nothing signs them in again by itself.
            await page.waitForTimeout(1500);
            if (!/You signed out/.test(await page.innerText("body"))) return fail(`"You signed out" did not stay: ${page.url()}`);
          }
          const chooser = await signIn(run, context, person);
          if (!chooser.form) return fail("the sign-in after the sign-out did not ask the issuer which account");
          return pass(
            `signed in as ${person} (corner: ${corner}), signed out to ${run.l.mode == "open" ? "home" : `"You signed out" (${out})`}, and the issuer asked which account the next time`
          );
        } finally {
          await context.close();
        }
      });
    } finally {
      onSignInDone?.();
    }

    const restTasks: (() => Promise<void>)[] = [
      () =>
        check("cold-link", "A cold link: a document's address in a new profile signs in, and ends at the document", async () => {
          const d = await ownerDoc();
          const context = await fresh();
          try {
            const page = await context.newPage();
            const cb = watchCallback(page, run.origin);
            await gotoPage(page, run.origin + d.address);
            if (run.l.mode == "open") {
              const said = await page.innerText("body");
              if (!/Sign in to open this document/.test(said)) return fail(`the page says: ${said.replace(/\s+/g, " ").slice(0, 160)}`);
              await page.click("a.provider.oidc", { noWaitAfter: true });
            }
            if (!(await atIssuer(run, page, person))) return fail(`no issuer's form at ${maskCallbackUrl(page.url())}`);
            await finishUsername(run, page, person, d.address, cb.failed);
            if (cb.failed() || !(await backAt(run, page, d.address, cb.failed)))
              return fail(`the sign-in ended at ${maskCallbackUrl(page.url())}${await cb.detail()}`);
            return await frameOpens(page, d.marker);
          } finally {
            await context.close();
          }
        }),

      () =>
        check("frames", "A document's frame: a link's address, that address in a new profile, images, and a PDF", async () => {
          const d = await ownerDoc();
          const page = await ownerCtx.newPage();
          await gotoPage(page, run.origin + d.address);
          const opened = await frameOpens(page, d.marker);
          const frame = opened.ok === true ? await docFrame(page, d.marker, 2000) : null;
          if (!frame) return opened;
          const frameOrigin = new URL(frame.url()).origin;
          // What a person copies from a link (its href, as the browser resolves it): the page's own address, with no pass.
          const href = await frame.$eval("#next", (a) => (a as HTMLAnchorElement).href);
          const pdfHref = await frame.$eval("#pdf", (a) => (a as HTMLAnchorElement).href);
          if (/\/t\/|erga-pass/.test(href)) return fail(`the link's address carries a pass: ${href}`);
          const frameCookies = await ownerCtx.cookies(frameOrigin);
          const frameSrc = (await page.getAttribute("#frame", "src")) ?? "";
          if (/erga-pass/.test(frameSrc)) return fail(`#frame src carries a pass: ${maskLiveUrl(frameSrc)}`);
          const docCookie = await frame.evaluate(() => document.cookie).catch(() => "");
          if (frameCookies.length || docCookie)
            return fail(`parent-fetch frame holds cookies: ${frameCookies.map((c) => c.name).join(",") || docCookie}`);
          const cookieNote = `${frameCookies.length} frame cookie${frameCookies.length == 1 ? "" : "s"} (parent-fetch)`;
          const h1Color =
            (await until(
              () => frame.$eval("h1", (el) => getComputedStyle(el).color).then((c) => (c == "rgb(0, 128, 128)" ? c : null)),
              5000
            )) ?? (await frame.$eval("h1", (el) => getComputedStyle(el).color).catch(() => ""));
          const css = frameCssResult({ h1Color });
          if (!css.ok) return fail(css.error);
          const imgOk = await until(
            () =>
              frame.evaluate(() => {
                const img = document.getElementById("img") as HTMLImageElement | null;
                return img?.complete && (img?.naturalWidth ?? 0) > 0 ? img.naturalWidth : null;
              }),
            WAIT
          );
          if (!imgOk) return fail("image dot.svg failed to load in frame");
          // The PDF: verify Range 206 + full 200 application/pdf through the frame's SW, and inline serving at the app address.
          const inFrame = await frame.evaluate(async (u: string) => {
            const r206 = await fetch(u, { headers: { Range: "bytes=0-15" } });
            const b206 = await r206.text();
            const r200 = await fetch(u);
            const b200 = await r200.text();
            return {
              status: r200.status,
              type: r200.headers.get("content-type") ?? "",
              ok200: b200.startsWith("%PDF-1.1"),
              rangeStatus: r206.status,
              rangeHeader: r206.headers.get("content-range") ?? "",
              ok206: b206.startsWith("%PDF-1.1"),
            };
          }, pdfHref);
          const own = await ownerCtx.request.get(`${run.origin}${d.address}/file.pdf`, { headers: { "Sec-Fetch-Dest": "iframe" } });
          const h = own.headers();
          if (
            inFrame.status != 200 ||
            !inFrame.type.includes("application/pdf") ||
            !inFrame.ok200 ||
            inFrame.rangeStatus != 206 ||
            !inFrame.rangeHeader ||
            !inFrame.ok206
          )
            return fail(`the PDF in the frame answers ${JSON.stringify(inFrame)}`);
          if (
            own.status() != 200 ||
            !/inline/.test(h["content-disposition"] ?? "") ||
            !/default-src 'none'; frame-ancestors 'self'/.test(h["content-security-policy"] ?? "")
          )
            return fail(`${d.address}/file.pdf answers ${own.status()} ${h["content-disposition"]} / ${h["content-security-policy"]}`);
          // The copied address, in a new profile: shows nothing of the document and leads to sign-in.
          const context = await fresh();
          try {
            const other = await context.newPage();
            await gotoPage(other, href);
            const said = await other.innerText("body").catch(() => "");
            if (said.includes(d.marker)) return fail(`a new profile sees the document at ${href}`);
            if (!(await until(() => asksSignIn(run, other), 5000)))
              return fail(`a new profile at ${href} ends at ${other.url()}: ${said.slice(0, 120)}`);
            const plain = await fetch(href, { redirect: "manual" });
            if (plain.status == 200) return fail(`a request with no cookie gets ${href}`);
            return pass(
              `the link copies as ${new URL(href).host}${new URL(href).pathname} (${cookieNote}, ${css.note}, image ok, PDF 206+200), asks a new profile to sign in (a bare request: ${plain.status}); the PDF opens in the frame, and inline at the document's address`
            );
          } finally {
            await context.close();
          }
        }),

      ...(only("two-tabs") && name == "chromium"
        ? [
            () =>
              check("two-tabs", "Two tabs at /documents, signed out: each finishes the issuer's page, and both end signed in", async () => {
                const context = await fresh();
                try {
                  const [a, b] = [await context.newPage(), await context.newPage()];
                  for (const p of [a, b]) {
                    await p.goto(`${run.origin}/documents`, { waitUntil: "domcontentloaded" });
                    if (run.l.mode == "open" && (await p.locator("a.provider.oidc").count())) {
                      await p.click("a.provider.oidc", { noWaitAfter: true });
                      await until(() => new URL(p.url()).origin == run.issuer);
                    }
                  }
                  for (const p of [a, b]) {
                    if (new URL(p.url()).origin == run.issuer) await atIssuer(run, p, person);
                  }
                  if (isAlbAwsEntry(run.aws)) {
                    // AWS ALB overwrites its single AWSALBAuthNonce cookie when a second tab starts sign-in: the newer tab
                    // completes at /documents and sets AWSELBAuthSessionCookie-*, while the superseded tab's /oauth2/idpresponse
                    // is refused cleanly by ALB (401) right away and opens /documents immediately on navigation.
                    const [aPath, bEnded] = await Promise.all([
                      until(() => {
                        const u = new URL(a.url());
                        return u.origin == run.origin && (u.pathname.startsWith("/documents") || u.pathname == "/oauth2/idpresponse")
                          ? u.pathname
                          : null;
                      }),
                      backAt(run, b, "/documents"),
                    ]);
                    if (!bEnded) return fail(`newer tab ended at ${maskCallbackUrl(b.url())}`);
                    if (!aPath?.startsWith("/documents")) {
                      const u = new URL(a.url());
                      if (u.origin != run.origin || u.pathname != "/oauth2/idpresponse")
                        return fail(`superseded tab ended at ${maskCallbackUrl(a.url())}`);
                      await a.goto(`${run.origin}/documents`, { waitUntil: "domcontentloaded" });
                      if (!(await backAt(run, a, "/documents"))) return fail(`superseded tab reload ended at ${maskCallbackUrl(a.url())}`);
                      return pass(
                        "newer tab signed in; superseded ALB nonce callback refused cleanly and /documents opened with session cookie"
                      );
                    }
                    return pass();
                  }
                  const ended = await Promise.all([a, b].map((p) => backAt(run, p, "/documents")));
                  return ended.every(Boolean)
                    ? pass()
                    : fail(`the tabs ended at ${maskCallbackUrl(a.url())} and ${maskCallbackUrl(b.url())}`);
                } finally {
                  await context.close();
                }
              }),
          ]
        : []),
    ];
    if (browserParallel) await Promise.all(restTasks.map((fn) => fn()));
    else for (const fn of restTasks) await fn();
  } finally {
    const made = owned as { page: Page; doc: { id: string } } | null;
    if (made) await tool(run, made.page, "delete_document", { document: made.doc.id }).catch(() => null);
    await ownerCtx.close();
  }
}

/** Whether the document opens in `page`'s frame. */
async function frameOpens(page: Page, marker: string): Promise<Ok> {
  if (await docFrame(page, marker)) return pass("parent-fetch");
  return fail(`the document's frame did not show it: ${await describeFrames(page)}`);
}

// ------------------------------------------------------------------ once, in Chromium

/**
 * Members only: bob and cy have an explicit user role, so each has a row on the Access page, before browsers sign them
 * in. Who comes in is the test issuer's to say: with single sign-on everyone admitted is a user.
 */
async function ensureMembers(run: Run, adaPage: Page): Promise<void> {
  if (run.l.mode != "members") return;
  for (const p of ["bob", "cy"] as const)
    await tool(run, adaPage, "set_user", { action: "add", provider: "sso", handle: PEOPLE[p].email, role: "user" }).catch(() => null);
}

/**
 * The checks that run once, in Chromium:
 *   - On Cloudflare (`overlapOnceWithBrowsers`), Phase 1 starts as soon as Chromium's `sign-in` finishes and overlaps
 *     with Firefox/WebKit; on single-node AWS EC2 `celld`, browser-driven `once()` checks wait for `browsersDone`
 *     while zero-EC2-load AWS API / SSM probes and `attachWarmup` already ran in the background from t=0.
 *   - Phase 2 runs after all browsers and Phase 1 finish: global-setting mutators (`grant-cap` on `sign_in_days` and
 *     `service-agent` on `embedded_agent`, which touch disjoint settings).
 */
async function once(
  run: Run,
  browser: Browser,
  only: (c: string) => boolean,
  membersEnsured: boolean,
  coord: {
    plan: ReturnType<typeof liveConcurrency>;
    adaReady: Promise<void>;
    browsersDone: Promise<void>;
    attachWarmup: AttachWarmup | null;
    awsGateProbe: Promise<{ problems: string[]; summary: string }> | null;
    awsPrivateProbe: Promise<Ok> | null;
  }
): Promise<void> {
  await (coord.plan.overlapOnceWithBrowsers ? coord.adaReady : coord.browsersDone);
  const fresh = () => browser.newContext({ viewport: { width: 1100, height: 800 } });
  const check = async (id: string, title: string, body: () => Promise<Ok>) => {
    if (!only(id)) return;
    let r: Ok;
    try {
      r = await body();
    } catch (e) {
      r = fail(short(e));
    }
    run.report.add(title, "", r);
  };
  const ada = await fresh();
  const adaPage = (await signIn(run, ada, "ada")).page;
  try {
    // Members only: the people's rows, by their addresses at the issuer.
    if (!membersEnsured) await ensureMembers(run, adaPage);

    const withPage = async <T>(fn: (page: Page) => Promise<T>): Promise<T> => {
      const p = await ada.newPage();
      try {
        return await fn(p);
      } finally {
        await p.close().catch(() => {});
      }
    };

    const frameDeps: FrameCheckDeps = {
      origin: run.origin,
      stamp: run.stamp,
      waitMs: WAIT,
      ada,
      adaPage,
      fresh,
      signIn: (ctx, who, next) => signIn(run, ctx, who, next),
      newDoc: (what) => newDoc(run, adaPage, what),
      tool: (name, args) => tool(run, adaPage, name, args),
      gotoPage,
      docFrame,
      frameOpens: (p, m) => frameOpens(p, m),
      describeFrames,
      until,
    };

    const trustedConnectTask = () =>
      check(
        "trusted-connect",
        "A deploy-trusted OAuth client connects silently without consent and receives strictly documents scope",
        () =>
          checkTrustedSilentConnect({
            origin: run.origin,
            adaPage,
            aws: run.aws,
            vars: run.entry?.vars,
            tokens: run.tokens,
            tool: (name, args) => tool(run, adaPage, name, args ?? {}),
            until,
          })
      );

    // On AWS privateHost, trusted-connect diffs whoami().tokens before/after to identify its grant, so run it after
    // concurrent token-minting checks (settings, attach) finish and before grant-cap mutates sign_in_days.
    const deferTrusted = !!run.aws?.aws.privateAgent;

    const phase1Tasks: (() => Promise<void>)[] = [
      () =>
        check(
          "edit-comments",
          "Editing and comments: real typing saves across reload, a comment adds and resolves, with no edit key under parent-fetch",
          () => checkEditComments(frameDeps)
        ),
      () =>
        check(
          "agent-writes",
          "An agent's writes from memory keep what a person typed, and a line written as a search showed it has her words one time",
          () => checkAgentWrites({ ...frameDeps, tokens: run.tokens })
        ),
      () => check("offline", "Offline reload: a document's frame shows its last copy with no network", () => checkOffline(frameDeps)),
      () =>
        check(
          "settings",
          "Settings: an approved app's token gets admin power and loses it, then Revoke stops it and closes a live bridge socket at once",
          () =>
            withPage((p) =>
              checkSettings({
                origin: run.origin,
                page: p,
                stamp: run.stamp,
                waitMs: WAIT,
                tokens: run.tokens,
                removeToken: (id) => removeToken(run.tokens, id),
                tool: (name, args) => tool(run, adaPage, name, args),
                until,
              })
            )
        ),
      () =>
        check(
          "gate-answers",
          run.aws
            ? "AWS edge refusal of unauthenticated requests, /api/health refused outside and healthy via SSM, frame elsewhere empty"
            : "The gate's answers: HEAD as GET, a method it takes not, the app's other address, a frame on another site",
          async () => {
            const problems: string[] = [];
            const probePromise = (async (): Promise<string> => {
              if (run.aws) {
                const res = await (coord.awsGateProbe ?? runAwsGateProbes(run.origin, run.aws));
                problems.push(...res.problems);
                return res.summary;
              }
              const sub = new URL(run.l.issuer.url).host.split(".").slice(-3, -2)[0];
              const [head, get, del, other] = await Promise.all([
                fetch(`${run.origin}/api/health`, { method: "HEAD" }),
                fetch(`${run.origin}/api/health`),
                fetch(`${run.origin}/.well-known/oauth-authorization-server`, { method: "DELETE" }),
                fetch(`https://${workerName(run)}.${sub}.workers.dev/`).catch(() => null),
              ]);
              if (head.status != get.status) problems.push(`HEAD /api/health ${head.status}, GET ${get.status}`);
              if (del.status != 405) problems.push(`DELETE of the metadata: ${del.status}`);
              const otherText = other ? await other.text() : "";
              const otherSaid = !other
                ? "no answer"
                : otherText.startsWith("<!DOCTYPE")
                  ? `${other.status} (Cloudflare's own page: the address is off)`
                  : `${other.status} ${otherText.slice(0, 40).trim()}`;
              if (other && other.status != 404) problems.push(`the app's workers.dev address answers ${otherSaid}`);
              return `HEAD ${head.status} as GET, DELETE 405, the workers.dev address ${otherSaid}`;
            })();
            // A document's address in a frame on another site stays empty (overlapped with the HTTP/AWS probes above).
            const framePromise = withPage(async (page) => {
              const d = await newDoc(run, adaPage, "framed");
              await page.route("https://elsewhere.example/", (r) =>
                r.fulfill({
                  contentType: "text/html",
                  body: `<iframe id="f" src="${run.origin}${d.address}" width="600" height="400"></iframe>`,
                })
              );
              await page.goto("https://elsewhere.example/");
              await page.waitForTimeout(3000);
              const seen = await Promise.all(page.frames().map((f) => f.innerText("body").catch(() => "")));
              if (seen.some((s) => s.includes(d.marker))) problems.push("a frame on another site shows the document");
            });
            const [detail] = await Promise.all([probePromise, framePromise]);
            return problems.length ? fail(problems.join("; ")) : pass(`${detail}, the frame elsewhere empty`);
          }
        ),
      () =>
        check("approval-words", 'The approval pages say "An app that calls itself <name> wants to act for you"', () =>
          withPage((p) => checkApprovalWords({ origin: run.origin, adaPage: p, vars: run.entry?.vars }))
        ),
      () =>
        check(
          "cancel",
          "A cancel at the issuer: the sign-in page says so (open), or the page that the sign-in was refused (members)",
          async () => {
            const context = await fresh();
            try {
              const page = await context.newPage();
              let cancelStatus = 0;
              page.on("response", (res) => {
                try {
                  const u = new URL(res.url());
                  if (u.origin == run.origin && u.pathname == "/oauth2/idpresponse") cancelStatus = res.status();
                } catch {}
              });
              await page.goto(run.l.mode == "open" ? `${run.origin}/auth/oidc?next=/documents` : `${run.origin}/documents`, {
                waitUntil: "domcontentloaded",
              });
              if (!(await atIssuer(run, page, "cancel"))) return fail(`no issuer's form at ${page.url()}`);
              const alb = isAlbAwsEntry(run.aws);
              const want =
                run.l.mode == "open"
                  ? /You canceled the sign-in attempt/
                  : alb
                    ? /refused|unauthorized|authorization required|401/i
                    : /refused/i;
              const said = await until(async () => {
                const t = await page.innerText("body").catch(() => "");
                if (want.test(t)) return t;
                return alb && cancelStatus == 401 ? `ALB ${cancelStatus}` : null;
              }, 10_000);
              return said ? pass(said.replace(/\s+/g, " ").slice(0, 100)) : fail(`a cancel ended at ${page.url()}`);
            } finally {
              await context.close();
            }
          }
        ),
    ];

    if (!deferTrusted) phase1Tasks.push(trustedConnectTask);
    if (isAlbAwsEntry(run.aws))
      phase1Tasks.push(() =>
        check(
          "cross-site",
          "ALB SameSite=None cross-site browser refusal: WebSockets on every socket route and no-cors fetch refused 403 from another origin",
          async () => {
            const d = await newDoc(run, adaPage, "cross-site");
            return checkAwsAlbCrossSiteBrowser(ada, run.origin, d.id);
          }
        )
      );
    if (run.aws)
      phase1Tasks.push(() =>
        check(
          "private-agent",
          "AWS private agent listener: unreachable outside, non-agent paths 404, agent paths over private listener only",
          () => coord.awsPrivateProbe ?? checkAwsPrivateAgent(run.aws!)
        )
      );
    if (run.l.mode == "open")
      phase1Tasks.push(() =>
        check("admin-auth", "The admins' Sign-in page shows the test issuer, read only, beside GitHub", () =>
          withPage(async (p) => {
            await p.goto(`${run.origin}/admin/auth`, { waitUntil: "domcontentloaded" });
            const section = await p.innerText(`section[data-provider="oidc"]`).catch(() => "");
            return /Test issuer/.test(section) &&
              /The deploy sets it/.test(section) &&
              (await p.locator(`section[data-provider="oidc"] input`).count()) == 0
              ? pass(section.replace(/\s+/g, " ").slice(0, 120))
              : fail(`its section: "${section.slice(0, 160)}"`);
          })
        )
      );

    let doneOAuth!: () => void;
    let doneDetach!: () => void;
    const attachOAuthDone = new Promise<void>((r) => (doneOAuth = r));
    const attachDetached = new Promise<void>((r) => (doneDetach = r));
    const attachLane =
      only("attach") && coord.attachWarmup
        ? withPage((p) =>
            coord.attachWarmup!.finish({
              origin: run.origin,
              page: p,
              newDoc: async () => {
                const d = await newDoc(run, adaPage, "attach");
                removeToken(run.docs, d.id);
                return d;
              },
              tool: (name, args) => tool(run, adaPage, name, args),
              until,
              line: (step, r) => run.report.add(step, "", r),
              tokens: run.tokens,
              onOAuthDone: doneOAuth,
              onDetached: doneDetach,
            })
          ).finally(() => (doneOAuth(), doneDetach()))
        : (doneOAuth(), doneDetach(), Promise.resolve());

    await Promise.all([runPool(phase1Tasks, coord.plan.phase1Concurrency), coord.browsersDone, attachOAuthDone]);
    if (deferTrusted) await trustedConnectTask();

    // Phase 2: `grant-cap` overlaps `attachLane` Steps 4–6; `service-agent` waits for Detach (overlaps Step 7 teardown).
    await Promise.all([
      attachLane,
      // Open sign-in is the server's setting: it goes off for a while, after the browsers' sign-ins.
      run.l.mode == "open" &&
        check("reader-recheck", "A reading tab whose person is removed closes at ada's next edits, and never shows one made after", () =>
          checkReaderRecheck({ ...frameDeps, remember: (p) => setPending(run.l.host, p, run.dir) })
        ),
      check("grant-cap", "A grant cannot outlive the server's sign-in length (sign_in_days)", () =>
        checkGrantCap({
          origin: run.origin,
          adaPage,
          isAws: !!run.aws,
          tokens: run.tokens,
          tool: (name, args) => tool(run, adaPage, name, args),
          until,
        })
      ),
      attachDetached.then(() =>
        check(
          "service-agent",
          "Embedded external agent service pane: custom logo/name, SSE streaming, background run survives tab close, past runs and Stop",
          () =>
            checkServiceAgent({
              origin: run.origin,
              context: ada,
              adminPage: adaPage,
              tool: (name, args) => tool(run, adaPage, name, args),
              until,
            })
        )
      ),
    ]);
  } finally {
    // What the run made.
    await runPool(
      run.docs.map((id) => async () => {
        await tool(run, adaPage, "delete_document", { document: id }).catch(() => null);
      }),
      coord.plan.cleanupConcurrency
    );
    await ada.close().catch(() => {});
  }
}

// ------------------------------------------------------------------ the run

/** `bun erga live <host> [--browsers a,b] [--only a,b]`: the checks, one line each. The number of failed checks. */
export async function liveChecks(host: string, o: { browsers: string[]; only: string[] | null }, dir?: string): Promise<number> {
  const no = refusal(host, dir);
  if (no) throw new Error(no);
  const l = loadLive(host, dir);
  if (!l) throw new Error(`${host} has no test sign-in: bun erga live setup ${host}`);
  const bad = o.browsers.filter((b) => !TYPES[b]);
  if (bad.length) throw new Error(`No such browser: ${bad.join(", ")} (${BROWSERS.join(", ")}).`);
  const unknown = (o.only ?? []).filter((c) => !CHECKS.includes(c));
  if (unknown.length) throw new Error(`No such check: ${unknown.join(", ")} (${CHECKS.join(", ")}).`);
  const erga = dir ?? ergaDir(ROOT);
  const liveSlot = await takeSlot({ dir: erga, kind: "live", limit: 3, what: `bun erga live ${host}`, log: console.log });
  let waitedMs = liveSlot.waitedMs;
  let t0 = Date.now();
  let started = new Date(t0).toISOString();
  let load1mStart = Math.round(loadavg()[0] * 100) / 100;
  try {
    waitedMs += await waitUntilClear({ dir: erga, locks: ["tests"], what: `bun erga live ${host}`, log: console.log });
    t0 = Date.now();
    started = new Date(t0).toISOString();
    load1mStart = Math.round(loadavg()[0] * 100) / 100;
    recordLoadSpike(erga, { trigger: `live:start:${host}`, active: machineActive(erga) });
    const cfgEntry = entryOf(readConfig(erga), host);
    const aws = cfgEntry && isAws(cfgEntry) ? cfgEntry : null;
    const run: Run = {
      l,
      dir: erga,
      entry: cfgEntry,
      aws,
      origin: `https://${host}`,
      issuer: l.issuer.url,
      report: new Report(),
      stamp: new Date().toISOString().slice(0, 16),
      docs: [],
      tokens: [],
    };
    const only = (c: string) => !o.only || o.only.includes(c);
    console.log(
      `Live checks of ${host} (${l.mode == "open" ? "anyone may come in; the test issuer beside its own sign-in" : "members only, at the test issuer"}), ${run.stamp}Z`
    );
    const browserPromises: Record<string, Promise<Browser>> = {};
    const launchBrowser = (name: string) =>
      (browserPromises[name] ??= TYPES[name].launch({
        headless: true,
        // Trap: Playwright's Firefox intermittently stalls 11-30+ s against Cloudflare after upgrading via
        // Alt-Svc: h3=":443" (reproduced 3/18 runs with HTTP/3 on vs 0/23 runs with HTTP/3 off on staging-members).
        ...(name == "firefox" ? { firefoxUserPrefs: { "network.http.http3.enable": false } } : {}),
      }));
    const plan = liveConcurrency(!!run.aws);
    const runBrowsers = BROWSER_CHECKS.some(only) ? o.browsers : [];
    const runOnce = !o.only || ONCE_CHECKS.some(only);
    // Start warming up attach-self (local folder + hc Claude Haiku Turn 1) and read-only AWS API/SSM probes at t=0
    // so they overlap completely with browser checks without adding browser load to single-node EC2 celld.
    const attachWarmup = runOnce && only("attach") ? startAttachWarmup() : null;
    const awsGateProbe =
      run.aws && runOnce && only("gate-answers")
        ? runAwsGateProbes(run.origin, run.aws).catch((e) => ({ problems: [short(e)], summary: "AWS probes failed" }))
        : null;
    const awsPrivateProbe = run.aws && runOnce && only("private-agent") ? checkAwsPrivateAgent(run.aws).catch((e) => fail(short(e))) : null;
    let membersEnsured = false;
    try {
      // First: a setting that a round killed early left changed goes back (reader-recheck.ts).
      if (l.pendingRestore) {
        const ctx = await (await launchBrowser("chromium")).newContext({ viewport: { width: 1100, height: 800 } });
        try {
          const page = (await signIn(run, ctx, "ada")).page;
          console.log(
            await restorePending(
              l.pendingRestore,
              (name, args) => tool(run, page, name, args),
              (p) => setPending(host, p, erga)
            )
          );
        } finally {
          await ctx.close();
        }
      }
      // Members only: provision bob and cy before Firefox and WebKit sign in as them in parallel.
      if (run.l.mode == "members" && runBrowsers.some((b) => (BROWSER_PERSON[b] ?? "ada") != "ada")) {
        const b = await launchBrowser("chromium");
        const ctx = await b.newContext({ viewport: { width: 1100, height: 800 } });
        try {
          await ensureMembers(run, (await signIn(run, ctx, "ada")).page);
          membersEnsured = true;
        } finally {
          await ctx.close();
        }
      }
      // Chromium's sign-in logs ada out; once it finishes, once() Phase 1 can run alongside the remaining browser work.
      let resolveAdaReady!: () => void;
      const adaReady = new Promise<void>((r) => {
        resolveAdaReady = r;
      });
      if (!runBrowsers.includes("chromium") || !only("sign-in")) resolveAdaReady();

      // Each browser's own checks, side by side; on Cloudflare overlapped with once(), on AWS followed by once().
      const browsersDone = Promise.all(
        runBrowsers.map(async (name) => {
          try {
            const b = await launchBrowser(name);
            await inBrowser(run, name, b, only, plan.browserParallel, name == "chromium" ? resolveAdaReady : undefined).catch((e) =>
              run.report.add("The browser's checks", name, fail(short(e)))
            );
          } catch (e) {
            run.report.add("The browser's checks", name, fail(short(e)));
          } finally {
            if (name == "chromium") resolveAdaReady();
          }
        })
      ).then(() => undefined);

      const onceDone = runOnce
        ? (async () => {
            const b = await launchBrowser("chromium");
            await once(run, b, only, membersEnsured, { plan, adaReady, browsersDone, attachWarmup, awsGateProbe, awsPrivateProbe });
          })().catch((e) => run.report.add("The checks once, in Chromium", "", fail(short(e))))
        : Promise.resolve();

      await Promise.all([browsersDone, onceDone]);
    } finally {
      await Promise.all([attachWarmup?.cancel().catch(() => {}), awsGateProbe?.catch(() => null), awsPrivateProbe?.catch(() => null)]);
      const launched = await Promise.all(Object.values(browserPromises).map((p) => p.catch(() => null)));
      await Promise.all(launched.map((b) => b?.close().catch(() => {})));
    }
    const failed = run.report.rows.filter((r) => r.ok === false).length;
    const passed = run.report.rows.filter((r) => r.ok).length;
    const skipped = run.report.rows.filter((r) => r.ok == null).length;
    console.log(`${failed ? "FAIL" : "PASS"}  ${passed} passed, ${failed} failed, ${skipped} skipped`);
    if (run.tokens.length)
      console.log(`FAIL  a token the run made was not revoked: ${run.tokens.join(", ")}. Revoke it in Settings, as ada.`);
    recordLoadSpike(erga, { trigger: `live:end:${host}`, active: machineActive(erga) });
    recordTelemetry(erga, {
      id: `live:${host}:${started}`,
      kind: "live",
      ts: started,
      endedAt: new Date().toISOString(),
      durationSec: Math.max(0, Math.round((Date.now() - t0) / 1000)),
      waitedMs,
      host,
      mode: l.mode,
      browsers: o.browsers,
      only: o.only,
      passed,
      failed,
      skipped,
      leakedTokens: run.tokens.length,
      ok: failed + run.tokens.length == 0,
      failedChecks: run.report.rows.filter((r) => r.ok === false).map((r) => `${r.check}${r.browser ? ` (${r.browser})` : ""}`),
      load1m: load1mStart,
      load1mEnd: Math.round(loadavg()[0] * 100) / 100,
    });
    return failed + run.tokens.length;
  } finally {
    liveSlot.free();
  }
}
