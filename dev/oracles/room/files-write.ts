// Files that arrive whole from an agent (the write tool's `files`, Uploads.write) beside a person's typing: an agent
// that has read a file changes the text that it saw, so what the person typed since stays; a file that its writer
// never read, and a person's own file, take the place of the text. Used by room-host-uploads.oracle.test.ts.

import * as Effect from "effect/Effect";
import type * as Y from "yjs";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import { applyChanges, files } from "../../../document/model/content.ts";
import { changesBetween } from "../../../document/model/merge.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { adaHdrs, handleFast, makeRichDeps } from "./room-http-harness.ts";

const VIA = "their agent";
const file = (body: string, last: string) => `<h1>T</h1>\n<p id="body">${body}</p>\n<p>${last}</p>\n`;
const BASE = file("Ready to edit.", "Last line.");

/**
 * `read`: who reads the file first; then a person types WORD after "edit."; then `by` sends each of `writes` whole
 * (`typed`: what the person makes of "edit."; `from`: with the text before the typing, or the text now, as what the file was made from; `restore`: the agent restores the first version instead; "none": not as the write
 * tool's files; else as the write tool's, "seen").
 */
export const FILES_CASES: Record<
  string,
  {
    read: "agent" | "person" | null;
    by: "agent" | "person";
    typed?: string;
    from?: "before" | "now" | "none";
    restore?: true;
    writes: readonly string[];
    text: string;
  }
> = {
  "an-agents-files-keep-what-a-person-typed-since-its-read": {
    read: "agent",
    by: "agent",
    writes: [file("Ready to edit.", "Last line, D.")],
    text: file("Ready to edit. WORD", "Last line, D."),
  },
  "a-second-write-of-files-from-memory-keeps-it-too": {
    read: "agent",
    by: "agent",
    writes: [file("Ready to edit.", "Last line, D."), file("Ready to edit.", "Last line, D, E.")],
    text: file("Ready to edit. WORD", "Last line, D, E."),
  },
  "an-agents-files-with-the-word-that-the-person-typed-too": {
    read: "agent",
    by: "agent",
    writes: [file("Ready to edit. WORD", "Last line, D.")],
    text: file("Ready to edit. WORD", "Last line, D."),
  },
  "an-agents-file-takes-the-place-of-a-text-that-it-never-read": {
    read: null,
    by: "agent",
    writes: [file("Ready to edit.", "Last line, D.")],
    text: file("Ready to edit.", "Last line, D."),
  },
  "a-persons-file-takes-the-place-of-a-text-that-they-read": {
    read: "person",
    by: "person",
    writes: [file("Ready to edit.", "Last line, D.")],
    text: file("Ready to edit.", "Last line, D."),
  },
  "a-persons-file-takes-the-place-of-a-text-that-their-agent-read": {
    read: "agent",
    by: "person",
    writes: [file("Ready to edit.", "Last line, D.")],
    text: file("Ready to edit.", "Last line, D."),
  },
  // The server's own file (a page's new title), with the text that it was made from: that text is the base.
  "a-file-with-the-text-it-was-made-from-keeps-what-a-person-typed-since": {
    read: null,
    by: "person",
    from: "before",
    writes: [file("Ready to edit.", "Last line, D.")],
    text: file("Ready to edit. WORD", "Last line, D."),
  },
  "an-agents-file-with-the-text-it-was-made-from-keeps-it-too": {
    read: null,
    by: "agent",
    from: "before",
    writes: [file("Ready to edit.", "Last line, D.")],
    text: file("Ready to edit. WORD", "Last line, D."),
  },
  // Not the write tool (a version restored, a file copied in): the file is the text, also for an agent that read it.
  "an-agents-file-that-is-not-of-the-write-tool-takes-the-place-of-the-text": {
    read: "agent",
    by: "agent",
    from: "none",
    writes: [file("Ready to edit.", "Last line, D.")],
    text: file("Ready to edit.", "Last line, D."),
  },
  // (Seen with the rule of step 48, where every file of an agent went by what it had read: the restore did nothing.)
  "an-agents-restore-of-a-version-is-the-version-after-a-person-typed": {
    read: "agent",
    by: "agent",
    restore: true,
    writes: [],
    text: BASE,
  },
  // (The agent read the file before the person changed a word; the file was made from the text after. With the
  // agent's own older text as the base, both words would be there.)
  "a-file-with-the-text-it-was-made-from-goes-by-that-text-not-by-what-its-agent-read": {
    read: "agent",
    by: "agent",
    typed: "change.",
    from: "now",
    writes: [file("Ready to go.", "Last line.")],
    text: file("Ready to go.", "Last line."),
  },
};

export type FilesCase = string;
export const FILES_CASE_NAMES = Object.keys(FILES_CASES) as [FilesCase, ...FilesCase[]];

/** The real host: the read as an operation, the typing in the room, the files through the host's write. */
export async function driveFiles(name: FilesCase): Promise<{ text: string; written: string[]; refused: number }> {
  const c = FILES_CASES[name];
  const host = new DocumentHost(makeRichDeps(new MemoryStorage(), new MemoryBlobs(), {}));
  await Effect.runPromise(host.create("ada", "doc1", { "index.html": BASE }, "index.html", { expires: null }));
  if (c.read) {
    const r = await handleFast(
      host.handle(
        new Request("https://example.com/api/operations/read", {
          method: "POST",
          headers: {
            ...adaHdrs,
            ...(c.read == "agent" ? { [DOC_HEADERS.via]: JSON.stringify(VIA) } : {}),
            "content-type": "application/json",
          },
          body: JSON.stringify({ path: "index.html" }),
        })
      ),
      5000
    );
    if (!r.ok) throw new Error(`read: ${r.status}`);
  }
  const opened = (await Effect.runPromise(
    host.admit(
      new Request("https://example.com/api/doc", {
        headers: { [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }), [DOC_HEADERS.access]: "edit" },
      })
    )
  )) as unknown as { room: { doc: Y.Doc } };
  const t = files(opened.room.doc).get("index.html")!;
  opened.room.doc.transact(() => applyChanges(t, changesBetween(t.toString(), t.toString().replace("edit.", c.typed ?? "edit. WORD"))));
  const from = c.from == "none" ? undefined : c.from == "now" ? { "index.html": t.toString() } : c.from ? { "index.html": BASE } : "seen";
  const written: string[] = [];
  let refused = 0;
  if (c.restore) {
    const r = await Effect.runPromise(host.restore(1, { login: "ada", via: VIA }));
    if (!r.ok) refused++;
  }
  for (const content of c.writes) {
    const w = await Effect.runPromise(
      host.write({ "index.html": content }, [], { login: "ada", ...(c.by == "agent" ? { via: VIA } : {}) }, undefined, from)
    );
    written.push(...w.written);
    refused += w.refused.length;
  }
  return { text: t.toString(), written, refused };
}
