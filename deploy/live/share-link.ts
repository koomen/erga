// The live check of a document's share link (deploy/live/checks.ts, "share-link"): ada gives a document's link the
// viewer's role; Bob, whom the document is not shared with, opens the link in his browser and lands on the document
// at its own address, which opens for him from then on, and is on his list of documents; ada resets the link, and Bob
// is out within the bound, the document is off his list, and the old link's page says it doesn't work. Then ada shares
// it with everyone on the server (where not everyone may sign in: else there is no such share): it is on Bob's list
// once he opens it at its address, and off when the share is taken away. Someone who isn't signed in opens the link too: while the admins let no link
// open with no sign-in, the link's page asks them to sign in, and the document's address shows them nothing; while
// they do, they read the document at its address until the reset. Where that switch is off the check sees the first,
// then turns it on (ada is the admin; `bun erga live` runs on a test instance only) and sees the second, and turns it
// off again at the end, whatever happens. A run that is killed before that leaves it on, and leaves the check's mark:
// a document of ada's at a fixed address (MARK), there from just before the switch goes on until it is off again. The
// next run finds the mark and turns the switch off first. The check changes no other setting: each part runs where the
// server has it (the link's where users may share by link, everyone's where not everyone may sign in), and a server
// with neither skips the check. The link is turned off at the end, and the share with everyone taken away, whatever
// happens.
// Trap: the link is a secret. A line of the report is read by agents, so no note and no error of this check has the
// token: checkShareLink takes it out of each, and maskLiveUrl (helpers.ts) out of what a goto says of its address.

import type { FrameCheckDeps, FrameCheckOk } from "./frames.ts";

/** A holder's kept decision may serve up to 10 s after a reset (the cache of view decisions); the rest is the network's. */
const BOUND_MS = 20_000;
const fail = (note: string): FrameCheckOk => ({ ok: false, note });

/** Signed-out reading, as an admin's Access page switches it: whether the server says it is `on` now. */
const signedOut = (c: FrameCheckDeps, on: boolean) =>
  c.tool<{ signedOutLinks?: boolean }>("set_access", { action: "signed_out", on }).then((r) => r.signedOutLinks === on);

/** The mark that this check turned signed-out reading on: ada's document with this name. */
const MARK = "live-check-turned-signed-out-reading-on";
const STILL_ON = "signed-out reading is still on, which this check turned on: turn it off on the Access page";

/** Signed-out reading off again, and then the mark gone: whether it is off. */
const backOff = async (c: FrameCheckDeps) => {
  if (!(await signedOut(c, false).catch(() => false))) return false;
  await c.tool("delete_document", { document: MARK }).catch(() => {});
  return true;
};

export async function checkShareLink(c: FrameCheckDeps): Promise<FrameCheckOk> {
  const tokens: string[] = [];
  const turned = { on: false };
  let r = await check(c, tokens, turned).catch((e) => fail(e instanceof Error ? e.message.split("\n")[0].slice(0, 300) : String(e)));
  // The server as the check found it; if not, that is the check's answer.
  if (turned.on && !(await backOff(c))) r = fail(STILL_ON);
  return { ...r, note: tokens.reduce((s, t) => s.replaceAll(t, "<token>"), r.note) };
}

/**
 * The check; each link it makes has its token in `tokens`, for the caller to take out of what it says, and `turned`
 * says whether it turned signed-out reading on, for the caller to turn off.
 */
async function check(c: FrameCheckDeps, tokens: string[], turned: { on: boolean }): Promise<FrameCheckOk> {
  // The mark of a run that was killed while the switch was on: off first, so this run finds the server as that one did.
  const marked = await c.tool("ls", { document: MARK }).then(
    () => true,
    () => false
  );
  if (marked && !(await backOff(c))) return fail(STILL_ON);
  const everyone = await c
    .tool<{ publicSharing?: boolean; signedOutLinks?: boolean; organization?: { name: string | null } | null }>("people", {})
    .catch(() => ({}) as never);
  const links = everyone.publicSharing === true;
  if (!links && !everyone.organization)
    return { ok: null, note: "users may not share by link on this server and anyone may sign in, and the check changes no setting" };
  const was = everyone.signedOutLinks === true;
  const d = await c.newDoc("share-link");
  /** Ada's page gives the link the viewer's role (`reset`: a new link in its place): the link, as her Share dialog has it. */
  const share = async (reset: boolean) => {
    const { link = "" } = await c.tool<{ link?: string }>("share_document", {
      document: d.id,
      login: "/s",
      role: "viewer",
      ...(reset ? { reset_link: true } : {}),
    });
    const token = link.startsWith(`${c.origin}/s/#`) ? link.slice(link.indexOf("#") + 1) : "";
    if (token) tokens.push(token);
    return token ? link : null;
  };
  const [context, nobody] = [await c.fresh(), await c.fresh()];
  try {
    const { page } = await c.signIn(context, "bob", "/documents");
    /** Bob's page at the document's own address says it is not shared with him. */
    const refused = async () => {
      await c.gotoPage(page, c.origin + d.address);
      return (await page.innerText("body").catch(() => "")).includes("Not shared with you");
    };
    /** Whether the document has a row on Bob's list (/documents). */
    const listed = async () => {
      await c.gotoPage(page, `${c.origin}/documents`);
      return !!(await page.$(`li[data-live="doc:${d.id}"]`));
    };
    /** The link's part: what it saw, or its failure. */
    const byLink = async (): Promise<FrameCheckOk | string> => {
      const link = await share(false);
      if (!link) return fail("share_document answered ada's page no link");
      await c.gotoPage(page, link);
      if (!(await c.docFrame(page, d.marker))) return fail(`the link did not show Bob the document: ${await c.describeFrames(page)}`);
      const at = new URL(page.url());
      if (at.pathname != d.address || at.hash) return fail(`the link left Bob at ${at.pathname}${at.hash}, not at ${d.address}`);
      await c.gotoPage(page, c.origin + d.address);
      if (!(await c.docFrame(page, d.marker)))
        return fail(`after the link, the document's own address did not open for Bob: ${await c.describeFrames(page)}`);
      if (!(await listed())) return fail("after the link, the document is not on Bob's list of documents");

      // Someone who isn't signed in, with the link.
      const anon = await nobody.newPage();
      const opens = async () => {
        await c.gotoPage(anon, c.origin + d.address);
        return !!(await c.docFrame(anon, d.marker, 3000));
      };
      if (!was) {
        await c.gotoPage(anon, link);
        const asked = await c.until(async () =>
          (await anon.innerText("#open-link").catch(() => "")).includes("Sign in to open") ? true : null
        );
        if (!asked) return fail(`signed out, the link's page did not ask for a sign-in: ${await c.describeFrames(anon)}`);
        if (await opens()) return fail("signed-out reading is off here, and the document opened for someone who is not signed in");
        // (Made from a file, the mark never expires: a blank document that nobody edits goes after a day.)
        await c.tool("create_document", {
          files: { "index.html": "<h1>The share-link live check turned signed-out reading on</h1>" },
          slug: MARK,
        });
        turned.on = true;
        if (!(await signedOut(c, true))) return fail("set_access did not turn signed-out reading on");
      }
      await c.gotoPage(anon, link);
      if (!(await c.docFrame(anon, d.marker)) || new URL(anon.url()).pathname != d.address)
        return fail(`signed out, the link did not show the document at its address: ${await c.describeFrames(anon)}`);
      // While it is a link to edit, the reader's bar offers the sign-in for that.
      await c.tool("share_document", { document: d.id, login: "/s", role: "editor" });
      await c.gotoPage(anon, c.origin + d.address);
      const offer = await c.until(async () => (await (await anon.$(".erga-sign-in-to"))?.textContent()) || null);
      if (offer != "Sign in to edit")
        return fail(
          `signed out, by a link to edit, the bar offered ${offer ? `"${offer}"` : "no sign-in"}: ${await c.describeFrames(anon)}`
        );

      const next = await share(true);
      if (!next || next == link) return fail("reset_link made no new link");
      const reset = Date.now();
      const out = await c.until(async () => (await refused()) || null, BOUND_MS + 10_000);
      const took = Math.round((Date.now() - reset) / 1000);
      if (!out) return fail(`Bob still reads the document ${took} s after its link was reset: ${await c.describeFrames(page)}`);
      if (took * 1000 > BOUND_MS) return fail(`Bob was out ${took} s after the reset: over ${BOUND_MS / 1000} s`);
      if (await listed()) return fail("the document is still on Bob's list of documents after its link was reset");
      await c.gotoPage(page, link);
      const said = await c.until(async () => ((await page.innerText("#open-link").catch(() => "")).includes("doesn't work") ? true : null));
      if (!said) return fail(`the old link's page did not say that it doesn't work: ${await c.describeFrames(page)}`);
      if (await opens()) return fail("someone who is not signed in still reads the document after its link was reset");
      const first = was ? "" : "the link asked for a sign-in; with signed-out reading on for this check, ";
      return `Bob opened it, had it on his list, and was out and off it ${took} s after the reset; signed out, ${first}the link opened it until the reset, and as a link to edit it offered the sign-in to edit`;
    };
    /** Everyone's part: on Bob's list once he opens it at its address, off when the share goes. */
    const byEveryone = async (): Promise<FrameCheckOk | string> => {
      await c.tool("share_document", { document: d.id, login: "*", role: "viewer" });
      if (await listed()) return fail("shared with everyone and not opened by Bob, the document is on his list of documents");
      const opened = await c.until(async () => {
        await c.gotoPage(page, c.origin + d.address);
        return (await c.docFrame(page, d.marker, 3000)) ? true : null;
      }, BOUND_MS + 10_000);
      if (!opened) return fail(`shared with everyone, the document's address did not open for Bob: ${await c.describeFrames(page)}`);
      if (!(await c.until(async () => (await listed()) || null)))
        return fail("Bob opened the document that is shared with everyone, and it is not on his list of documents");
      await c.tool("share_document", { document: d.id, login: "*", role: "none" });
      if (!(await c.until(async () => ((await listed()) ? null : true))))
        return fail("the document is still on Bob's list of documents after the share with everyone was taken away");
      if (!(await c.until(async () => (await refused()) || null, BOUND_MS + 10_000)))
        return fail(`Bob still reads the document after the share with everyone was taken away: ${await c.describeFrames(page)}`);
      return "shared with everyone, it was on his list once he opened it, and off it and out without the share";
    };

    if (!(await refused())) return fail(`before the document is shared, its address did not refuse Bob: ${await c.describeFrames(page)}`);
    const linked = links ? await byLink() : "users may not share by link here, so the document has no link";
    if (typeof linked != "string") return linked;
    const all = everyone.organization ? await byEveryone() : "anyone may sign in here, so no document is shared with everyone";
    return typeof all == "string" ? { ok: true, note: `${linked}; ${all}` } : all;
  } finally {
    if (links) await c.tool("share_document", { document: d.id, login: "/s", role: "none" }).catch(() => {});
    await c.tool("share_document", { document: d.id, login: "*", role: "none" }).catch(() => {});
    await Promise.all([context, nobody].map((x) => x.close().catch(() => {})));
  }
}
