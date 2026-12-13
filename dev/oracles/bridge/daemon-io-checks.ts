// Deep checks for bridge/core/daemon-io.ts and bridge/core/cli.ts exported command resolution.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import guide from "../../../templates/AGENTS.md" with { type: "text" };
import { installedCommand, selfCommand } from "../../../bridge/core/cli.ts";
import {
  acquireDaemonLock,
  appendEvent,
  attachmentFileName,
  buildPromptText,
  buildSystemPrompt,
  copyIntoManaged,
  cwdUsers,
  daemonLockPath,
  daemonRpc,
  daemonSocketPath,
  EVENT_LOG_MAX,
  eventLogPath,
  HC_TERMINAL_IDENTITY_VARS,
  isPidAlive,
  localCopyNote,
  moveToTrash,
  parseDocumentRef,
  readDaemonLock,
  removeMountedFolder,
  resolveDocument,
  safeCwd,
  saveAttachmentsToDisk,
  unlinkSocketIfOwned,
  withoutHcTerminalIdentity,
} from "../../../bridge/core/daemon-io.ts";
import { removeMountDiskGuides, writeMountDiskGuides, writeParentDiskGuides } from "../../../bridge/core/guides.ts";
import { saveToken } from "../../../bridge/core/auth.ts";
import { BRIDGE_GENERATED_MARKER, LOCAL_BRIDGE_RULES } from "../../../shared/instructions.ts";
import { withEnv, withFetchStub, withTempDir } from "./helpers.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** Runs `fn` with a scoped `Bun.spawn` override restored in `finally`. */
export async function withSpawnStub<T>(stub: typeof Bun.spawn, fn: () => Promise<T> | T): Promise<T> {
  const orig = Bun.spawn;
  (Bun as unknown as { spawn: unknown }).spawn = stub;
  try {
    return await fn();
  } finally {
    (Bun as unknown as { spawn: unknown }).spawn = orig;
  }
}

export async function runDaemonIoChecks(): Promise<void> {
  // 1. localCopyNote, buildSystemPrompt, buildPromptText, withoutHcTerminalIdentity, safeCwd
  const mount = { title: "Roadmap", url: "https://erga.example.com/ada/roadmap", dir: "/tmp/docs/roadmap" };
  const note = localCopyNote(mount);
  assert(
    note.includes('Mounted "Roadmap" (https://erga.example.com/ada/roadmap) at /tmp/docs/roadmap.') &&
      note.split(guide.trim()).length === 2,
    "localCopyNote formats title, url, dir, and resolved text-editor guide once"
  );
  const sheetNote = localCopyNote({ ...mount, template: "spreadsheet", textEditor: false });
  assert(
    !sheetNote.includes(guide.trim()) && sheetNote.includes("Spreadsheet"),
    "localCopyNote omits text-editor guide and includes spreadsheet guide on non-editor template"
  );

  const sysNoMount = buildSystemPrompt("https://erga.example.com");
  assert(
    sysNoMount.includes("https://erga.example.com") &&
      sysNoMount.includes("No document is mounted") &&
      sysNoMount.includes(LOCAL_BRIDGE_RULES),
    "unmounted system prompt"
  );
  const sysMount = buildSystemPrompt("https://erga.example.com", mount);
  assert(
    sysMount.includes("chat pane of an Erga document") && sysMount.includes(note) && sysMount.includes(LOCAL_BRIDGE_RULES),
    "mounted system prompt"
  );

  assert(buildPromptText({ text: "hi", context: null }) === "hi", "plain prompt text unchanged");
  assert(buildPromptText({ text: "hi", context: "ctx" }) === "ctx\n\nhi", "context-only prompt text");
  const docMount = { title: "Doc", url: "https://erga.example.com/ada/doc", dir: "/d/x" };
  assert(buildPromptText({ text: "hi", context: null }, docMount) === "hi", "later turns omit mount notes");
  const pMountFirst = buildPromptText({ text: "hi", context: null }, docMount, true);
  assert(pMountFirst.includes('"Doc"') && pMountFirst.includes("/d/x") && pMountFirst.endsWith("\n\nhi"), "first-turn mount prompt text");
  const pBoth = buildPromptText({ text: "hi", context: "pane-ctx" }, docMount, true);
  assert(pBoth.includes("/d/x") && pBoth.includes("\n\npane-ctx\n\nhi"), "first-turn mount + context joined by blank line");

  const envCleaned = withoutHcTerminalIdentity(
    {
      KEEP: "1",
      DROP_UNDEF: undefined,
      HC_TERMINAL_ID: "t1",
      HC_SCOPE: "s1",
      OSC7577_TOKEN: "tok",
      OVERRIDE_ME: "old",
      DELETE_ME: "old",
    },
    { OVERRIDE_ME: "new", DELETE_ME: undefined, ADDED: "yes", HC_TERMINAL_ID: "explicit" }
  );
  assert(
    HC_TERMINAL_IDENTITY_VARS.length === 3 &&
      envCleaned.KEEP === "1" &&
      !("DROP_UNDEF" in envCleaned) &&
      !("HC_SCOPE" in envCleaned) &&
      !("OSC7577_TOKEN" in envCleaned) &&
      envCleaned.HC_TERMINAL_ID === "explicit" &&
      envCleaned.OVERRIDE_ME === "new" &&
      !("DELETE_ME" in envCleaned) &&
      envCleaned.ADDED === "yes",
    "withoutHcTerminalIdentity strips HC vars, skips undefined, and applies overrides"
  );
  assert(safeCwd().length > 0, "safeCwd returns current directory");

  // 2. isPidAlive (invalid inputs, live process.pid, dead PID, EPERM vs ESRCH)
  assert(!isPidAlive(0) && !isPidAlive(-5) && !isPidAlive(1.5) && !isPidAlive(Number.NaN), "invalid PIDs not alive");
  assert(isPidAlive(process.pid), "own pid is alive");
  const origKill = process.kill;
  try {
    process.kill = (() => {
      const e = new Error("eperm") as NodeJS.ErrnoException;
      e.code = "EPERM";
      throw e;
    }) as typeof process.kill;
    assert(isPidAlive(42), "EPERM means process exists (alive)");
    process.kill = (() => {
      const e = new Error("esrch") as NodeJS.ErrnoException;
      e.code = "ESRCH";
      throw e;
    }) as typeof process.kill;
    assert(!isPidAlive(42), "ESRCH means process dead");
  } finally {
    process.kill = origKill;
  }

  // 3. Paths, appendEvent rotation & error swallowing, lock acquire/ownership/reclaim/release, unlinkSocketIfOwned, daemonRpc
  await withTempDir("erga-dio-", async (home) => {
    await withEnv({ ERGA_HOME: home }, async () => {
      assert(daemonSocketPath(home).endsWith("/state/bridge.sock"), "daemonSocketPath");
      assert(daemonLockPath(home).endsWith("/state/daemon.lock"), "daemonLockPath");
      assert(eventLogPath(home).endsWith("/state/bridge.log"), "eventLogPath");
      assert(EVENT_LOG_MAX === 512 * 1024, "EVENT_LOG_MAX is 512KB");
      assert(daemonSocketPath() === daemonSocketPath(home), "default home uses ERGA_HOME");

      // appendEvent: writes JSON line, does NOT rotate below max, DOES rotate at >= max!
      const logP = eventLogPath(home);
      appendEvent(home, { ev: "first", n: 1 }, 10_000);
      assert(existsSync(logP) && !existsSync(`${logP}.1`), "below max does not rotate");
      const firstLine = JSON.parse(readFileSync(logP, "utf8").trim()) as { at: string; ev: string; n: number };
      assert(firstLine.ev === "first" && firstLine.n === 1 && !Number.isNaN(Date.parse(firstLine.at)), "appendEvent writes JSON line");
      const curSize = statSync(logP).size;
      appendEvent(home, { ev: "second", ok: true }, curSize); // exact size >= max triggers rotation!
      assert(existsSync(`${logP}.1`) && readFileSync(`${logP}.1`, "utf8").includes('"first"'), "exact max rotates to .1");
      assert(
        readFileSync(logP, "utf8").includes('"second"') && !readFileSync(logP, "utf8").includes('"first"'),
        "new log has second event"
      );
      // Best-effort catch when path cannot be created (home is a file)
      const fileHome = join(home, "not-a-dir");
      writeFileSync(fileHome, "x");
      appendEvent(fileHome, { ev: "ignored" });

      // readDaemonLock invalid cases
      const lockP = daemonLockPath(home);
      mkdirSync(dirname(lockP), { recursive: true });
      assert(readDaemonLock(home) === null, "missing lock returns null");
      for (const bad of [
        "{bad",
        JSON.stringify({ pid: 0, token: "t" }),
        JSON.stringify({ pid: 1.5, token: "t" }),
        JSON.stringify({ pid: 123, token: "" }),
        JSON.stringify({ pid: "123", token: "t" }),
      ]) {
        writeFileSync(lockP, bad);
        assert(readDaemonLock(home) === null, `invalid lock rejected: ${bad}`);
      }
      writeFileSync(lockP, JSON.stringify({ pid: 99999999, token: "tok-nostart" }));
      const parsedNoStart = readDaemonLock(home);
      assert(
        parsedNoStart?.pid === 99999999 && parsedNoStart.token === "tok-nostart" && parsedNoStart.startedAt === 0,
        "missing startedAt defaults to 0"
      );
      writeFileSync(lockP, JSON.stringify({ pid: 99999999, token: "tok-withstart", startedAt: 12345 }));
      assert(readDaemonLock(home)?.startedAt === 12345, "numeric startedAt preserved");

      // Stale lock (dead PID) + stale reclaim guard (dead PID) are reclaimed atomically!
      const reclaimP = join(dirname(lockP), ".daemon.lock.reclaim");
      writeFileSync(reclaimP, JSON.stringify({ pid: 99999998, token: "old-guard", startedAt: 1 }));
      const h1 = acquireDaemonLock(home);
      assert(h1 != null && h1.isOwned() && h1.pid === process.pid && h1.token.length > 0 && h1.startedAt > 0, "reclaimed stale lock");
      assert(!existsSync(reclaimP), "reclaim guard cleaned up");
      assert(!readdirSync(dirname(lockP)).some((f) => f.endsWith(".tmp")), "temp lock file cleaned up");
      assert(readDaemonLock(home)?.token === h1.token, "readDaemonLock sees acquired token");

      // Second acquire while live PID holds lock returns null without disturbing h1
      assert(acquireDaemonLock(home) === null && h1.isOwned(), "live lock blocks second acquire");

      // Normal release removes lock & second release returns false
      assert(h1.release() === true && !h1.isOwned() && !existsSync(lockP), "release removes owned lock");
      assert(h1.release() === false, "second release returns false");

      // Corrupt lock AND stale corrupt .daemon.lock.reclaim (>2s old) are reclaimed atomically
      writeFileSync(lockP, "{corrupt");
      writeFileSync(reclaimP, "{corrupt-guard");
      utimesSync(reclaimP, 1, 1);
      const h2 = acquireDaemonLock(home);
      assert(h2 != null && h2.isOwned() && !existsSync(reclaimP), "corrupt lock and stale corrupt reclaim guard reclaimed");

      // Replacing lock file (same content, new inode) -> isOwned() false & release() leaves new file intact!
      const origContent = readFileSync(lockP, "utf8");
      rmSync(lockP);
      writeFileSync(lockP, origContent);
      assert(!h2.isOwned() && h2.release() === false && existsSync(lockP), "replaced inode loses ownership and release does not unlink");
      rmSync(lockP);

      // Mutating lock file content in place (same inode, different token) -> isOwned() false!
      const h3 = acquireDaemonLock(home)!;
      assert(h3.isOwned(), "h3 owned");
      writeFileSync(lockP, JSON.stringify({ pid: process.pid, token: "other-token", startedAt: 1 }));
      assert(!h3.isOwned() && h3.release() === false && existsSync(lockP), "mutated token loses ownership");
      rmSync(lockP);

      // unlinkSocketIfOwned: matching identity vs replaced inode vs missing
      const sockP = daemonSocketPath(home);
      writeFileSync(sockP, "s1");
      const st1 = lstatSync(sockP);
      assert(unlinkSocketIfOwned(sockP, { dev: st1.dev, ino: st1.ino }) === true && !existsSync(sockP), "unlinks owned socket");
      assert(unlinkSocketIfOwned(sockP, { dev: st1.dev, ino: st1.ino }) === false, "missing socket returns false");
      writeFileSync(sockP, "s2");
      const st2 = lstatSync(sockP);
      assert(unlinkSocketIfOwned(sockP, { dev: st2.dev, ino: st2.ino + 999 }) === false && existsSync(sockP), "wrong ino keeps socket");
      rmSync(sockP);

      // daemonRpc: missing socket -> null without fetch; GET vs POST with unix & headers; error -> null
      let fetchCount = 0;
      await withFetchStub(
        (input, init) => {
          fetchCount++;
          const u = String(input);
          const unix = (init as (RequestInit & { unix?: string }) | undefined)?.unix;
          assert(unix === sockP, `expected unix=${sockP}, got ${unix}`);
          if (u === "http://localhost/status") {
            assert(init?.method === "GET" && init?.headers === undefined && init?.body === undefined, "GET daemonRpc shape");
            return Response.json({ ok: true, pid: 7 });
          }
          if (u === "http://localhost/open") {
            const h = new Headers(init?.headers);
            assert(
              init?.method === "POST" && h.get("content-type") === "application/json" && init?.body === '{"a":1}',
              "POST daemonRpc shape"
            );
            return Response.json({ ok: true, created: true });
          }
          return new Response("not-json", { status: 200 });
        },
        async () => {
          assert((await daemonRpc("/status", undefined, 500, home)) === null && fetchCount === 0, "missing sock skips fetch");
          writeFileSync(sockP, "");
          const rGet = await daemonRpc<{ ok: boolean; pid: number }>("/status", undefined, 500, home);
          assert(rGet?.ok === true && rGet.pid === 7, "GET daemonRpc parses JSON");
          const rPost = await daemonRpc<{ ok: boolean; created: boolean }>("/open", { a: 1 }, 500, home);
          assert(rPost?.ok === true && rPost.created === true, "POST daemonRpc sends JSON body");
          assert((await daemonRpc("/badjson", undefined, 500, home)) === null, "bad JSON daemonRpc returns null");
          rmSync(sockP);
        }
      );

      // 4. parseDocumentRef & resolveDocument
      const u1 = parseDocumentRef("  https://Host.Example.com/ada/doc///  ");
      assert(u1.origin === "https://host.example.com" && u1.ref === "/ada/doc", `parseDocumentRef URL: ${JSON.stringify(u1)}`);
      const uRoot = parseDocumentRef("http://host.example.com///");
      assert(uRoot.origin === "http://host.example.com" && uRoot.ref === "/", "parseDocumentRef root slash");
      const uRel = parseDocumentRef("  /d/abc  ", "https://fallback.example.com/");
      assert(uRel.origin === "https://fallback.example.com" && uRel.ref === "/d/abc", "parseDocumentRef relative");

      const origin = "https://docs.example.com";
      saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok-res", expiresAt: Date.now() + 3_600_000 });
      const fetchedUrls: string[] = [];
      let listDocs: { id: string; address: string; title: string }[] | undefined = [];
      let listStatus = 200;
      await withFetchStub(
        (input, init) => {
          const url = String(input);
          fetchedUrls.push(url);
          if (url.endsWith("/d/id1/api/doc")) {
            return Response.json({ docName: { id: "id1", owner: "ada", slug: "notes", title: "My Notes", starterTemplate: "slides" } });
          }
          if (url.endsWith("/d/no-meta-id/api/doc")) {
            return Response.json({ docName: {} });
          }
          if (url.endsWith("/bob/spec/api/doc")) {
            return Response.json({ docName: { id: "id-spec" }, dir: "bob-dir" });
          }
          if (url.endsWith("/d/bare1/api/doc")) {
            return Response.json({ docName: {} });
          }
          if (url.endsWith("/no-id/slug/api/doc")) {
            return Response.json({ docName: {} }); // ok=true but id="" -> falls through to list_documents!
          }
          if (url.endsWith("/api/tools/list_documents")) {
            const h = new Headers(init?.headers);
            assert(
              init?.method === "POST" && h.get("content-type") === "application/json" && init.body === '{"limit":100}',
              "list_documents POST headers & body"
            );
            return Response.json({ ok: true, result: listDocs === undefined ? {} : { documents: listDocs } }, { status: listStatus });
          }
          return new Response("missing", { status: 404 });
        },
        async () => {
          const r1 = await resolveDocument(origin, "Erga Bridge", "/d/id1", { interactive: false });
          assert(
            r1.id === "id1" && r1.owner === "ada" && r1.slug === "notes" && r1.title === "My Notes" && r1.starterTemplate === "slides",
            "resolve /d/<id> including starterTemplate"
          );
          const rNoMeta = await resolveDocument(origin, "Erga Bridge", "/d/no-meta-id", { interactive: false });
          assert(rNoMeta.id === "no-meta-id", "resolve /d/<id> falls back to parts[1] when docName.id absent");
          const r2 = await resolveDocument(origin, "Erga Bridge", "///bob/spec///", { interactive: false });
          assert(
            r2.id === "id-spec" && r2.owner === "bob-dir" && r2.slug === "spec" && r2.title === "spec",
            "resolve owner/slug fallbacks"
          );
          const r3 = await resolveDocument(origin, "Erga Bridge", "bare1", { interactive: false });
          assert(r3.id === "bare1" && r3.owner === "bare1" && r3.slug === "bare1" && r3.title === "bare1", "resolve bare id");

          listDocs = [
            { id: "fb1", address: "/ada/alpha", title: "Alpha" },
            { id: "fb2", address: "/no-id/slug", title: "" },
          ];
          const rFbId = await resolveDocument(origin, "Erga Bridge", "/d/fb1", { interactive: false });
          assert(rFbId.id === "fb1" && rFbId.owner === "ada" && rFbId.slug === "alpha" && rFbId.title === "Alpha", "fallback by /d/<id>");
          const rFbBare = await resolveDocument(origin, "Erga Bridge", "fb1", { interactive: false });
          assert(rFbBare.id === "fb1", "fallback by bare id (kills parts[0]=='d' || parts[1])");
          const rFbAddr = await resolveDocument(origin, "Erga Bridge", "/ADA/ALPHA", { interactive: false });
          assert(rFbAddr.id === "fb1", "fallback case-insensitive address");
          const rFbSub = await resolveDocument(origin, "Erga Bridge", "/ada/alpha/sub/page", { interactive: false });
          assert(rFbSub.id === "fb1", "fallback subpath prefix");
          const rFbNoId = await resolveDocument(origin, "Erga Bridge", "/no-id/slug", { interactive: false });
          assert(rFbNoId.id === "fb2" && rFbNoId.title === "slug", "fallback when /api/doc omits id & empty title defaults to slug");

          // Non-OK list_documents (status 500 with matching JSON body) MUST NOT resolve (kills L346!)
          listStatus = 500;
          let err500 = "";
          try {
            await resolveDocument(origin, "Erga Bridge", "/d/fb1", { interactive: false });
          } catch (e) {
            err500 = e instanceof Error ? e.message : String(e);
          }
          assert(err500.includes('Could not find Erga document "/d/fb1"'), "non-OK list_documents rejected");
          listStatus = 200;

          // Missing result.documents array falls back to [] cleanly (kills L351!)
          listDocs = undefined;
          let notFoundErr = "";
          try {
            await resolveDocument(origin, "Erga Bridge", "/missing/doc", { interactive: false });
          } catch (e) {
            notFoundErr = e instanceof Error ? e.message : String(e);
          }
          assert(
            notFoundErr === 'Could not find Erga document "/missing/doc" on https://docs.example.com (status 404).',
            `unexpected notFoundErr: ${notFoundErr}`
          );
        }
      );

      // 5. copyIntoManaged: same-dir no-op, nested files, ignored dirs/files/symlinks skipped
      const src = join(home, "src");
      const dst = join(home, "dst");
      mkdirSync(join(src, "sub", "deep"), { recursive: true });
      mkdirSync(join(src, ".git"), { recursive: true });
      mkdirSync(join(src, "node_modules"), { recursive: true });
      mkdirSync(join(src, ".erga"), { recursive: true });
      writeFileSync(join(src, "root.md"), "root");
      writeFileSync(join(src, "sub", "deep", "leaf.txt"), "leaf");
      writeFileSync(join(src, ".git", "HEAD"), "ref");
      writeFileSync(join(src, "node_modules", "pkg.js"), "pkg");
      writeFileSync(join(src, ".erga", "x"), "x");
      writeFileSync(join(src, ".DS_Store"), "ds");
      writeFileSync(join(src, ".env"), "SECRET=1");
      symlinkSync(join(src, "root.md"), join(src, "sym.md"));
      const missingSame = join(home, "nonexistent-same");
      await copyIntoManaged(missingSame, missingSame); // same-dir short-circuit before readdir (kills L365!)
      await copyIntoManaged(src, dst);
      assert(
        readFileSync(join(dst, "root.md"), "utf8") === "root" &&
          readFileSync(join(dst, "sub", "deep", "leaf.txt"), "utf8") === "leaf" &&
          !existsSync(join(dst, ".git")) &&
          !existsSync(join(dst, "node_modules")) &&
          !existsSync(join(dst, ".erga")) &&
          !existsSync(join(dst, ".DS_Store")) &&
          !existsSync(join(dst, ".env")) &&
          !existsSync(join(dst, "sym.md")),
        "copyIntoManaged copies nested files and skips ignored artifacts & symlinks"
      );

      // 6. cwdUsers (verifies exact lsof argv/opts and stdout parsing: exact root, subpath, sibling prefix trap, non-'n' line, other path)
      const realSrc = statSync(src) ? await import("node:fs/promises").then((m) => m.realpath(src)) : src;
      const spawnedLsof: { cmd: string[]; opts: { stdin?: string; stderr?: string } }[] = [];
      await withSpawnStub(
        ((cmd: string[], opts: { stdin?: string; stderr?: string }) => {
          spawnedLsof.push({ cmd: [...cmd], opts });
          return {
            stdout: new ReadableStream({
              start(c) {
                c.enqueue(
                  new TextEncoder().encode(
                    `p101\nn${realSrc}\np202\nn${realSrc}/sub\np303\nn${realSrc}2\np404\nx${realSrc}\np505\nn/elsewhere\n`
                  )
                );
                c.close();
              },
            }),
          };
        }) as unknown as typeof Bun.spawn,
        async () => {
          const pids = await cwdUsers(src);
          assert(
            Array.isArray(pids) &&
              pids.length === 2 &&
              pids[0] === 101 &&
              pids[1] === 202 &&
              spawnedLsof[0]!.cmd[0]!.endsWith("lsof") &&
              JSON.stringify(spawnedLsof[0]!.cmd.slice(1)) === JSON.stringify(["-a", "-d", "cwd", "-Fpn"]) &&
              spawnedLsof[0]!.opts.stdin === "ignore" &&
              spawnedLsof[0]!.opts.stderr === "ignore",
            `cwdUsers exact argv + subdir parsing, got ${JSON.stringify({ pids, spawnedLsof })}`
          );
        }
      );

      // 7. moveToTrash: full rename + collision suffix (-1, -2) AND partial move with `stay` files removing empty dirs!
      const trashBase = join(home, "trash-item");
      const m1 = join(home, "mv1");
      mkdirSync(m1, { recursive: true });
      writeFileSync(join(m1, "a.txt"), "1");
      const d1 = await moveToTrash(m1, trashBase, []);
      assert(d1 === trashBase && !existsSync(m1) && readFileSync(join(d1, "a.txt"), "utf8") === "1", "full moveToTrash");

      const m2 = join(home, "mv2");
      mkdirSync(m2, { recursive: true });
      writeFileSync(join(m2, "b.txt"), "2");
      const d2 = await moveToTrash(m2, trashBase, []);
      assert(d2 === `${trashBase}-1` && !existsSync(m2) && existsSync(join(d2, "b.txt")), "moveToTrash collision -1");

      const m3 = join(home, "mv3");
      mkdirSync(join(m3, "keepdir", "inner"), { recursive: true });
      mkdirSync(join(m3, "emptydir"), { recursive: true });
      writeFileSync(join(m3, "stay.md"), "stay");
      writeFileSync(join(m3, "go.md"), "go");
      writeFileSync(join(m3, "keepdir", "inner", "kept.md"), "k");
      writeFileSync(join(m3, "keepdir", "moved.md"), "m");
      writeFileSync(join(m3, "emptydir", "moved2.md"), "m2");
      const d3 = await moveToTrash(m3, trashBase, ["stay.md", "keepdir/inner/kept.md"]);
      assert(
        d3 === `${trashBase}-2` &&
          existsSync(join(m3, "stay.md")) &&
          existsSync(join(m3, "keepdir", "inner", "kept.md")) &&
          !existsSync(join(m3, "go.md")) &&
          !existsSync(join(m3, "keepdir", "moved.md")) &&
          !existsSync(join(m3, "emptydir")) &&
          readFileSync(join(d3, "go.md"), "utf8") === "go" &&
          readFileSync(join(d3, "keepdir", "moved.md"), "utf8") === "m" &&
          readFileSync(join(d3, "emptydir", "moved2.md"), "utf8") === "m2",
        "partial moveToTrash moves non-stay files, keeps nested stay dirs, and removes emptied subdirs"
      );

      // 7b. Disk guides (parent + per-mount + user AGENTS.md protection) & clean removeMountedFolder stripping bridge guides before trash
      writeParentDiskGuides(home);
      const pAgents = readFileSync(join(home, "docs", "AGENTS.md"), "utf8");
      const pClaude = readFileSync(join(home, "docs", "CLAUDE.md"), "utf8");
      assert(
        pAgents === pClaude &&
          pAgents.includes(BRIDGE_GENERATED_MARKER) &&
          pAgents.includes("# Erga documents") &&
          pAgents.includes("# Erga synced documents (erga-bridge)"),
        "writeParentDiskGuides writes matching parent AGENTS.md and CLAUDE.md"
      );
      const userDocDir = join(home, "docs", "erga.example.com", "ada", "custom");
      mkdirSync(userDocDir, { recursive: true });
      writeFileSync(join(userDocDir, "AGENTS.md"), "# User's own rules\n");
      writeMountDiskGuides(
        { title: "Deck", url: "https://erga.example.com/ada/custom", dir: userDocDir, template: "slides" },
        '<script type="module" src="/erga/deck/slides.js"></script>'
      );
      assert(
        readFileSync(join(userDocDir, "AGENTS.md"), "utf8") === "# User's own rules\n" &&
          readFileSync(join(userDocDir, ".erga", "AGENTS.md"), "utf8").includes("# Template: Slides") &&
          readFileSync(join(userDocDir, ".claude", "CLAUDE.md"), "utf8").includes("# Erga text editor"),
        "writeMountDiskGuides protects user AGENTS.md and falls back to .erga/AGENTS.md"
      );
      removeMountDiskGuides(userDocDir);
      assert(
        readFileSync(join(userDocDir, "AGENTS.md"), "utf8") === "# User's own rules\n" &&
          !existsSync(join(userDocDir, ".erga")) &&
          !existsSync(join(userDocDir, ".claude")),
        "removeMountDiskGuides cleans bridge guides and empty dirs while preserving user AGENTS.md"
      );

      const cleanDocDir = join(home, "docs", "erga.example.com", "ada", "clean");
      const cleanBase = join(home, "state", "bases", "clean");
      mkdirSync(cleanDocDir, { recursive: true });
      mkdirSync(cleanBase, { recursive: true });
      writeFileSync(join(cleanDocDir, "index.html"), "<h1>Clean</h1>");
      writeMountDiskGuides(
        { title: "Clean", url: "https://erga.example.com/ada/clean", dir: cleanDocDir, template: "page" },
        "<h1>Clean</h1>"
      );
      await withSpawnStub(
        (() => ({
          stdout: new ReadableStream({ start: (c) => c.close() }),
          exited: Promise.resolve(0),
        })) as unknown as typeof Bun.spawn,
        async () => {
          const removed = await removeMountedFolder(home, { dir: cleanDocDir, base: cleanBase }, [], false, "20260101-000000");
          assert(
            removed.ok &&
              !!removed.trash &&
              readdirSync(removed.trash).sort().join(",") === "index.html" &&
              !existsSync(cleanDocDir) &&
              !existsSync(cleanBase),
            "clean removeMountedFolder strips bridge guides before moving folder to trash"
          );
        }
      );

      // 8. attachmentFileName & saveAttachmentsToDisk
      assert(attachmentFileName("photo.PNG", "image", "image/png", 0) === "photo.png", "matching image ext preserved");
      assert(attachmentFileName("photo.jpeg", "image", "image/jpeg", 0) === "photo.jpeg", "matching jpeg ext kept over jpg (kills L489!)");
      assert(attachmentFileName("png", "image", "image/png", 0) === "png.png", "no-dot name matching ext name appends .png (kills L486!)");
      assert(attachmentFileName("photo.jpg", "image", "image/png", 0) === "photo.png", "mismatched image ext replaced");
      assert(attachmentFileName("photo.txt", "image", "image/jpeg", 0) === "photo.txt.jpg", "non-image ext keeps stem & adds jpg");
      assert(attachmentFileName("anim", "image", "image/gif", 0) === "anim.gif", "gif ext added");
      assert(attachmentFileName("pic", "image", "image/webp", 0) === "pic.webp", "webp ext added");
      assert(attachmentFileName("raw.bmp", "image", "image/bmp", 0) === "raw.bmp", "unknown image mime kept");
      assert(attachmentFileName("...", "image", "image/png", 2) === "file-2.png", "all-dot name falls back to file-index");
      assert(attachmentFileName("a b.txt", "text", "text/plain", 0) === "a_b.txt", "spaces replaced with underscore (kills L478!)");
      assert(attachmentFileName("..a..b..", "text", "text/plain", 0) === "a.b.", "dots collapsed & leading stripped");
      const longImg = attachmentFileName(`${"a".repeat(100)}.png`, "image", "image/png", 0);
      assert(longImg.length === 80 && longImg.endsWith(".png"), `long image bounded to 80: ${longImg.length}`);
      const exact12Ext = attachmentFileName(`${"b".repeat(80)}.12345678901`, "text", "text/plain", 0);
      assert(
        exact12Ext.length === 80 && exact12Ext.endsWith(".12345678901"),
        `exact 12-char ext preserved (kills L494 <=12): ${exact12Ext}`
      );
      const longExtTxt = attachmentFileName(`${"c".repeat(80)}.verylongextension`, "text", "text/plain", 0);
      assert(longExtTxt.length === 80 && !longExtTxt.endsWith(".verylongextension"), "long ext sliced to 80");

      const attCwd = join(home, "att-cwd");
      mkdirSync(attCwd, { recursive: true });
      assert(
        saveAttachmentsToDisk(attCwd, undefined).length === 0 && !existsSync(join(attCwd, ".erga-attachments")),
        "undefined attachments no-op"
      );
      assert(saveAttachmentsToDisk(attCwd, []).length === 0 && !existsSync(join(attCwd, ".erga-attachments")), "empty attachments no-op");

      const origNow = Date.now;
      Date.now = () => 1700000000000;
      try {
        const staged1 = saveAttachmentsToDisk(attCwd, [
          { name: "note.txt", kind: "text", mimeType: "text/plain", data: "hello text", size: 10 },
          { name: "img.jpg", kind: "image", mimeType: "image/png", data: Buffer.from([1, 2, 3, 4]).toString("base64"), size: 4 },
          { name: "empty.png", kind: "image", mimeType: "image/png", data: "", size: 0 },
        ]);
        const staged2 = saveAttachmentsToDisk(attCwd, [
          { name: "note.txt", kind: "text", mimeType: "text/plain", data: "second text", size: 11 },
        ]);
        // Pre-existing .gitignore must NOT be overwritten (kills L511!)
        writeFileSync(join(attCwd, ".erga-attachments", ".gitignore"), "custom-ignore\n");
        saveAttachmentsToDisk(attCwd, [{ name: "n3.txt", kind: "text", mimeType: "text/plain", data: "third", size: 5 }]);
        assert(
          readFileSync(join(attCwd, ".erga-attachments", ".gitignore"), "utf8") === "custom-ignore\n" &&
            staged1.length === 3 &&
            staged1[0]!.kind === "text" &&
            staged1[0]!.path != null &&
            readFileSync(staged1[0]!.path, "utf8") === "hello text" &&
            staged1[1]!.kind === "image" &&
            staged1[1]!.path!.endsWith("img.png") &&
            Buffer.from(readFileSync(staged1[1]!.path!)).equals(Buffer.from([1, 2, 3, 4])) &&
            staged1[2]!.kind === "image" &&
            staged1[2]!.path === undefined &&
            staged2[0]!.path !== staged1[0]!.path &&
            staged2[0]!.path!.includes("-0-1-note.txt") &&
            readFileSync(staged2[0]!.path!, "utf8") === "second text",
          "saveAttachmentsToDisk creates .gitignore, stages text/image with exact kind, skips empty image, avoids collision"
        );
      } finally {
        Date.now = origNow;
      }

      // 9. cli.ts installedCommand & selfCommand edge cases (partial install -> null, versions/ vs other/ script)
      const cliHome = join(home, "cli-home");
      mkdirSync(join(cliHome, "bridge", "current"), { recursive: true });
      writeFileSync(join(cliHome, "bridge", "erga-bridge"), "#!/bin/sh\n");
      assert(installedCommand(cliHome) === null, "launcher + empty current/ dir (no bridge.js) returns null (kills cli L62!)");
      rmSync(join(cliHome, "bridge", "erga-bridge"));
      writeFileSync(join(cliHome, "bridge", "current", "bridge.js"), "// ok\n");
      assert(installedCommand(cliHome) === null, "current/bridge.js without launcher returns null");

      const verScript = join(cliHome, "bridge", "versions", "1.0.0", "bridge.js");
      const otherScript = join(cliHome, "bridge", "other", "bridge.js");
      mkdirSync(dirname(verScript), { recursive: true });
      mkdirSync(dirname(otherScript), { recursive: true });
      writeFileSync(verScript, "// v1\n");
      writeFileSync(otherScript, "// other\n");
      const origArgv1 = process.argv[1];
      try {
        process.argv[1] = verScript;
        // Without launcher -> falls back to execPath + verScript
        const selfNoInst = selfCommand(cliHome);
        assert(selfNoInst.command === process.execPath && selfNoInst.prefix[0] === verScript, "selfCommand falls back when not installed");
        // With launcher -> inside versions/ returns installedCommand launcher; outside versions/ returns execPath!
        writeFileSync(join(cliHome, "bridge", "erga-bridge"), "#!/bin/sh\n");
        const selfInst = selfCommand(cliHome);
        assert(
          selfInst.command === join(cliHome, "bridge", "erga-bridge") && selfInst.prefix.length === 0,
          "selfCommand uses launcher inside versions/"
        );
        process.argv[1] = otherScript;
        const selfOther = selfCommand(cliHome);
        assert(
          selfOther.command === process.execPath && selfOther.prefix[0] === otherScript,
          "selfCommand outside versions/ skips launcher (kills cli L68!)"
        );
      } finally {
        process.argv[1] = origArgv1;
      }
    });
  });
}
