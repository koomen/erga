// The live check of an agent's writes beside a person's typing (deploy/live/checks.ts, "agent-writes"): an agent that
// writes a whole file from what it remembers must not take out what a person typed since, and a line that it writes
// as a search showed it must not get the person's words two times (document/room/workspace.ts: what the agent has
// seen is the base of its write). The same holds for the agent's write of many files (document/api/uploads.ts), and
// a page's new title at once after her typing has her word one time. A version that the agent restores takes the text's
// place: the page is that version, also when the agent has read the page and ada typed since. And the agent's word for a
// word that ada took out, with its space, does not stand against the word before it. The person is ada, with real keys in the document's page; the agent is an app that
// ada approves, with its token (revoked at the check's end: checks.ts says why a test person's token is allowed).

import { approveLoopbackOAuth } from "./agents.ts";
import type { FrameCheckDeps, FrameCheckOk } from "./frames.ts";
import { removeToken } from "./helpers.ts";

const fail = (note: string): FrameCheckOk => ({ ok: false, note });
const times = (text: string, word: string) => text.split(word).length - 1;

export async function checkAgentWrites(c: FrameCheckDeps & { tokens: string[] }): Promise<FrameCheckOk> {
  const d = await c.newDoc("agent-writes");
  const page = await c.ada.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  let token: string | null = null;
  try {
    const app = await approveLoopbackOAuth({ origin: c.origin, page, clientName: "Erga live check", until: c.until });
    if (!app) return { ok: null, note: "public OAuth is off here: there is no app's token to be the agent" };
    c.tokens.push((token = app.tokenId));
    /** A tool call of the agent's, in the document: its answer. */
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
      const r = await fetch(`${c.origin}/api/tools/${name}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${app.accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ document: d.id, ...args }),
      });
      // (A body of JSON null too: a Worker's 500 had one, 2026-12-15.)
      const body = ((await r.json().catch(() => null)) ?? {}) as { ok?: boolean; result?: unknown; error?: string };
      if (!r.ok || body.ok === false) throw new Error(`the agent's ${name}: ${r.status} ${body.error ?? ""}`);
      return body.result;
    };
    /** The same, the answer's text. */
    const agent = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const r = await call(name, args);
      return Array.isArray(r) ? r.map((p: { text?: string }) => p.text ?? "").join("") : String(r ?? "");
    };
    /** The file as the document has it. */
    const stored = async () => {
      const r = await c.adaPage.request.get(`${c.origin}/d/${d.id}/doc/index.html`).catch(() => null);
      return r?.ok() ? await r.text() : "";
    };

    // The file in lines (a search answers whole lines), written and read by the agent: what it remembers.
    const line = (body: string) => `<p id="body">${body}</p>`;
    const file = (body: string, last: string) => `<!doctype html>\n<h1>${d.marker}</h1>\n${line(body)}\n<p>${last}</p>\n`;
    await agent("write", { path: "index.html", content: file("Ready to edit.", "Last line.") });
    const read = await agent("read", { path: "index.html" });
    if (read != file("Ready to edit.", "Last line.")) return fail(`the agent read another file than it wrote: ${read.slice(0, 200)}`);

    await c.gotoPage(page, `${c.origin}${d.address}?edit`);
    /** The page's frame with its editor up. The page loads again for a change that it can't show in place (a new title). */
    const editor = () =>
      c.until(async () => {
        const f = await c.docFrame(page, d.marker, 2000);
        const booted =
          f && (await f.evaluate(() => !!(window as unknown as { ergaFrame?: { page?: unknown } }).ergaFrame?.page).catch(() => false));
        return booted ? f : null;
      }, c.waitMs);
    if (!(await editor())) return fail(`editor did not boot: ${await c.describeFrames(page)}`);
    /** Ada's caret at the end of the paragraph. (A frame that goes at her click is the page loading again: she clicks in the page that comes.) */
    const atEnd = async () => {
      const clicked = await c.until(async () => {
        const f = await editor();
        return (
          f &&
          (await f.click("#body", { timeout: 5000 }).then(
            () => true,
            () => null
          ))
        );
      }, c.waitMs);
      if (clicked) await page.keyboard.press("End");
      return !!clicked;
    };
    /** Ada types a word at the end of the paragraph; true once the document has it. */
    const types = async (word: string) => {
      if (!(await atEnd())) return ((missed = "her click in the paragraph did not land"), false);
      await page.keyboard.type(` ${word}`);
      if (await c.until(async () => ((await stored()).includes(word) ? true : null), c.waitMs)) return true;
      missed = await where(word);
      return false;
    };
    /** Why the last word that ada typed is not in the stored file. */
    let missed = "";
    /** Where ada's word is: in the page's text, its editor, the room (as the agent reads it); and the frames. */
    const where = async (word: string) => {
      const f = await c.docFrame(page, d.marker, 2000).catch(() => null);
      const seen = await f
        ?.evaluate((w) => {
          type P = { state: { doc: { toString(): string } }; stale: boolean; upToDate: boolean; readOnly: boolean };
          const p = (window as unknown as { ergaFrame?: { page?: P } }).ergaFrame?.page;
          return JSON.stringify({
            text: document.body.innerText.includes(w),
            editor: p ? p.state.doc.toString().includes(w) : "no editor",
            stale: p?.stale,
            upToDate: p?.upToDate,
            readOnly: p?.readOnly,
            focus: `${document.hasFocus()} ${document.activeElement?.tagName}`,
            peers: document.querySelector("erga-peers")?.textContent ?? "",
          });
        }, word)
        .catch((e: Error) => e.message);
      const room = await agent("read", { path: "index.html" }).then(
        (t) => t.includes(word),
        (e: Error) => e.message
      );
      return `the page: ${seen ?? "no frame"}; the room has it: ${room}; ${await c.describeFrames(page)}`;
    };
    const uniq = Date.now().toString(36);
    const [one, two] = [`one-${uniq}`, `two-${uniq}`];

    // 1. Ada types; the agent writes the file two times from what it remembers, with no read between.
    if (!(await types(one))) return fail(`ada's first word did not reach the document: ${missed}`);
    await agent("write", { path: "index.html", content: file("Ready to edit.", "Last line, A.") });
    await agent("write", { path: "index.html", content: file("Ready to edit.", "Last line, A, B.") });
    let now = await stored();
    if (times(now, one) != 1 || !now.includes("Last line, A, B."))
      return fail(`after the agent's two writes from memory, ada's word is there ${times(now, one)} time(s): ${now.slice(0, 300)}`);

    // 2. Ada types again; the agent searches for her word, and writes the line as the search showed it.
    if (!(await types(two))) return fail(`ada's second word did not reach the document: ${missed}`);
    const shown = /:\d+:(<p id="body">.*)$/m.exec(await agent("grep", { pattern: two, literal: true }))?.[1];
    if (!shown?.includes(one) || !shown.includes(two)) return fail(`the agent's search did not show ada's line: ${shown?.slice(0, 200)}`);
    const body = shown.replace(/^<p id="body">|<\/p>$/g, "");
    await agent("write", { path: "index.html", content: file(body, "Last line, A, B, C.") });
    now = await stored();
    if (times(now, one) != 1 || times(now, two) != 1 || !now.includes("Last line, A, B, C."))
      return fail(
        `after a write of the line as seen, ada's words are there ${times(now, one)} and ${times(now, two)} time(s): ${now.slice(0, 300)}`
      );

    // 3. The agent has seen the line: it takes ada's first word out, and her second stays, one time.
    await agent("write", { path: "index.html", content: file(body.replace(` ${one}`, ""), "Last line, A, B, C.") });
    now = await stored();
    if (times(now, one) != 0 || times(now, two) != 1)
      return fail(
        `after the agent took ada's first word out of the line it saw, her words are there ${times(now, one)} and ${times(now, two)} time(s): ${now.slice(0, 300)}`
      );

    // 4. Ada types, and at once (storage has not her word yet: document/room/room.ts, push) the page gets a title: the
    // server makes the file from the room's text, with her word, and the word must be there one time.
    const [three, four] = [`three-${uniq}`, `four-${uniq}`];
    if (!(await types(three))) return fail(`ada's third word did not reach the document: ${missed}`);
    await agent("set_head", { title: `Title ${uniq}` });
    now = await stored();
    if (times(now, three) != 1 || !now.includes(`<title>Title ${uniq}</title>`))
      return fail(`after a new title at once after ada's typing, her word is there ${times(now, three)} time(s): ${now.slice(0, 400)}`);

    // 5. The agent reads the file, ada types, and the agent writes files (the many-files form) from what it read: her
    // word, which the agent has not seen, stays. She types in a page that waits for the end of the agent's work to
    // load again with its new <head>: her word goes where her caret is (before, as many characters before it as the
    // head is long: page-runtime/room/mirror.ts, plan).
    const whole = await agent("read", { path: "index.html" });
    if (!(await types(four))) return fail(`ada's fourth word did not reach the document: ${missed}`);
    now = await stored();
    if (!now.includes(`${three} ${four}</p>`))
      return fail(`ada's word, typed in the page after its new title, is not at the end of her paragraph: ${now.slice(0, 400)}`);
    await agent("write", { files: { "index.html": whole.replace("Last line, A, B, C.", "Last line, A, B, C, D.") } });
    now = await stored();
    if (times(now, four) != 1 || times(now, three) != 1 || !now.includes("Last line, A, B, C, D."))
      return fail(
        `after a write of files from what the agent read before ada typed, her words are there ${times(now, three)} and ${times(now, four)} time(s): ${now.slice(0, 400)}`
      );

    // 6. The agent reads the page, ada types, and the agent restores an earlier version: the page is that version (a
    // restore takes the text's place: it is no change of what the agent has read, and her new word goes with the rest).
    const five = `five-${uniq}`;
    const { versions } = (await call("versions", { limit: 50 })) as { versions: { id: string }[] };
    let old: { id: string; text: string } | null = null;
    for (const v of versions) {
      const text = await agent("read", { path: "index.html", version: v.id }).catch(() => "");
      if (text && text != now && !text.includes(four)) old = { id: v.id, text };
      if (old) break;
    }
    if (!old) return fail(`none of the document's ${versions.length} versions has an earlier text of the page to restore`);
    await agent("read", { path: "index.html" });
    if (!(await types(five))) return fail(`ada's fifth word did not reach the document: ${missed}`);
    await call("restore_version", { version: old.id });
    now = await stored();
    if (now != old.text)
      return fail(
        `after the agent restored ${old.id}, the page is not that version (ada's last word is there ${times(now, five)} time(s)): ${now.slice(0, 400)}`
      );

    // 7. The agent reads the page, ada takes the last word of her paragraph out with the space before it, and the
    // agent writes files with another word for that word: the two words that are left stay two words (before:
    // "Alpha betadelta"; document/model/merge.ts, apart).
    const para = (words: string) => line(`Alpha ${words}`);
    const here = await agent("read", { path: "index.html" });
    await agent("write", { path: "index.html", content: here.replace(/<p id="body">.*<\/p>/, para("beta gamma")) });
    const seen = await agent("read", { path: "index.html" });
    const shows = (words: string) =>
      c.until(async () => {
        const f = await editor();
        const text = f && (await f.evaluate(() => document.querySelector("#body")?.textContent ?? "").catch(() => ""));
        return text == `Alpha ${words}` ? true : null;
      }, c.waitMs);
    if (!seen.includes(para("beta gamma")) || !(await shows("beta gamma")))
      return fail(`the agent's paragraph of three words is not the page: ${seen.slice(0, 400)}`);
    if (!(await atEnd())) return fail("ada's click in the paragraph of three words did not land");
    for (const _ of " gamma") await page.keyboard.press("Backspace");
    if (!(await c.until(async () => ((await stored()).includes(para("beta")) ? true : null), c.waitMs)))
      return fail(`the word that ada took out is in the document still: ${(await stored()).slice(0, 400)}`);
    await agent("write", { files: { "index.html": seen.replace("gamma", "delta") } });
    now = await stored();
    if (!now.includes(para("beta delta")) || !(await shows("beta delta")))
      return fail(`after the agent's word for the word that ada took out, the paragraph is not "Alpha beta delta": ${now.slice(0, 400)}`);
    return {
      ok: true,
      note: "two writes from memory kept ada's word; a line written as a search showed it, a new title at once after her typing has her word one time; her next word is at her caret, and a write of files from memory kept it; a restored version is the page; the agent's word for one that ada took out stays a word of its own",
    };
  } finally {
    if (token) {
      const id = token;
      await c
        .tool("revoke", { token: id })
        .then(() => removeToken(c.tokens, id))
        .catch(() => null);
    }
    await page.close().catch(() => {});
  }
}
