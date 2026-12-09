// The live checks of a test instance (`bun erga live <host>`): what Pete checked by hand after each deploy, done by its
// test people (setup.ts: ada its admin, bob and cy), in real browsers, headless, each person in a new profile.
// Playwright's Chromium, Firefox and WebKit run side by side (at most 4 at once); the checks that change what the
// instance holds (a person removed, a token) run once, in Chromium, after them. Each check prints one line: PASS,
// FAIL (with what it saw) or SKIP (why it can't run here), and the run ends with exit code 1 on a FAIL.
//
// What it makes it deletes at its end: its documents (named "Live check ..."), and the tokens it approved (an app's,
// and the bridge's of attach.ts, the check of a real terminal agent attached to a document's pane). The
// exception to "an agent never makes a token" (AGENTS.md, rule 1): a token for a test person on a test instance,
// made in a headless browser by that person's approval, and revoked in the same run. Never for a real person.
//
// Where anyone may come in (open): the sign-in at the issuer beside the instance's own, sign-out and the issuer's
// account chooser after it, a cold link, two tabs, a removed person losing an open document, Settings (a token's scope
// and revoke), the approval pages' words, the documents' frames (a link's address, that address in a new profile,
// a PDF), and the gate's own answers. Members only: the gate's sign-in and sign-out, a cold link through it, two tabs,
// a cancel at the issuer, a removed member, and the hand-off of a document's frame (verify's journeys say how each
// browser passes it).
//
// Trap: Playwright's WebKit keeps no cookie that a frame on another site sets (deploy/verify/journeys.ts): where the
// documents are on another site, it gets the gate's page for an unsupported browser, and that is its pass; and a
// frame's second request (a link in it) has no pass, where the first one had it in its address.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, type BrowserContext, type BrowserType, chromium, firefox, type Page, webkit } from "playwright-core";
import { type AwsEntry, type Entry, entryOf, ergaDir, isAws, readConfig } from "../cli/config.ts";
import { ROOT } from "../root.ts";
import {
  checkBridgeRevokeFallback,
  checkGrantCap,
  checkRemoveLive,
  checkTrustedSilentConnect,
  type LiveBridgeSocket,
  openBridgeSocket,
} from "./agents.ts";
import { attachSelf } from "./attach.ts";
import { ALB_COOKIE_PREFIX } from "../../gate/alb.ts";
import {
  checkAwsAlbCrossSiteBrowser,
  checkAwsAlbDirectRefusal,
  checkAwsAuditBundle,
  checkAwsEdgeRefusal,
  checkAwsPrivateAgent,
  checkAwsSsmHealth,
  isAlbAwsEntry,
} from "./aws.ts";
import { checkEditComments, checkOffline, type FrameCheckDeps } from "./frames.ts";
import { checkServiceAgent } from "./service-agent.ts";
import { type Live, loadLive, PEOPLE, type Person, refusal } from "./setup.ts";

const TYPES: Record<string, BrowserType> = { chromium, firefox, webkit };
export const BROWSERS = Object.keys(TYPES);
/** Distinct test person per browser so parallel `/auth/logout` (`users.endSessions`) never revokes a sibling browser's session. */
export const BROWSER_PERSON: Record<string, Person> = { chromium: "ada", firefox: "bob", webkit: "cy" };
const BROWSER_CHECKS = ["sign-in", "cold-link", "frames", "two-tabs"] as const;
const ONCE_CHECKS = [
  "edit-comments",
  "offline",
  "removal",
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
const maskUrl = (u: string) => u.replace(/([?&](?:erga-pass|t|code|state)=)[^&#]*/gi, "$1<masked>");

/** Summarises every frame's masked URL, body text, and `#frame` opacity for failure diagnostics. */
async function describeFrames(page: Page): Promise<string> {
  const opacity = await page.evaluate(() => document.getElementById("frame")?.style.opacity ?? null).catch(() => null);
  const parts = await Promise.all(
    page.frames().map(async (f) => {
      const text = (await f.innerText("body").catch(() => "<unreadable>")).replace(/\s+/g, " ").trim().slice(0, 140);
      return `${maskUrl(f.url())} [${JSON.stringify(text)}]`;
    })
  );
  return `${parts.join(" | ")}${opacity != null && opacity != "" ? ` (frame opacity=${opacity})` : ""}`;
}

/** `page.goto` that appends what the page and its frames showed if navigation times out or fails. */
async function gotoPage(page: Page, url: string): Promise<void> {
  try {
    await page.goto(url);
  } catch (e) {
    throw new Error(`${short(e)} — frames: ${await describeFrames(page)}`);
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

/** The issuer's form, as a person fills it: their name, the password. Null: no form showed. */
async function atIssuer(run: Run, page: Page, who: Person | "cancel"): Promise<boolean> {
  const shown = await until(() => new URL(page.url()).origin == run.issuer && page.locator("input[name=who]").isVisible());
  if (!shown) return false;
  await page.fill("input[name=who]", who);
  await page.fill("input[name=pass]", run.l.password);
  await page.click("#go");
  return true;
}

/** Back on the instance, at `path` (a prefix of the path): or null. */
const backAt = (run: Run, page: Page, path: string) =>
  until(() => {
    const u = new URL(page.url());
    return u.origin == run.origin && u.pathname.startsWith(path) ? u.pathname : null;
  });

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

/** Completes the first-sign-in username step when `usernames` is `choose`, or waits until landing at `next`. */
async function finishUsername(run: Run, page: Page, who: Person, next: string): Promise<void> {
  const at = await until(() => {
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
  let callbackAnswer: { status: number; body: string } | null = null;
  page.on("response", (res) => {
    try {
      const u = new URL(res.url());
      if (u.origin == run.origin && (u.pathname == "/_edge/callback" || u.pathname == "/oauth2/idpresponse")) {
        const status = res.status();
        callbackAnswer = { status, body: "" };
        void res
          .text()
          .then((t) => {
            callbackAnswer = { status, body: t.replace(/\s+/g, " ").trim().slice(0, 200) };
          })
          .catch(() => {});
      }
    } catch {
      /* ignore non-URL responses */
    }
  });
  const start = run.l.mode == "open" ? `/auth/oidc?next=${encodeURIComponent(next)}` : next;
  await page.goto(run.origin + start);
  const form = await atIssuer(run, page, who);
  // A new member's first sign-in, where the setting usernames is choose: they choose their name, as a person does.
  await finishUsername(run, page, who, next);
  if (!(await backAt(run, page, next))) {
    const body = (await page.innerText("body").catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
    const cb = callbackAnswer as { status: number; body: string } | null;
    const text = cb?.body || body;
    const detail = cb ? ` (callback ${cb.status}${text ? `: ${text}` : ""})` : text ? ` (${text})` : "";
    throw new Error(`${who}'s sign-in ended at ${maskCallbackUrl(page.url())}${detail}`);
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

/** Pure decision for the frame stylesheet check: every browser must load style.css with parent-fetch. */
export function frameCssResult(o: { h1Color: string }): { ok: true; note: string } | { ok: false; error: string } {
  if (o.h1Color != "rgb(0, 128, 128)")
    return { ok: false, error: `style.css did not apply in frame (h1 color: ${o.h1Color || "missing"})` };
  return { ok: true, note: "CSS ok" };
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

/**
 * Loads `page` at `address` again and again, until `done` says so: the seconds that took, or null after `ms`.
 * (A change of who may come in reaches each of the server's isolates within 10 s: server/directory/users.ts,
 * REMEMBER_MS. So the first load after it may still see the person as before.)
 */
async function loadsUntil(page: Page, address: string, done: () => Promise<boolean>, ms = 20_000): Promise<number | null> {
  const t0 = Date.now();
  const ok = await until(async () => {
    await page.goto(address).catch(() => null);
    return (await done()) || null;
  }, ms);
  return ok ? Math.round((Date.now() - t0) / 100) / 10 : null;
}

/** Whether `page` shows a way to sign in (the instance's page, or the issuer's form). */
const asksSignIn = async (run: Run, page: Page) =>
  new URL(page.url()).origin == run.issuer ||
  new URL(page.url()).pathname.startsWith("/auth/") ||
  /Sign in to open this document|Continue with /.test(await page.innerText("body").catch(() => ""));

// ------------------------------------------------------------------ in each browser

/** The checks that each browser runs, each browser using its own test person so parallel sign-outs never collide. */
async function inBrowser(run: Run, name: string, browser: Browser, only: (c: string) => boolean): Promise<void> {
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
  const ownerDoc = async () => {
    if (!owned) {
      const page = (await signIn(run, ownerCtx, person)).page;
      owned = { page, doc: await newDoc(run, page, name, true) };
    }
    return owned.doc;
  };

  try {
    await check("sign-in", "Sign-in at the test issuer, sign-out, and the issuer's account chooser after it", async () => {
      const context = await fresh();
      try {
        const page = await context.newPage();
        if (run.l.mode == "open") {
          await page.goto(`${run.origin}/auth/sign-in?next=/documents`);
          const text = await page.innerText("body");
          if (!text.includes("Continue with Test issuer") || !text.includes("Continue with GitHub"))
            return fail(`the sign-in page offers: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
          await page.click("a.provider.oidc");
        } else await page.goto(`${run.origin}/documents`);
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

    await check("cold-link", "A cold link: a document's address in a new profile signs in, and ends at the document", async () => {
      const d = await ownerDoc();
      const context = await fresh();
      try {
        const page = await context.newPage();
        await gotoPage(page, run.origin + d.address);
        if (run.l.mode == "open") {
          const said = await page.innerText("body");
          if (!/Sign in to open this document/.test(said)) return fail(`the page says: ${said.replace(/\s+/g, " ").slice(0, 160)}`);
          await page.click("a.provider.oidc");
        }
        if (!(await atIssuer(run, page, person))) return fail(`no issuer's form at ${page.url()}`);
        await finishUsername(run, page, person, d.address);
        if (!(await backAt(run, page, d.address))) return fail(`the sign-in ended at ${page.url()}`);
        return await frameOpens(page, d.marker);
      } finally {
        await context.close();
      }
    });

    await check("frames", "A document's frame: a link's address, that address in a new profile, images, and a PDF", async () => {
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
      if (/erga-pass/.test(frameSrc)) return fail(`#frame src carries a pass: ${maskUrl(frameSrc)}`);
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
    });

    if (only("two-tabs") && name == "chromium")
      await check("two-tabs", "Two tabs at /documents, signed out: each finishes the issuer's page, and both end signed in", async () => {
        const context = await fresh();
        try {
          const [a, b] = [await context.newPage(), await context.newPage()];
          for (const p of [a, b]) {
            await p.goto(`${run.origin}/documents`);
            if (run.l.mode == "open" && (await p.locator("a.provider.oidc").count())) await p.click("a.provider.oidc");
          }
          for (const p of [a, b]) {
            if (new URL(p.url()).origin == run.issuer) await atIssuer(run, p, person);
          }
          const ended = await Promise.all([a, b].map((p) => backAt(run, p, "/documents")));
          if (isAlbAwsEntry(run.aws)) {
            // AWS ALB overwrites its single AWSALBAuthNonce cookie when a second tab starts sign-in: the newer tab
            // completes at /documents and sets AWSELBAuthSessionCookie-*, while the superseded tab's /oauth2/idpresponse
            // is refused cleanly by ALB (401) and opens /documents immediately on navigation.
            if (!ended[1]) return fail(`newer tab ended at ${maskCallbackUrl(b.url())}`);
            if (!ended[0]) {
              const u = new URL(a.url());
              if (u.origin != run.origin || u.pathname != "/oauth2/idpresponse")
                return fail(`superseded tab ended at ${maskCallbackUrl(a.url())}`);
              await a.goto(`${run.origin}/documents`);
              if (!(await backAt(run, a, "/documents"))) return fail(`superseded tab reload ended at ${maskCallbackUrl(a.url())}`);
              return pass("newer tab signed in; superseded ALB nonce callback refused cleanly and /documents opened with session cookie");
            }
          }
          return ended.every(Boolean) ? pass() : fail(`the tabs ended at ${maskCallbackUrl(a.url())} and ${maskCallbackUrl(b.url())}`);
        } finally {
          await context.close();
        }
      });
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

/** Members only: ensures Anyone is none and bob/cy exist as write members before browsers sign them in. */
async function ensureMembers(run: Run, adaPage: Page): Promise<void> {
  if (run.l.mode != "members") return;
  await tool(run, adaPage, "set_access", { action: "anyone", level: "none", proceed: true });
  for (const p of ["bob", "cy"] as const)
    await tool(run, adaPage, "set_user", { action: "add", provider: "sso", handle: PEOPLE[p].email, role: "write" }).catch(() => null);
}

/** The checks that change what the instance holds: once, in Chromium. */
async function once(run: Run, browser: Browser, only: (c: string) => boolean, membersEnsured: boolean): Promise<void> {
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
  // Members only: only the people an admin added come in (Anyone: none; setup's own level lets the whole organization
  // in, and then a removed person comes back as anyone). Then the people's rows, by their addresses at the issuer.
  if (!membersEnsured) await ensureMembers(run, adaPage);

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

  await check(
    "edit-comments",
    "Editing and comments: real typing saves across reload, a comment adds and resolves, with no edit key under parent-fetch",
    () => checkEditComments(frameDeps)
  );

  await check("offline", "Offline reload: a document's frame shows its last copy with no network", () => checkOffline(frameDeps));

  await check(
    "removal",
    "Removing a person ends their session, open document, agent grant, refresh token and live bridge socket; added back, it opens again",
    async () => {
      const d = await newDoc(run, adaPage, "removal");
      const bob = await fresh();
      try {
        // bob signs in first: a new member has an account (a login to share with) from their first sign-in.
        const page = (await signIn(run, bob, "bob")).page;
        await tool(run, adaPage, "share_document", { document: d.id, login: "bob", role: "editor" });
        const at = run.origin + d.address;
        const opens = async () => !!(await docFrame(page, d.marker, 5000));
        if ((await loadsUntil(page, at, opens)) == null) return fail("bob's document did not open before the removal");
        const removed = await checkRemoveLive({
          origin: run.origin,
          stamp: run.stamp,
          adaPage,
          bobContext: bob,
          bobDocPage: page,
          docUrl: at,
          docMarker: d.marker,
          bobEmail: PEOPLE.bob.email,
          tokens: run.tokens,
          tool: (name, args) => tool(run, adaPage, name, args ?? {}),
          until,
          loadsUntil,
          docFrame,
          asksSignIn: (p) => asksSignIn(run, p),
        });
        if (!removed.ok) return fail(removed.note);
        // checkRemoveLive restored bob's write role in finally; verify fresh sign-in opens the document again at once.
        const back = await fresh();
        try {
          const again = (await signIn(run, back, "bob", d.address)).page;
          const reopened = await loadsUntil(again, at, async () => !!(await docFrame(again, d.marker, 5000)));
          if (reopened == null) return fail("added back, the document did not open");
          return pass(`${removed.note}; added back, it opens`);
        } finally {
          await back.close();
        }
      } finally {
        await bob.close();
      }
    }
  );

  await check(
    "settings",
    "Settings: an approved app's token gets admin power and loses it, then Revoke stops it and closes a live bridge socket at once",
    () => settings(run, adaPage)
  );

  await check("grant-cap", "A grant cannot outlive the server's sign-in length (sign_in_days)", () =>
    checkGrantCap({
      origin: run.origin,
      adaPage,
      isAws: !!run.aws,
      tokens: run.tokens,
      tool: (name, args) => tool(run, adaPage, name, args),
      until,
    })
  );

  await check(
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

  await check("approval-words", 'The approval pages say "An app that calls itself <name> wants to act for you"', async () => {
    const r = await fetch(`${run.origin}/oauth/device_authorization`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "Erga live check", code_challenge: "x".repeat(43), code_challenge_method: "S256" }),
    });
    if (r.status == 401 || r.status == 404) return { ok: null, note: `public device OAuth is off (${r.status})` };
    const body = (await r.json().catch(() => ({}))) as { user_code?: string; verification_uri_complete?: string };
    if (!body.verification_uri_complete) return fail(`the device sign-in did not start: ${r.status}`);
    await adaPage.goto(body.verification_uri_complete);
    const card = await adaPage.innerText(".approve").catch(() => "");
    const want = "An app that calls itself Erga live check wants to act for you: reading and editing your documents.";
    return card.includes(want) ? pass("device page (not approved)") : fail(`the device page says: ${card.slice(0, 200)}`);
  });

  await check(
    "gate-answers",
    run.aws
      ? "AWS edge refusal of unauthenticated requests, /api/health refused outside and healthy via SSM, frame elsewhere empty"
      : "The gate's answers: HEAD as GET, a method it takes not, the app's other address, a frame on another site",
    async () => {
      const problems: string[] = [];
      let detail = "";
      if (run.aws) {
        const alb = isAlbAwsEntry(run.aws);
        const edge = await checkAwsEdgeRefusal(run.origin, fetch, { alb });
        const ssm = await checkAwsSsmHealth(run.aws);
        const direct = alb ? await checkAwsAlbDirectRefusal(run.aws) : null;
        const audit = await checkAwsAuditBundle(run.aws);
        problems.push(...edge.problems, ...ssm.problems, ...(direct?.problems ?? []), ...audit.problems);
        detail = `${edge.summary}; ${ssm.summary}${direct ? `; ${direct.summary}` : ""}; ${audit.summary}`;
      } else {
        const head = await fetch(`${run.origin}/api/health`, { method: "HEAD" });
        const get = await fetch(`${run.origin}/api/health`);
        const del = await fetch(`${run.origin}/.well-known/oauth-authorization-server`, { method: "DELETE" });
        if (head.status != get.status) problems.push(`HEAD /api/health ${head.status}, GET ${get.status}`);
        if (del.status != 405) problems.push(`DELETE of the metadata: ${del.status}`);
        // The app's workers.dev address, where it has a domain: the gate's 404, or none at all (workers.dev off).
        const sub = new URL(run.l.issuer.url).host.split(".").slice(-3, -2)[0];
        const other = await fetch(`https://${workerName(run)}.${sub}.workers.dev/`).catch(() => null);
        const otherText = other ? await other.text() : "";
        const otherSaid = !other
          ? "no answer"
          : otherText.startsWith("<!DOCTYPE")
            ? `${other.status} (Cloudflare's own page: the address is off)`
            : `${other.status} ${otherText.slice(0, 40).trim()}`;
        if (other && other.status != 404) problems.push(`the app's workers.dev address answers ${otherSaid}`);
        detail = `HEAD ${head.status} as GET, DELETE 405, the workers.dev address ${otherSaid}`;
      }
      // A document's address in a frame on another site stays empty.
      const d = await newDoc(run, adaPage, "framed");
      const page = await ada.newPage();
      await page.route("https://elsewhere.example/", (r) =>
        r.fulfill({ contentType: "text/html", body: `<iframe id="f" src="${run.origin}${d.address}" width="600" height="400"></iframe>` })
      );
      await page.goto("https://elsewhere.example/");
      await page.waitForTimeout(3000);
      const seen = await Promise.all(page.frames().map((f) => f.innerText("body").catch(() => "")));
      if (seen.some((s) => s.includes(d.marker))) problems.push("a frame on another site shows the document");
      await page.close();
      return problems.length ? fail(problems.join("; ")) : pass(`${detail}, the frame elsewhere empty`);
    }
  );

  if (isAlbAwsEntry(run.aws))
    await check(
      "cross-site",
      "ALB SameSite=None cross-site browser refusal: WebSockets on every socket route and no-cors fetch refused 403 from another origin",
      async () => {
        const d = await newDoc(run, adaPage, "cross-site");
        return checkAwsAlbCrossSiteBrowser(ada, run.origin, d.id);
      }
    );

  if (run.aws)
    await check(
      "private-agent",
      "AWS private agent listener: unreachable outside, non-agent paths 404, agent paths over private listener only",
      () => checkAwsPrivateAgent(run.aws!)
    );

  await check(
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
  );

  if (only("attach"))
    await attachSelf({
      origin: run.origin,
      page: adaPage,
      newDoc: async () => {
        const d = await newDoc(run, adaPage, "attach");
        run.docs.splice(run.docs.indexOf(d.id), 1);
        return d;
      },
      tool: (name, args) => tool(run, adaPage, name, args),
      until,
      line: (step, r) => run.report.add(step, "", r),
      tokens: run.tokens,
    });

  await check(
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
        await page.goto(run.l.mode == "open" ? `${run.origin}/auth/oidc?next=/documents` : `${run.origin}/documents`);
        if (!(await atIssuer(run, page, "cancel"))) return fail(`no issuer's form at ${page.url()}`);
        const alb = isAlbAwsEntry(run.aws);
        const want =
          run.l.mode == "open" ? /You canceled the sign-in attempt/ : alb ? /refused|unauthorized|authorization required|401/i : /refused/i;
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
  );

  if (run.l.mode == "open")
    await check("admin-auth", "The admins' Sign-in page shows the test issuer, read only, beside GitHub", async () => {
      await adaPage.goto(`${run.origin}/admin/auth`);
      const section = await adaPage.innerText(`section[data-provider="oidc"]`).catch(() => "");
      return /Test issuer/.test(section) &&
        /The deploy sets it/.test(section) &&
        (await adaPage.locator(`section[data-provider="oidc"] input`).count()) == 0
        ? pass(section.replace(/\s+/g, " ").slice(0, 120))
        : fail(`its section: "${section.slice(0, 160)}"`);
    });

  // What the run made.
  for (const id of run.docs) await tool(run, adaPage, "delete_document", { document: id }).catch(() => null);
  await ada.close();
}

/** An app approved by ada, its token's scope changed in Settings and revoked there. */
async function settings(run: Run, page: Page): Promise<Ok> {
  const metaRes = await fetch(`${run.origin}/.well-known/oauth-authorization-server`, { redirect: "manual" });
  if (!metaRes.ok)
    return checkBridgeRevokeFallback({
      origin: run.origin,
      page,
      stamp: run.stamp,
      tokens: run.tokens,
      tool: (name, args) => tool(run, page, name, args),
      until,
    });
  const meta = (await metaRes.json()) as Record<string, string>;
  const heard: URLSearchParams[] = [];
  const app = createServer((req, res) => {
    if (req.url!.startsWith("/callback")) heard.push(new URL(req.url!, "http://127.0.0.1").searchParams);
    res.writeHead(200, { "Content-Type": "text/html" }).end("<h1>Signed in</h1>");
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  let bridgeSock: LiveBridgeSocket | null = null;
  try {
    const redirect = `http://127.0.0.1:${(app.address() as AddressInfo).port}/callback`;
    const registered = await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Erga live check", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
    });
    const client = ((await registered.json()) as { client_id: string }).client_id;
    const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
    const q = {
      response_type: "code",
      client_id: client,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "live",
      resource: `${run.origin}/mcp`,
    };
    await page.goto(`${meta.authorization_endpoint}?${new URLSearchParams(q)}`);
    const card = await page.innerText(".approve");
    const want = "An app that calls itself Erga live check wants to act for you: reading and editing your documents.";
    if (!card.includes(want)) return fail(`the approval page says: ${card.slice(0, 200)}`);
    await page.click("button[value=approve]");
    const back = await until(() => heard[0]);
    if (!back?.get("code")) return fail("the app got no code");
    const got = (await (
      await fetch(meta.token_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: back.get("code")!,
          client_id: client,
          redirect_uri: redirect,
          code_verifier: verifier,
        }),
      })
    ).json()) as { access_token?: string };
    const token = got.access_token;
    if (!token) return fail("the app got no token");
    const whoami = async () => {
      const r = await fetch(`${run.origin}/api/tools/whoami`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "{}",
      });
      return {
        status: r.status,
        body: (await r.json().catch(() => ({}))) as { result?: { adminPower?: boolean; token?: { id: string } } },
      };
    };
    const first = await whoami();
    const id = first.body.result?.token?.id;
    if (!id) return fail(`whoami with the token: ${first.status}`);
    run.tokens.push(id);
    page.on("dialog", (d) => void d.accept());
    await page.goto(`${run.origin}/documents#settings`);
    const row = page.locator(`#erga-settings li[data-id="${id}"]`);
    await row.waitFor({ timeout: WAIT });
    const steps: string[] = [`approved: admin ${first.body.result?.adminPower}`];
    await row.locator(".scope-btn").click();
    const up = await until(async () => ((await whoami()).body.result?.adminPower === true ? true : null), 10_000);
    steps.push(`Give admin: ${!!up}`);
    await row.locator(".scope-btn").click();
    const down = await until(async () => ((await whoami()).body.result?.adminPower === false ? true : null), 10_000);
    steps.push(`Documents only: ${!!down}`);
    bridgeSock = await openBridgeSocket(run.origin, token, `live-revoke-${run.stamp}`);
    await row.locator(".revoke").click();
    const [stopped, sockClosed] = await Promise.all([
      until(async () => ((await whoami()).status == 401 ? true : null), 10_000),
      bridgeSock.waitClosed(10_000),
    ]);
    steps.push(`Revoke: ${stopped ? "401" : (await whoami()).status}`);
    steps.push(`Bridge socket: ${sockClosed.closed ? `closed (${sockClosed.code})` : "still open"}`);
    if (stopped) run.tokens.pop();
    return up && down && stopped && sockClosed.closed && first.body.result?.adminPower === false
      ? pass(steps.join("; "))
      : fail(steps.join("; "));
  } finally {
    bridgeSock?.close();
    app.close();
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
  const cfgEntry = entryOf(readConfig(dir ?? ergaDir(ROOT)), host);
  const aws = cfgEntry && isAws(cfgEntry) ? cfgEntry : null;
  const run: Run = {
    l,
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
  const browsers: Record<string, Browser> = {};
  const runBrowsers = BROWSER_CHECKS.some(only) ? o.browsers : [];
  const runOnce = !o.only || ONCE_CHECKS.some(only);
  let membersEnsured = false;
  try {
    // Members only: provision bob and cy before Firefox and WebKit sign in as them in parallel.
    if (run.l.mode == "members" && runBrowsers.some((b) => (BROWSER_PERSON[b] ?? "ada") != "ada")) {
      const b = (browsers.chromium ??= await chromium.launch({ headless: true }));
      const ctx = await b.newContext({ viewport: { width: 1100, height: 800 } });
      try {
        await ensureMembers(run, (await signIn(run, ctx, "ada")).page);
        membersEnsured = true;
      } finally {
        await ctx.close();
      }
    }
    // Each browser's own checks, side by side (at most 3 browsers: within the run's 4 workers).
    await Promise.all(
      runBrowsers.map(async (name) => {
        // Trap: Playwright's Firefox intermittently stalls 11-30+ s against Cloudflare after upgrading via
        // Alt-Svc: h3=":443" (reproduced 3/18 runs with HTTP/3 on vs 0/23 runs with HTTP/3 off on staging-members).
        const b = (browsers[name] ??= await TYPES[name].launch({
          headless: true,
          ...(name == "firefox" ? { firefoxUserPrefs: { "network.http.http3.enable": false } } : {}),
        }));
        await inBrowser(run, name, b, only).catch((e) => run.report.add("The browser's checks", name, fail(short(e))));
      })
    );
    if (runOnce || run.docs.length) {
      const b = (browsers.chromium ??= await chromium.launch({ headless: true }));
      await once(run, b, only, membersEnsured).catch((e) => run.report.add("The checks once, in Chromium", "", fail(short(e))));
    }
  } finally {
    await Promise.all(Object.values(browsers).map((b) => b.close().catch(() => {})));
  }
  const failed = run.report.rows.filter((r) => r.ok === false).length;
  const passed = run.report.rows.filter((r) => r.ok).length;
  console.log(
    `${failed ? "FAIL" : "PASS"}  ${passed} passed, ${failed} failed, ${run.report.rows.filter((r) => r.ok == null).length} skipped`
  );
  if (run.tokens.length)
    console.log(`FAIL  a token the run made was not revoked: ${run.tokens.join(", ")}. Revoke it in Settings, as ada.`);
  return failed + run.tokens.length;
}
