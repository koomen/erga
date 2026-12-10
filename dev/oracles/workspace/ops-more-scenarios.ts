// More histories of the document operations' oracle (workspace-ops.oracle.test.ts), on what its survivors showed it
// did not hold: who may change the document (and when that is asked), what a glob reaches, the defaults and exact
// bounds of read, grep and diff_versions, which API an edit goes to, and what the tree's operations answer.

import * as Effect from "effect/Effect";
import * as Y from "yjs";
import { type Reach, runOperation, runTreeOp } from "../../../document/api/operations.ts";
import type { Version } from "../../../document/history/versions.ts";
import { files as yFiles } from "../../../document/model/content.ts";
import type { Participant, Room } from "../../../document/room/room.ts";
import { all, CHANGING, CHANGING_CALLS, makeReach, textOf, txt } from "./ops-reach.ts";

export const MORE_OPS_SCENARIOS = [
  "viewer-has-no-changing-tool",
  "revoked-while-waiting-is-refused-at-the-write",
  "write-bytes-limit-unapplied-and-presence",
  "glob-edit-and-grep-stay-inside-the-glob",
  "read-defaults-bounds-and-diff-sides",
  "call-edit-routes-own-api-then-text-api",
  "changed-since-names-only-restores-after-seen",
  "tree-ops-results-templates-and-reserved-names",
] as const;

/** Drives one of them on the real operations; it throws, naming each check that does not hold. */
export async function driveMoreOps(scenario: string): Promise<{ ok: boolean }> {
  switch (scenario) {
    case "viewer-has-no-changing-tool": {
      const { doc, reach, editedCalls, duringCalls, bytesWritten } = makeReach({ canEdit: false });
      const before = textOf(doc);
      const refused: Record<string, string> = {};
      for (const [name, args] of CHANGING_CALLS)
        refused[name] = await runOperation(reach, name.split(" ")[0]!, args).then(txt, (e) => String(e.message));
      const told = (m: string) => (m.split("they are ")[1] ?? m.split("The tools are: ")[1] ?? "").replace(/\.$/, "").split(", ");
      const unknown = await runOperation(reach, "nope", {}).then(txt, (e) => String(e.message));
      const editorUnknown = await runOperation(makeReach().reach, "nope", {}).then(txt, (e) => String(e.message));
      const silent = duringCalls.length;
      const read = txt(await runOperation(reach, "read", { path: "sub/notes.html" }));
      const found = txt(await runOperation(reach, "grep", { pattern: "Alpha note" }));
      const viewerTools = told(refused["edit"]!);
      return all({
        "each changing call is refused in the viewer's name": Object.entries(refused).every(
          ([name, m]) => m.startsWith("Ada can only view this document, so ") && m.includes(`${name.split(" ")[0]} isn't one of the tools`)
        ),
        "the refusal lists no changing tool": !CHANGING.some((t) => viewerTools.includes(t)),
        "the refusal lists the reading tools": ["read", "grep", "document_api", "open_page", "diff_versions"].every((t) =>
          viewerTools.includes(t)
        ),
        "an unknown name gets the same list": told(unknown).join() === viewerTools.join(),
        "an editor's list has the changing tools too": CHANGING.every((t) => told(editorUnknown).includes(t)),
        "a refused call is no work of the participant": silent === 0,
        "nothing changed": textOf(doc) === before && editedCalls.length === 0 && bytesWritten.length === 0,
        "a viewer still reads and searches": read.includes("Alpha note") && found.startsWith("sub/notes.html:1:"),
        "reading is work that changes nothing": duringCalls.length === 2 && duringCalls.every((d) => d.changes === false),
      });
    }
    case "revoked-while-waiting-is-refused-at-the-write": {
      const checks: Record<string, boolean> = {};
      for (const [name, args] of CHANGING_CALLS) {
        const { doc, reach, editedCalls, duringCalls, bytesWritten } = makeReach({ revokeWhileWaiting: true, apiMode: "ok" });
        const before = textOf(doc);
        const m = await runOperation(reach, name.split(" ")[0]!, args).then(txt, (e) => String(e.message));
        checks[`${name}: refused after the wait`] = String(m) === "Your user can only view this document, so you can't change it.";
        checks[`${name}: it had started as a change`] = duringCalls.length === 1 && duringCalls[0]!.changes === true;
        checks[`${name}: nothing changed`] = textOf(doc) === before && editedCalls.length === 0 && bytesWritten.length === 0;
      }
      return all(checks);
    }
    case "write-bytes-limit-unapplied-and-presence": {
      const { reach, duringCalls, bytesWritten } = makeReach();
      const spaced = txt(await runOperation(reach, "write", { path: "./pic.bin", content_base64: "YW\nJj \t" }));
      // 33,333,336 base64 characters are 25,000,002 bytes: over the 25 MB a call takes.
      const tooMuch = await runOperation(reach, "write", { path: "big.bin", content_base64: "A".repeat(33_333_336) }).catch((e) =>
        String(e.message)
      );
      const partial = txt(
        await runOperation(makeReach({ unapplied: true }).reach, "write", { path: "t.txt", content_base64: btoa("abc") })
      );
      await runOperation(reach, "grep", { pattern: "zzz" });
      await runOperation(reach, "document_api", undefined);
      await runOperation(reach, "read", { path: "index.html" });
      await runOperation(reach, "edit", { path: "index.html", edits: [{ oldText: "Alpha", newText: "Beta" }] });
      await runOperation(reach, "open_page", { path: "sub/notes.html" });
      return all({
        "white space in the base64 is ignored":
          spaced === "Wrote pic.bin (3 B, a file kept whole)." || spaced.startsWith("Wrote pic.bin ("),
        "the bytes written are the decoded ones, at the cleaned path":
          bytesWritten.length === 1 && bytesWritten[0]!.path === "pic.bin" && bytesWritten[0]!.bytes.join() === "97,98,99",
        "more than 25 MB is refused before it is decoded": tooMuch === "That's more than 25 MB: too much for one call.",
        "a dropped part is said": partial.startsWith("Partially wrote t.txt (") && partial.includes("t.txt line 7 (<p>)"),
        "each call shows as the participant's work, with its file":
          JSON.stringify(duringCalls) ===
          JSON.stringify([
            { activity: "writing ./pic.bin", changes: true },
            { activity: "writing big.bin", changes: true },
            { activity: "searching", changes: false },
            { activity: "reading the page's edits", changes: false },
            { activity: "reading index.html", changes: false },
            { activity: "editing index.html", changes: true },
            { activity: "opening a page sub/notes.html", changes: false },
          ]),
      });
    }
    case "glob-edit-and-grep-stay-inside-the-glob": {
      const { doc, reach, editedCalls } = makeReach();
      const indexBefore = yFiles(doc).get("index.html")!.toString();
      const done = txt(await runOperation(reach, "edit", { path: "./sub/*.html", edits: [{ oldText: "Alpha", newText: "Beta" }] }));
      const everything = txt(await runOperation(reach, "edit", { path: "**", edits: [{ oldText: "color: red", newText: "color: blue" }] }));
      doc.transact(() => {
        yFiles(doc).set("lines.txt", new Y.Text(["a.c", "abc", "ABC", "x".repeat(300), "y".repeat(301)].join("\n")));
      });
      const grep = async (p: Record<string, unknown>) => txt(await runOperation(reach, "grep", p));
      return all({
        "a glob edit leaves files outside the glob alone":
          yFiles(doc).get("sub/notes.html")!.toString().startsWith("<p>Beta note</p>") &&
          yFiles(doc).get("index.html")!.toString().replace("color: blue", "color: red") === indexBefore &&
          !done.includes("index.html"),
        "a glob edit skips files that aren't text": everything.includes("index.html") && everything.includes("style.css"),
        "each file edited is the participant's edit": editedCalls.map((e) => e.path).join() === "sub/notes.html,index.html,style.css",
        "a literal pattern is no regular expression": (await grep({ pattern: "a.c", literal: true })) === "lines.txt:1:a.c",
        "a pattern is a regular expression, case kept": (await grep({ pattern: "a.c" })) === "lines.txt:1:a.c\nlines.txt:2:abc",
        "ignoreCase finds both cases": (await grep({ pattern: "abc", ignoreCase: true })) === "lines.txt:2:abc\nlines.txt:3:ABC",
        "with no glob every text file is searched":
          (await grep({ pattern: "color: blue" }))
            .split("\n")
            .map((l) => l.split(":")[0])
            .join() === "index.html,style.css",
        "a glob keeps the search to its files":
          (await grep({ pattern: "color: blue", glob: "./*.css" })) === "style.css:1:.box { color: blue; }",
        "a line of 300 characters is whole, a longer one is cut":
          (await grep({ pattern: "^x+$" })) === `lines.txt:4:${"x".repeat(300)}` &&
          (await grep({ pattern: "^y+$" })) === `lines.txt:5:${"y".repeat(300)}…`,
      });
    }
    case "read-defaults-bounds-and-diff-sides": {
      const { doc, reach } = makeReach({ currentAll: true });
      doc.transact(() => {
        yFiles(doc).set("multi.html", new Y.Text('<div id="d">\n<p>x</p>\n</div>'));
        yFiles(doc).set("one.txt", new Y.Text("only line"));
        yFiles(doc).set("ctx.txt", new Y.Text("a\nb\nc\nX\ne\nf\ng"));
      });
      const read = async (p: Record<string, unknown>) => runOperation(reach, "read", p).then(txt, (e) => String(e.message));
      const whole = await read({ path: "sub/notes.html" });
      const head = `==> exact.txt <==\n`;
      doc.transact(() => yFiles(doc).set("exact.txt", new Y.Text("z".repeat(50 * 1024 - head.length - 1))));
      const fits = await read({ path: "exact.*" });
      doc.transact(() => yFiles(doc).get("exact.txt")!.insert(0, "z"));
      const tooLong = await read({ path: "exact.*" });
      // The diff's sides: v1 has ctx.txt with D where the document now has X.
      const v1 = (await reach.versions.files("v1"))!;
      v1.set("ctx.txt", new TextEncoder().encode("a\nb\nc\nD\ne\nf\ng"));
      const diff = async (p: Record<string, unknown>) => txt(await runOperation(reach, "diff_versions", { path: "ctx.txt", ...p }));
      // Asked first, on a change in a file's last line: a context that is no number shows here, and makes no hunk loop.
      const lastLine = await diff({ from: "v1", path: "index.html" });
      if (!lastLine.includes("@@ -1,1 +1,1 @@")) throw new Error("workspace.operations: not so: a diff with no context starts at its line");
      const back = await diff({ from: "current", to: "v1" });
      const spoken = await diff({ from: "Last-Turn" });
      const tight = await diff({ from: "v1", context: 0 });
      const one = await diff({ from: "v1", context: 1.9 });
      const dflt = await diff({ from: "v1" });
      const lines = (d: string) => d.split("\n").filter((l) => /^ [a-g]$/.test(l)).length;
      return all({
        "read gives the whole file by default": whole.includes("Alpha note") && whole.includes("Line 2"),
        "offset starts at that line":
          (await read({ path: "sub/notes.html", offset: 2 })).includes("Line 2") &&
          !(await read({ path: "sub/notes.html", offset: 2 })).includes("Alpha note"),
        "limit stops after that many lines": !(await read({ path: "sub/notes.html", limit: 1 })).includes("Line 2"),
        "an offset past the last line is refused, with the count":
          (await read({ path: "sub/notes.html", offset: 3 })) === "Offset 3 is beyond the end of the file (2 lines)",
        "the last line is a fine offset": (await read({ path: "sub/notes.html", offset: 2 })).includes("Line 2"),
        "a file of one line takes any offset": !(await read({ path: "one.txt", offset: 5 })).includes("beyond the end"),
        "an element on one line is named by its line": (await read({ path: "index.html", selector: "#p1" })).startsWith(
          '[index.html, line 1: the element "#p1"]\n<p id="p1">'
        ),
        "an element over lines is named by its lines":
          (await read({ path: "multi.html", selector: "#d" })) ===
          '[multi.html, lines 1-3: the element "#d"]\n<div id="d">\n<p>x</p>\n</div>',
        "a glob read takes files up to the limit exactly": fits.startsWith(head) && !fits.includes(" more: "),
        "a glob read names what did not fit": tooLong.includes("[1 more: exact.txt. Read them by name"),
        "last_turn is taken as an agent may write it": spoken.startsWith("From v1 (where your last turn ended) to current"),
        "diff_versions takes its to side": back.startsWith("From current (the document as it is now) to v1 in ctx.txt: 1 file(s) differ."),
        "context 0 shows only the change": lines(tight) === 0 && tight.includes("-D") && tight.includes("+X"),
        "context is a whole number of lines": lines(one) === 2,
        "with no context given the diff has its usual lines around": lines(dflt) > 2,
      });
    }
    case "call-edit-routes-own-api-then-text-api": {
      const { doc, reach, editedCalls } = makeReach({ apiMode: "ok" });
      const call = async (r: Reach, p: Record<string, unknown>) =>
        runOperation(r, "call_edit", p).then(txt, (e) => `refused: ${e.message}`);
      const viaText = await call(reach, { edit: "replace_text", input: { selector: "#p1", find: "Alpha", text: "Omega" } });
      const badTextInput = await call(reach, { edit: "replace_text", input: {} });
      const plain = makeReach({ apiMode: "none" });
      const noSuch = await call(plain.reach, { edit: "nope", input: {} });
      const other = await call(plain.reach, {
        path: "./sub/notes.html",
        edit: "replace_text",
        input: { selector: "p:nth-of-type(1)", find: "Alpha", text: "Omega" },
      });
      const indexUntouched = yFiles(plain.doc).get("index.html")!.toString().includes("Alpha beta");
      const refusedByText = await call(plain.reach, { edit: "replace_text", input: { selector: "#gone", find: "a", text: "b" } });
      const edits = plain.editedCalls.length;
      const same = await call(plain.reach, { edit: "style", input: { selector: "h1", find: "Title", style: "strong", on: false } });
      return all({
        "a page with its own API still takes erga/text's edits":
          viaText.includes("Edited index.html") &&
          yFiles(doc).get("index.html")!.toString().includes("Omega beta") &&
          editedCalls.length === 1,
        "erga/text's input is checked on such a page too": badTextInput.startsWith("refused: ") && badTextInput.includes("replace_text"),
        "a wrong name on a plain page is erga/text's to refuse": noSuch.startsWith('refused: erga/text has no edit "nope"'),
        "path picks the page":
          other.includes("sub/notes.html") && indexUntouched && yFiles(plain.doc).get("sub/notes.html")!.toString().includes("Omega note"),
        "what erga/text refuses is the error": refusedByText.startsWith("refused: ") && !refusedByText.includes("Edited"),
        "an edit that changes nothing is no edit": same.startsWith("No change") && plain.editedCalls.length === edits,
      });
    }
    case "changed-since-names-only-restores-after-seen": {
      const { doc, reach, setVersions } = makeReach({ pending: false });
      await runOperation(reach, "read", { path: "index.html" });
      const seen = reach.ws.seenAt("index.html")!;
      const v = (n: number, at: number, description: string | null, authors: string[] = []): Version => ({
        id: `v${n}`,
        n,
        at: new Date(at).toISOString(),
        authors,
        description,
      });
      doc.transact(() => {
        const t = yFiles(doc).get("index.html")!;
        t.delete(0, t.length);
        t.insert(0, "<p>Restored elsewhere</p>");
      });
      const stale = () =>
        runOperation(reach, "edit", { path: "index.html", edits: [{ oldText: "Alpha beta", newText: "Z" }] }).then(txt, (e) =>
          String(e.message)
        );
      // Newest first, as versions gives them.
      setVersions([
        v(7, seen + 9000, null),
        v(6, seen + 8000, "Restored sub/notes.html from version 1", ["eve"]),
        v(5, seen + 7000, "Restored index.html from version 2", ["cy"]),
        v(4, seen + 6000, "Typed a heading", ["dan"]),
        v(3, seen + 5000, "Restored version 1", ["bo"]),
        v(2, seen - 60_000, "Restored version 1", ["old"]),
        v(1, 1000, "Initial", ["ada"]),
      ]);
      const told = await stale();
      setVersions([v(4, seen + 6000, "Typed a heading", ["dan"]), v(2, seen - 60_000, "Restored version 1", ["old"])]);
      const none = await stale();
      return all({
        "the restores since the agent's read are named, oldest first": told.includes(
          ' It was restored since: v3, "Restored version 1", by bo; v5, "Restored index.html from version 2", by cy.'
        ),
        "a restore before the read is not named": !told.includes("by old"),
        "another file's restore and a plain version are not named": !told.includes("eve") && !told.includes("dan"),
        "the current version and the retry are said once":
          told.endsWith(" The current version is v3. Read index.html again and retry.") &&
          told.split("Read index.html again and retry.").length === 2,
        "with no restore since, none is claimed": !none.includes("It was restored since") && none.includes("The current version is v3."),
      });
    }
    case "tree-ops-results-templates-and-reserved-names": {
      const filesMap = new Map<string, string>([
        ["index.html", "<h1>Home</h1>"],
        ["about.html", "<h1>About</h1>"],
        ["data.bin", "bytes"],
      ]);
      const folderSet = new Set<string>(["empty"]);
      const removed: string[] = [];
      const exists = (p: string): "file" | "folder" | null =>
        filesMap.has(p) ? "file" : folderSet.has(p) || [...filesMap.keys()].some((k) => k.startsWith(`${p}/`)) ? "folder" : null;
      const fakeRoom = {
        exists,
        create: (p: string, body: string) => Effect.sync(() => void filesMap.set(p, body)),
        mkdir: (p: string) => Effect.sync(() => void folderSet.add(p)),
        move: (from: string, to: string) =>
          Effect.sync(() => {
            if (filesMap.has(from)) {
              filesMap.set(to, filesMap.get(from)!);
              filesMap.delete(from);
            } else {
              folderSet.delete(from);
              folderSet.add(to);
            }
          }),
        remove: (p: string) =>
          Effect.sync(() => {
            removed.push(p);
            filesMap.delete(p);
            folderSet.delete(p);
          }),
      } as unknown as Room;
      const by = {
        act: { login: "ada" },
        author: { user: "ada", name: "Ada", color: "#000", kind: "person" },
        canEdit: () => true,
      } as Participant;
      const runT = async (raw: unknown, extra?: { only?: string; newPage?: string; unwait?: (p: string) => Promise<boolean> }) => {
        const r = await Effect.runPromise(Effect.result(runTreeOp(fakeRoom, raw, { by, index: "index.html", ...extra })));
        return r._tag === "Success" ? JSON.stringify(r.success) : `${r.failure.status}: ${r.failure.message}`;
      };
      const JSON_HINT = '400: Send the operation as JSON: {"op": "new_page" | "new_folder" | "move" | "delete", ...}.';
      const shapes = [
        await runT(null),
        await runT("new_page"),
        await runT(7),
        await runT([{ op: "new_folder", path: "x" }], { only: "index.html" }),
      ];
      const fromTemplate = await runT({ op: "new_page", path: "made" }, { newPage: "<p>template</p>" });
      const plain = await runT({ op: "new_page", path: "plain.html" });
      const checks = {
        "what is no object is refused first, with the shape to send": shapes.every((s) => s === JSON_HINT),
        "a new page is the template's":
          fromTemplate === '{"op":"new_page","path":"made.html"}' && filesMap.get("made.html") === "<p>template</p>",
        "with no template a new page is the plain one":
          plain === '{"op":"new_page","path":"plain.html"}' && filesMap.get("plain.html")!.includes("<h1>Untitled</h1>"),
        "a new folder says what it made": (await runT({ op: "new_folder", path: "./docs/" })) === '{"op":"new_folder","path":"docs"}',
        "what is in the way is named by its kind":
          (await runT({ op: "new_page", path: "about" })) === "409: There's already a file at about.html." &&
          (await runT({ op: "new_folder", path: "empty" })) === "409: There's already a folder at empty.",
        "move names the argument that is wrong":
          (await runT({ op: "move", from: 5, to: "x" })) === "400: Give from as a string." &&
          (await runT({ op: "move", from: "about.html", to: 5 })) === "400: Give to as a string.",
        "a page can't take the document's own addresses":
          (await runT({ op: "new_page", path: "api" })).startsWith('400: "api.html" can\'t be a page or folder') &&
          (await runT({ op: "move", from: "about.html", to: "doc" })).startsWith('400: "doc.html" can\'t be a page or folder') &&
          (await runT({ op: "move", from: "about.html", to: "API.html" })).startsWith("400: ") &&
          (await runT({ op: "new_folder", path: "doc" })).startsWith("400: ") &&
          (await runT({ op: "move", from: "empty", to: "api" })).startsWith("400: ") &&
          filesMap.has("about.html"),
        "a file with an extension may be named api":
          (await runT({ op: "move", from: "data.bin", to: "api.bin" })) === '{"op":"move","from":"data.bin","to":"api.bin"}',
        "only a page keeps its extension when renamed without one":
          (await runT({ op: "move", from: "api.bin", to: "blob" })) === '{"op":"move","from":"api.bin","to":"blob"}' &&
          (await runT({ op: "move", from: "about.html", to: "team" })) === '{"op":"move","from":"about.html","to":"team.html"}' &&
          (await runT({ op: "move", from: "empty", to: "kept" })) === '{"op":"move","from":"empty","to":"kept"}',
        "a file still on its way is taken back, not removed":
          (await runT({ op: "delete", path: "coming.png" }, { unwait: async (p) => p === "coming.png" })) ===
            '{"op":"delete","path":"coming.png"}' && removed.length === 0,
        "what isn't there and isn't coming is a 404":
          (await runT({ op: "delete", path: "ghost.png" }, { unwait: async () => false })) === "404: There's nothing at ghost.png." &&
          (await runT({ op: "delete", path: "ghost.png" })) === "404: There's nothing at ghost.png.",
        "delete says what it removed":
          (await runT({ op: "delete", path: "team.html" })) === '{"op":"delete","path":"team.html"}' && removed.join() === "team.html",
      };
      return all(checks);
    }
    default:
      throw new Error(`no scenario ${scenario}`);
  }
}
