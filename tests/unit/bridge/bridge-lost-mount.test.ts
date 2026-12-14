// The bridge never reads a missing folder as a delete (bridge/core/yjs-sync.ts `rooted`, `deleteRemote`; daemon.ts
// `syncProblem`), with real files:
// - a mount whose folder is gone, replaced or unreadable is a lost mount: the sync stops, says so, and removes nothing;
// - a delete of more than half of a document's files in one pass is refused; a delete of one file syncs;
// - a daemon whose home moved away writes nothing at the old place, so a new daemon there keeps its bindings.

import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, type watch } from "node:fs";
import { join } from "node:path";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { eventLogPath } from "../../../bridge/core/daemon-io.ts";
import { lossOf } from "../../../bridge/core/folder-files.ts";
import type { SyncProblem } from "../../../bridge/core/problems.ts";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { managedBaseDir } from "../../../bridge/core/doc-paths.ts";
import { type AgentDriver, type AgentHandle, DriverEvents } from "../../../bridge/drivers/stdio.ts";
import { ergaWith } from "../../helpers/erga-doc.ts";
import { until } from "../../helpers/until.ts";

const PAGES = ["about.html", "index.html", "notes/a.md", "notes/b.md"];
const ALL = [...PAGES, "logo.png"].sort();
const erga = () => ergaWith(Object.fromEntries(PAGES.map((p) => [p, `<p>${p}</p>`])), { "logo.png": new Uint8Array([137, 80, 78, 71]) });

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;

/** A sync of the document with a folder under the home, as the daemon mounts it. `problems`: what it said. */
function mount(e: ReturnType<typeof erga>) {
  const problems: SyncProblem[] = [];
  const dir = join(e.home, "docs", "trip");
  const base = join(e.home, "state", "synced", "trip");
  const sync = new YjsDiskSync({
    origin: e.origin,
    docId: "doc1",
    dir,
    base,
    token: async () => "tok",
    watch: noopWatch,
    pollEveryMs: 40,
    onProblem: (p) => problems.push(p),
  });
  return { sync, dir, base, problems };
}

/** The ways a mount's folder goes away while the bridge runs. Each takes the mount's folder and the bridge's home. */
const LOST: Record<string, (dir: string, home: string) => void> = {
  "the folder is moved away": (dir) => renameSync(dir, `${dir}.bak`),
  "the folder of all documents is moved away": (_dir, home) => renameSync(join(home, "docs"), join(home, "docs.bak")),
  "the whole home is moved away": (_dir, home) => renameSync(home, `${home}.bak`),
  "the folder is removed": (dir) => rmSync(dir, { recursive: true }),
  "an empty folder takes its place": (dir) => {
    renameSync(dir, `${dir}.bak`);
    mkdirSync(dir);
  },
  "the folder cannot be read": (dir) => chmodSync(dir, 0o000),
};

for (const [name, lose] of Object.entries(LOST)) {
  // (Root reads a folder of mode 000.)
  test.skipIf(name == "the folder cannot be read" && process.getuid?.() == 0)(
    `a mount is lost, and no file is deleted in the document, when ${name}`,
    async () => {
      const e = erga();
      const { sync, dir, base, problems } = mount(e);
      try {
        await sync.start();
        expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("<p>notes/a.md</p>");

        lose(dir, e.home);
        await sync.flush();
        await until(e.closed);

        expect(e.paths()).toEqual(ALL);
        expect(problems.map((p) => p.kind)).toEqual(["mount_lost"]);
        // The sync stopped and removed nothing: it made no folder at the old place again, and its record is as it was.
        const moved = name.includes("moved") || name.includes("removed");
        if (moved) expect(existsSync(dir)).toBe(false);
        if (!name.includes("home")) expect(readFileSync(join(base, "text", "notes/a.md"), "utf8")).toBe("<p>notes/a.md</p>");
      } finally {
        if (existsSync(dir)) chmodSync(dir, 0o700);
        await sync.stop();
        e.close();
      }
    }
  );
}

test("a delete of one file and a move of each page sync; a delete of most of a document's files in one pass is refused", async () => {
  const e = erga();
  const { sync, dir, problems } = mount(e);
  try {
    await sync.start();

    // A move of each page into a folder is no delete of most files: the pages are in the document at their new places.
    mkdirSync(join(dir, "site"));
    for (const p of ["index.html", "about.html", "notes"]) renameSync(join(dir, p), join(dir, "site", p));
    await sync.flush();
    const moved = ["logo.png", ...PAGES.map((p) => `site/${p}`)];
    await until(() => e.paths().join() == moved.join());

    rmSync(join(dir, "site/about.html"));
    await sync.flush();
    await until(() => !e.paths().includes("site/about.html"));
    expect(problems).toEqual([]);

    // Three of the four files that are left go in one pass: more than half.
    for (const p of ["site/index.html", "site/notes/a.md", "logo.png"]) rmSync(join(dir, p));
    await sync.flush();
    expect(e.paths()).toEqual(moved.filter((p) => p != "site/about.html"));
    expect(problems.map((p) => [p.kind, p.text])).toEqual([
      ["delete_refused", "Erga did not delete 3 of this document's 4 files: that is more than half of them. Delete them on the page."],
    ]);

    // The bridge syncs on: the next delete of one file goes to the document. The refused ones were not sent before it.
    rmSync(join(dir, "site/notes/b.md"));
    await sync.flush();
    await until(() => !e.paths().includes("site/notes/b.md"));
    expect(e.paths()).toEqual(["logo.png", "site/index.html", "site/notes/a.md"]);
  } finally {
    await sync.stop();
    e.close();
  }
});

class QuietHandle extends DriverEvents implements AgentHandle {
  readonly sessionId = crypto.randomUUID();
  readonly models = [];
  readonly model = null;
  closed = false;
  async prompt(): Promise<void> {}
  async answer(): Promise<boolean> {
    return true;
  }
  onClose(): () => void {
    return () => {};
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}
const handles: QuietHandle[] = [];
const driverFactory = (): AgentDriver => ({
  id: "antigravity",
  label: "Antigravity",
  open: async () => handles[handles.push(new QuietHandle()) - 1],
});
const bindings = (home: string) => readFileSync(join(home, "state", "bindings.json"), "utf8");

test("a document's folder is removed while the daemon runs: the mount is lost, the log and the panel say so, and nothing is removed", async () => {
  const e = erga();
  const { origin, home } = e;
  const daemon = new ErgaDaemon({ home, defaultOrigin: origin, driverFactory, watch: noopWatch, pollEveryMs: 40, log: () => {} });
  try {
    await daemon.start();
    const agent = await daemon.connectAgent({ origin, document: "/d/doc1", agent: "antigravity" });
    if (!agent.ok || !agent.dir) throw new Error("not mounted");
    await until(() => e.fromBridge.some((m) => m.type == "bind"));

    rmSync(agent.dir, { recursive: true });
    // The agent's unbind is the last thing that it sends, after the panel's line. (Without it the wait ends on the
    // daemon's state and the sync's socket: the line, on the agent's socket, was not yet at Erga in 1 run of 600.)
    await until(() => daemon.status().mounts.length == 0 && e.closed() && e.fromBridge.some((m) => m.type == "unbind"));

    expect(e.paths()).toEqual(ALL);
    expect([daemon.status().connections.length, handles.at(-1)?.closed]).toEqual([0, true]);
    expect(e.fromBridge.filter((m) => m.type == "event").map((m) => m.ev)).toEqual([
      {
        t: "error",
        text: "Erga stopped the sync of this document: its folder on this computer is gone. No file was deleted. Connect the agent again.",
      },
    ]);
    expect(readFileSync(eventLogPath(home), "utf8")).toContain('"ev":"mount_lost","doc":"doc1"');
    expect(JSON.parse(bindings(home))).toEqual({ mounts: [], connections: [] });
    // A lost mount is no unmount: no folder comes back or goes to the trash, and the record of the last sync stays.
    const record = join(managedBaseDir(home, origin, "ada", "trip"), "text", "index.html");
    expect([existsSync(agent.dir), existsSync(join(home, "trash")), readFileSync(record, "utf8")]).toEqual([
      false,
      false,
      "<p>index.html</p>",
    ]);
  } finally {
    await daemon.stop();
    e.close();
  }
});

test("the daemon's home is moved away while it runs: it deletes nothing, writes nothing at the old place, and a new daemon there keeps its bindings", async () => {
  const e = erga();
  const { origin, home } = e;
  const said: string[] = [];
  const old = new ErgaDaemon({
    home,
    defaultOrigin: origin,
    driverFactory,
    watch: noopWatch,
    pollEveryMs: 40,
    log: (line) => said.push(line),
  });
  const fresh = new ErgaDaemon({ home, defaultOrigin: origin, driverFactory, watch: noopWatch, pollEveryMs: 40, log: () => {} });
  try {
    await old.start();
    const agent = await old.connectAgent({ origin, document: "/d/doc1", agent: "antigravity" });
    const free = await old.connectAgent({ origin, agent: "antigravity" });
    if (!agent.ok || !free.ok) throw new Error("not connected");

    // What the manager did on 2026-11-30: the daemon runs, and its home becomes a backup folder.
    renameSync(home, `${home}.bak`);
    await until(() => old.status().mounts.length == 0 && e.closed());

    expect(e.paths()).toEqual(ALL);
    expect(said.filter((line) => line.includes("mount lost")).length).toBe(1);
    expect(existsSync(home)).toBe(false);

    // A new bridge is installed at the old place, and mounts the document. Then the old daemon's last agent ends.
    e.signIn();
    await fresh.start();
    await fresh.openDocument({ origin, document: "/d/doc1" });
    const theirs = bindings(home);
    expect(JSON.parse(theirs).mounts).toEqual([{ origin, docId: "doc1" }]);
    await old.disconnectAgent(free.id);
    expect(bindings(home)).toBe(theirs);
    expect(readFileSync(eventLogPath(home), "utf8")).not.toContain('"ev":"disconnect"');
    expect([fresh.status().mounts.length, e.paths()]).toEqual([1, ALL]);
  } finally {
    await old.stop();
    await fresh.stop();
    e.close();
  }
});

// The folder removed between the two looks: stat saw it, and access found nothing (a recursive rm ended just then). It
// is gone, not unreadable: the panel said "cannot be read" in 4 gates on 4 branches (2026-12-10 to 12-13).
test("why a mount is lost: gone, replaced or unreadable, and gone when it went between the two looks", () => {
  const root = { dev: 1, ino: 7 };
  const dir = { isDirectory: () => true, dev: 1, ino: 7 };
  expect(lossOf(dir, root, null)).toBe(null);
  expect(lossOf(null, root, null)).toBe("is gone");
  expect(lossOf({ ...dir, isDirectory: () => false }, root, null)).toBe("is gone");
  expect(lossOf({ ...dir, ino: 8 }, root, null)).toBe("was replaced");
  expect(lossOf(dir, root, "EACCES")).toBe("cannot be read");
  expect(lossOf(dir, root, "ENOENT")).toBe("is gone");
});
