// The live check of the bridge's sync beside a person (deploy/live/checks.ts, "bridge-sync"): this checkout's
// YjsDiskSync (bridge/core/yjs-sync.ts) mounts a document of the instance in a folder of this machine, with the real
// watcher and the real socket. The agent changes the file in the folder while ada types in the page, with real keys:
// both changes are in the document and in the folder, one time. And ada and the agent each make a file of one name:
// both stay, the folder's as "<name> (agent copy).md", and the bridge says so (dev/oracles/bridge/
// bridge-sync-crossing.ts holds the same with a room and timers of its own). The agent is an app that ada approves,
// with its token (revoked at the check's end: checks.ts says why a test person's token is allowed).
//
// Trap: the two new files must cross in the bridge, not in the room. The agent's file is made only when the bridge
// has ada's file in its copy of the document and has not written it to the folder (the "wx" write refuses a file
// that is there). Without the first, Yjs keeps one of the two for everybody, which no bridge can mend. The bridge
// writes a new file in the turns right after the change that brought it, so the agent's is made inside that change
// (an observer of the bridge's copy): a look from outside, however often, comes too late most times.

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { YjsDiskSync } from "../../bridge/core/yjs-sync.ts";
import { textAt } from "../../document/model/content.ts";
import { scratchRoot } from "../root.ts";
import { approveLoopbackOAuth } from "./agents.ts";
import type { FrameCheckDeps, FrameCheckOk } from "./frames.ts";
import { removeToken } from "./helpers.ts";

const fail = (note: string): FrameCheckOk => ({ ok: false, note });
const times = (text: string, word: string) => text.split(word).length - 1;

export async function checkBridgeSync(c: FrameCheckDeps & { tokens: string[] }): Promise<FrameCheckOk> {
  const d = await c.newDoc("bridge-sync");
  const page = await c.ada.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  const home = mkdtempSync(join(scratchRoot(), "erga-live-bridge-"));
  const dir = join(home, "doc");
  let token: string | null = null;
  let sync: YjsDiskSync | null = null;
  try {
    const app = await approveLoopbackOAuth({ origin: c.origin, page, clientName: "Erga live check", until: c.until });
    if (!app) return { ok: null, note: "public OAuth is off here: there is no app's token to be the bridge" };
    c.tokens.push((token = app.tokenId));
    /** A file as the document has it. */
    const stored = async (path: string) => {
      const r = await c.adaPage.request
        .get(`${c.origin}/d/${d.id}/doc/${path.split("/").map(encodeURIComponent).join("/")}`)
        .catch(() => null);
      return r?.ok() ? await r.text() : null;
    };
    /** A file as the folder has it. */
    const inFolder = (path: string) => {
      try {
        return readFileSync(join(dir, path), "utf8");
      } catch {
        return null;
      }
    };

    const uniq = Date.now().toString(36);
    const file = `<!doctype html>\n<h1>${d.marker}</h1>\n<p id="body">Ready to edit.</p>\n<p>Last line.</p>\n`;
    await c.tool("write", { document: d.id, path: "index.html", content: file });
    const told: string[] = [];
    const logs: string[] = [];
    sync = new YjsDiskSync({
      origin: c.origin,
      docId: d.id,
      dir,
      base: join(home, "base"),
      token: async () => app.accessToken,
      onProblem: (p) => told.push(p.kind),
      log: (line) => logs.push(line),
    });
    await sync.start();
    if (!(await c.until(() => inFolder("index.html") == file || null, c.waitMs)))
      return fail(
        `the mount did not bring the page to the folder: ${inFolder("index.html")?.slice(0, 200)} (${logs.slice(-3).join("; ")})`
      );

    // 1. The agent changes the last line in the folder, and at once ada types a word in the paragraph before it.
    await c.gotoPage(page, `${c.origin}${d.address}?edit`);
    const frame = await c.until(async () => {
      const f = await c.docFrame(page, d.marker, 2000);
      const booted =
        f && (await f.evaluate(() => !!(window as unknown as { ergaFrame?: { page?: unknown } }).ergaFrame?.page).catch(() => false));
      return booted ? f : null;
    }, c.waitMs);
    if (!frame) return fail(`editor did not boot: ${await c.describeFrames(page)}`);
    await frame.click("#body", { timeout: 5000 });
    await page.keyboard.press("End");
    const [hers, agents] = [`ada-${uniq}`, `agent-${uniq}`];
    writeFileSync(join(dir, "index.html"), file.replace("Last line.", `Last line, ${agents}.`));
    await page.keyboard.type(` ${hers}`);
    const both = (text: string | null) => !!text && times(text, hers) == 1 && times(text, agents) == 1;
    if (!(await c.until(async () => (both(await stored("index.html")) && both(inFolder("index.html"))) || null, c.waitMs))) {
      const [doc, folder] = [(await stored("index.html")) ?? "", inFolder("index.html") ?? ""];
      return fail(
        `ada's word and the agent's change of the file in its folder, at the same time: the document has them ${times(doc, hers)} and ${times(doc, agents)} time(s), the folder ${times(folder, hers)} and ${times(folder, agents)}: ${doc.slice(0, 300)}`
      );
    }

    // 2. Ada makes a file, and the agent makes one of the same name before the bridge has brought hers to the folder.
    const [herText, agentText] = [`Ada's notes ${uniq}.\n`, `The agent's notes ${uniq}.\n`];
    const name = "notes.md";
    const doc = sync.doc;
    /** The agent's file is made; or why it could not be. */
    const agent = { made: false, why: "" };
    const cross = () => {
      if (agent.made || agent.why || !textAt(doc, name)) return;
      try {
        writeFileSync(join(dir, name), agentText, { flag: "wx" });
        agent.made = true;
      } catch (e) {
        agent.why = String(e);
      }
    };
    doc.on("afterTransaction", cross);
    await c.tool("write", { document: d.id, path: name, content: herText });
    await c.until(() => agent.made || agent.why, c.waitMs);
    if (agent.why) return fail(`the agent could not make ${name} in the folder as ada's came to the bridge: ${agent.why}`);
    if (!agent.made) return fail(`ada's new file ${name} did not reach the bridge (${logs.slice(-3).join("; ")})`);
    const copy = "notes (agent copy).md";
    const kept = async () =>
      (await stored(name)) == herText && (await stored(copy)) == agentText && inFolder(name) == herText && inFolder(copy) == agentText;
    if (!(await c.until(async () => ((await kept()) && told.includes("kept_both")) || null, c.waitMs)))
      return fail(
        `ada and the agent each made ${name}: the document has ${JSON.stringify([await stored(name), await stored(copy)])} for it and its copy, the folder ${JSON.stringify([inFolder(name), inFolder(copy)])} (its files: ${readdirSync(dir).join(", ")}); the bridge said ${told.join(", ") || "nothing"}`
      );
    return {
      ok: true,
      note: `ada's word and the agent's change of the file in its folder are both in the document and the folder, one time; ${name}, which both made, is two files in both, and the bridge said so`,
    };
  } finally {
    await sync?.stop().catch(() => {});
    if (token) {
      const id = token;
      await c
        .tool("revoke", { token: id })
        .then(() => removeToken(c.tokens, id))
        .catch(() => null);
    }
    await page.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
}
