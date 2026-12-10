// The live check of a reading tab whose person is removed (deploy/live/checks.ts, "reader-recheck"): a tab that only
// reads never sends, so the room asks the Worker's check of its person before it sends the tab new content
// (document/room/ends.ts, say; worker/objects/room-socket-queue.ts). Dee comes in only while anyone may sign in
// (setup.ts: no access of her own, and she is not listed); she opens a document ada shares with her, ada lets only
// the listed people sign in, and ada edits on: Dee's tab must close within the bound, and never show the edit made
// after it. The room's directory may keep a yes for 10 s, and the check asks at most each 3 s (ROOM_CHECK_MS), so
// ~13 s; the bound has slack for the network. The rule of who can sign in goes back to what it was, whatever happens:
// before the check changes it, it writes what it was to the instance's file (.erga/live/<host>.json, pendingRestore),
// and clears it once it is put back; a round killed in between leaves it there, and the next round's first act puts
// it back (restorePending).

import type { FrameCheckDeps, FrameCheckOk } from "./frames.ts";
import type { Live } from "./setup.ts";

const BOUND_MS = 20_000;
/**
 * How long Dee may still be refused once open sign-in is on: each isolate of the server may remember a setting for
 * 10 s (server/directory/settings.ts, REMEMBER_MS), so a share or a sign-in right after the change can meet the old one.
 */
const SEEN_MS = 15_000;
const fail = (note: string): FrameCheckOk => ({ ok: false, note });
/** `act` again while the server refuses Dee as one who may not come in (yet); any other error is thrown. */
async function whileRefused<T>(c: FrameCheckDeps, refused: RegExp, act: () => Promise<T>): Promise<T> {
  let last: unknown = null;
  const done = await c.until(
    () =>
      act().then(
        (value) => ({ value }),
        (e: unknown) => {
          if (!refused.test(String(e))) return { error: e };
          last = e;
          return null;
        }
      ),
    SEEN_MS
  );
  if (!done) throw last;
  if ("error" in done) throw done.error;
  return done.value;
}

type Pending = Live["pendingRestore"] | null;

/**
 * A round's first act: the setting a killed round left changed goes back (`tool`: ada's, an admin's). The line to
 * print, or null when nothing was pending. A failure leaves it pending, for the next round.
 */
export async function restorePending(
  pending: Pending | undefined,
  tool: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  remember: (p: Pending) => void
): Promise<string | null> {
  if (!pending) return null;
  await tool("set_access", { action: "sign_in", rule: pending.signIn });
  remember(null);
  return `PASS  who can sign in is back (${pending.signIn}), as it was before a round that ended early`;
}

export async function checkReaderRecheck(c: FrameCheckDeps & { remember: (p: Pending) => void }): Promise<FrameCheckOk> {
  const before = await c.tool<{ signIn?: NonNullable<Pending>["signIn"] }>("people", {}).then(
    (r) => r.signIn,
    () => undefined
  );
  if (before != "anyone" && before != "group" && before != "people")
    return fail("people gave no signIn: the check can't put it back, so it changes nothing");
  // (Before anything changes: a round killed from here on puts it back first next time.)
  c.remember({ signIn: before });
  let context: Awaited<ReturnType<typeof c.fresh>> | null = null;
  try {
    const d = await c.newDoc("reader-recheck");
    context = await c.fresh();
    if (before != "anyone") await c.tool("set_access", { action: "sign_in", rule: "anyone" });
    // (Until the server sees that anyone may sign in: the isolate that answers may still remember the old rule.)
    await whileRefused(c, /doesn't have access/, () => c.tool("share_document", { document: d.id, login: "dee", role: "viewer" }));
    const { page } = await whileRefused(c, /sign-in ended at/, () => c.signIn(context!, "dee", "/documents"));
    /** The document's socket of Dee's tab (a viewer's watcher: client/viewer/live.ts), and when it first closed. */
    let closedAt = 0;
    page.on("websocket", (ws) => {
      if (ws.url().includes("/api/room")) ws.on("close", () => (closedAt ||= Date.now()));
    });
    await c.gotoPage(page, `${c.origin}${d.address}`);
    if (!(await c.docFrame(page, d.marker))) return fail(`Dee's tab did not show the document: ${await c.describeFrames(page)}`);
    /** Ada writes the page with `word` in it; Dee's frame has it, as it shows now. */
    const write = (word: string) =>
      c.tool("write", { document: d.id, path: "index.html", content: `<!doctype html><h1>${d.marker}</h1><p id="body">${word}</p>` });
    const sees = async (word: string) => {
      for (const f of page.frames()) if ((await f.innerText("body", { timeout: 1000 }).catch(() => "")).includes(word)) return true;
      return false;
    };
    await write("Seen before");
    if (!(await c.until(async () => (await sees("Seen before")) || null, c.waitMs)))
      return fail(`Dee's tab never showed ada's edit while she may read: ${await c.describeFrames(page)}`);
    if (closedAt) return fail("Dee's room socket closed while she may still read");

    await c.tool("set_access", { action: "sign_in", rule: "people" });
    const removed = Date.now();
    let n = 0;
    while (!closedAt && Date.now() - removed < BOUND_MS + 10_000) {
      await write(`Edit ${++n}`);
      await c.until(() => closedAt || null, 1500);
    }
    if (!closedAt)
      return fail(`Dee's tab stayed open ${Math.round((Date.now() - removed) / 1000)} s after she was removed, through ${n} edits`);
    const took = closedAt - removed;
    if (took > BOUND_MS) return fail(`Dee's tab closed ${Math.round(took / 1000)} s after she was removed: over ${BOUND_MS / 1000} s`);
    await write("Written after");
    if (await c.until(async () => (await sees("Written after")) || null, 5000))
      return fail("Dee's tab showed an edit made after it closed");
    return { ok: true, note: `closed ${(took / 1000).toFixed(1)} s after she was removed, after ${n} edits` };
  } finally {
    const back = await c.tool("set_access", { action: "sign_in", rule: before }).then(
      () => true,
      () => false
    );
    if (back) c.remember(null);
    await context?.close().catch(() => {});
  }
}
