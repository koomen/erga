// The bridge's copy of a document while it is not mounted (bridge/core/yjs-sync.ts adoptDisk, daemon.ts
// unmountDocument): what changed in the folder meanwhile is merged at the next mount, what can't be merged is kept
// beside its file, and only an unmount removes the folder: to the trash, after a last sync, and never a folder in use.

import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { join } from "node:path";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { assets, files } from "../../../document/model/content.ts";
import { digest } from "../../../document/room/room.ts";
import { ergaWith } from "../../helpers/erga-doc.ts";
import { until } from "../../helpers/until.ts";

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;

test("what changed in the folder while the bridge was down is merged at the next mount, and what can't be merged is kept beside its file", async () => {
  const erga = ergaWith(
    { "index.html": "<h1>Hello world</h1>\n<p>Keep me</p>", "notes.md": "one\n", "old.html": "<p>old</p>" },
    { "logo.png": new Uint8Array([1, 2, 3]), "map.png": new Uint8Array([7, 7]) }
  );
  const { origin, home } = erga;
  const first = new ErgaDaemon({ home, defaultOrigin: origin, watch: noopWatch, pollEveryMs: 40 });
  let last: ErgaDaemon | null = null;
  try {
    await first.start();
    const opened = await first.openDocument({ origin, document: "/d/doc1" });
    if (!opened.ok) throw new Error("not mounted");
    const dir = opened.dir;
    const at = (path: string) => join(dir, path);
    expect([opened.merged, opened.kept, readFileSync(at("index.html"), "utf8")]).toEqual([[], [], "<h1>Hello world</h1>\n<p>Keep me</p>"]);

    // The bridge stops (a stop, a crash, an update): no unmount, so the folder stays as it is (plus local-only never-synced bridge guides).
    await first.stop();
    expect(readdirSync(dir).sort()).toEqual([".claude", "AGENTS.md", "index.html", "logo.png", "map.png", "notes.md", "old.html"]);
    expect(erga.text("AGENTS.md")).toBeUndefined();

    // Meanwhile, in the folder: an edit, a new file, a deleted file, an edit of a file that the document drops, and
    // two changed pictures. In the document: another edit of the same page, a dropped file, one changed picture.
    writeFileSync(at("index.html"), "<h1>Hello Erga</h1>\n<p>Keep me</p>");
    writeFileSync(at("new.md"), "made offline\n");
    rmSync(at("notes.md"));
    writeFileSync(at("old.html"), "<p>old, with my edit</p>");
    writeFileSync(at("logo.png"), new Uint8Array([4, 5, 6]));
    writeFileSync(at("map.png"), new Uint8Array([8, 8, 8]));
    erga.doc.transact(() => {
      const t = files(erga.doc).get("index.html")!;
      t.insert(t.length, "\n<p>From browser</p>");
      files(erga.doc).delete("old.html");
      assets(erga.doc).set("logo.png", digest(new Uint8Array([9, 9])));
    });
    erga.stored.set("logo.png", new Uint8Array([9, 9]));

    // The bridge starts again, and mounts the document again by itself.
    last = new ErgaDaemon({ home, defaultOrigin: origin, watch: noopWatch, pollEveryMs: 40 });
    await last.start();
    const mount = last.status().mounts[0];
    const merged = "<h1>Hello Erga</h1>\n<p>Keep me</p>\n<p>From browser</p>";
    await until(() => erga.text("index.html") == merged && erga.text("new.md") == "made offline\n");
    // Merged: the page that both changed, the new file, and the picture that only the folder changed.
    expect(mount.merged.sort()).toEqual(["index.html", "map.png", "new.md"]);
    expect(readFileSync(at("index.html"), "utf8")).toBe(merged);
    expect([...erga.stored.get("map.png")!]).toEqual([8, 8, 8]);
    // A mount deletes nothing in the document: the file that was deleted in the folder is back.
    expect([erga.text("notes.md"), readFileSync(at("notes.md"), "utf8")]).toEqual(["one\n", "one\n"]);
    // Kept, each beside its file, and said: the picture that both changed, and the edit of a file that the document dropped.
    expect(mount.kept.map((p) => p.replace(/\d{8}-\d{6}$/, "<now>")).sort()).toEqual(["logo.png.offline-<now>", "old.html.offline-<now>"]);
    const [keptLogo, keptOld] = [...mount.kept].sort();
    expect([[...readFileSync(at(keptLogo))], [...readFileSync(at("logo.png"))]]).toEqual([
      [4, 5, 6],
      [9, 9],
    ]);
    expect([readFileSync(at(keptOld), "utf8"), existsSync(at("old.html")), erga.text("old.html")]).toEqual([
      "<p>old, with my edit</p>",
      false,
      undefined,
    ]);
    // A kept file never syncs.
    expect([...files(erga.doc).keys(), ...assets(erga.doc).keys()].filter((p) => p.includes(".offline-"))).toEqual([]);

    // An unmount moves to the trash what Erga holds, after a last sync. What Erga does not hold stays in the folder, and is named.
    writeFileSync(at("notes.md"), "one\ntwo\n");
    const gone = await last.unmountDocument("doc1");
    if (!gone.ok || !gone.trash) throw new Error("no trash");
    expect(erga.text("notes.md")).toBe("one\ntwo\n");
    expect([gone.kept, gone.why]).toEqual([
      [keptLogo, keptOld],
      "Erga does not hold these files as they are here: they stay in the folder.",
    ]);
    expect(readdirSync(dir).sort()).toEqual([keptLogo, keptOld]);
    expect(gone.trash.startsWith(join(home, "trash"))).toBe(true);
    expect(readdirSync(gone.trash).sort()).toEqual(["index.html", "logo.png", "map.png", "new.md", "notes.md"]);
    expect(readFileSync(join(gone.trash, "notes.md"), "utf8")).toBe("one\ntwo\n");
  } finally {
    await first.stop();
    await last?.stop();
    erga.close();
  }
});

test("an unmount leaves a folder that a process works in, and a folder whose files Erga can't confirm", async () => {
  const erga = ergaWith({ "index.html": "<h1>Hi</h1>" }, {});
  const { origin, home } = erga;
  const daemon = new ErgaDaemon({ home, defaultOrigin: origin, watch: noopWatch, pollEveryMs: 40 });
  let worker: Bun.Subprocess | null = null;
  try {
    await daemon.start();
    const opened = await daemon.openDocument({ origin, document: "/d/doc1" });
    if (!opened.ok) throw new Error("not mounted");
    // A process that works in the folder (a shell, an agent that the bridge did not start).
    worker = Bun.spawn(["sleep", "30"], { cwd: opened.dir });
    const busy = await daemon.unmountDocument("doc1");
    expect(busy).toEqual({
      ok: true,
      dir: opened.dir,
      kept: [],
      why: `A process works in the folder (pid ${worker.pid}): the folder stays.`,
    });
    expect([readdirSync(opened.dir).sort(), existsSync(join(home, "trash")), daemon.status().mounts]).toEqual([
      [".claude", "AGENTS.md", "index.html"],
      false,
      [],
    ]);
    worker.kill();
    await worker.exited;

    // Mounted again, and Erga gives no answer at the unmount: the folder stays, with all of it.
    await daemon.openDocument({ origin, document: "/d/doc1" });
    writeFileSync(join(opened.dir, "index.html"), "<h1>Hi again</h1>");
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/api/start") ? Promise.reject(new Error("offline")) : realFetch(input, init)) as typeof fetch;
    try {
      const unsure = await daemon.unmountDocument("doc1");
      expect(unsure).toEqual({
        ok: true,
        dir: opened.dir,
        kept: [],
        why: "Erga did not confirm that it holds the folder's files: the folder stays.",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect([readFileSync(join(opened.dir, "index.html"), "utf8"), existsSync(join(home, "trash"))]).toEqual(["<h1>Hi again</h1>", false]);
  } finally {
    worker?.kill();
    await daemon.stop();
    erga.close();
  }
});
