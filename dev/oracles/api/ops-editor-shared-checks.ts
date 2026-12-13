// Deep behavioral checks for server/operations/{editor,shared}.ts wired into ops-docs-files-laws.ts.

import * as Effect from "effect/Effect";
import { EDITOR_OPERATIONS } from "../../../server/operations/editor.ts";
import { OperationError, runOperation, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { copyShared, grepShared, lsShared, readShared, sharedTool } from "../../../server/operations/shared.ts";
import { SHARED_DOCUMENT } from "../../../server/pages/index.ts";
import { DocumentBehind } from "../../../server/platform.ts";
import { MANIFEST, ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

const edOp = (name: string): Operation => {
  const found = EDITOR_OPERATIONS.find((o) => o.name === name);
  if (!found) throw new Error(`missing editor op ${name}`);
  return found;
};

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function safe(
  fn: () => Promise<unknown>
): Promise<{ ok: true; value: unknown } | { ok: false; status: number | null; message: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof OperationError) return { ok: false, status: err.status, message: err.message };
    return { ok: false, status: null, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function runEditorDeepChecks(): Promise<void> {
  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc1 = (await s.dir.add({ id: "ed111111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
    const doc2 = (await s.dir.add({ id: "ed222222", owner: "bob", title: "Two", slug: "two", created: 2000 })).doc;
    await s.platform.docs.create(
      doc1,
      {
        "index.html": "<!doctype html><html><head></head><body><h1>One</h1></body></html>",
        "dir/sub.html": "<h1>Sub</h1>",
        "dir/style.css": "body{}",
      },
      "index.html",
      { expires: null }
    );
    await s.platform.docs.create(doc2, { "index.html": "<h1>Two</h1>", "dest/existing.txt": "old" }, "index.html", { expires: null });
    await Effect.runPromise(s.dir.share({ login: "ada", admin: true }, doc1.id, "bob", "viewer"));
    await Effect.runPromise(s.dir.share({ login: "bob" }, doc2.id, "ada", "editor"));

    const ada: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const bob: Caller = { dir: s.dir, who: { login: "bob" }, name: "Bob", origin: ROOT, platform: s.platform };

    // 1. ls: origin toggle, "./" & "///" paths, glob="" returns all, page address vs file metadata vs folder metadata, tree/list null -> 404, viewer does not query publishing/access
    const lsFull = (await runOperation(edOp("ls"), { document: doc1.id, path: "./", glob: "" }, ada)) as {
      url?: string;
      entries: { path: string; type: string; address?: string; kind?: string; mime?: string; size?: number }[];
    };
    assert(lsFull.url === `${ROOT}/ada/one`, "ls includes url with origin");
    const eIdx = lsFull.entries.find((e) => e.path === "index.html")!;
    const eSub = lsFull.entries.find((e) => e.path === "dir/sub.html")!;
    const eCss = lsFull.entries.find((e) => e.path === "dir/style.css")!;
    const eDir = lsFull.entries.find((e) => e.path === "dir");
    assert(eIdx.address === "/ada/one" && eSub.address === "/ada/one/dir/sub", "ls page addresses exact");
    assert(!("address" in eCss) && eCss.mime != null && typeof eCss.size === "number", "ls non-page has mime/size, no address");
    if (eDir) assert(!("address" in eDir) && !("size" in eDir), "ls folder omits address & size");

    const lsNoOrig = (await runOperation(edOp("ls"), { document: doc1.id, path: "///" }, { ...ada, origin: undefined })) as {
      url?: string;
      entries: unknown[];
    };
    assert(!("url" in lsNoOrig) && lsNoOrig.entries.length === lsFull.entries.length, "ls omits url without origin & /// is root");

    // ls path subdir & glob filtering
    const lsSub = (await runOperation(edOp("ls"), { document: doc1.id, path: " /dir/ " }, ada)) as { entries: { path: string }[] };
    assert(lsSub.entries.length === 2 && lsSub.entries.every((e) => e.path.startsWith("dir/")), "ls subdir filters strictly to dir/");
    const lsGlob = (await runOperation(edOp("ls"), { document: doc1.id, path: "dir", glob: "*.css" }, ada)) as {
      entries: { path: string }[];
    };
    assert(lsGlob.entries.length === 1 && lsGlob.entries[0]!.path === "dir/style.css", "ls subdir + glob filter");

    // Viewer ls must NOT call platform.site or pageLlm (publishingOf / viewersOf skipped!)
    let siteCalls = 0;
    let llmCalls = 0;
    const viewerPlat = {
      ...s.platform,
      site: (d: string) => {
        siteCalls++;
        return s.platform.site(d);
      },
    } as unknown as Caller["platform"];
    const viewerDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      pageLlm: {
        setting: async () => {
          llmCalls++;
          return { on: false, model: null, who: "signed-in" };
        },
      },
    });
    const lsBob = (await runOperation(edOp("ls"), { document: doc1.id }, { ...bob, dir: viewerDir, platform: viewerPlat })) as Record<
      string,
      unknown
    >;
    assert(lsBob.canEdit === false && siteCalls === 0 && llmCalls === 0, "viewer ls skips publishingOf & viewersOf");

    // tree null or list null -> 404
    const noTree = await safe(() =>
      runOperation(
        edOp("ls"),
        { document: doc1.id },
        { ...ada, platform: { ...s.platform, docs: { ...s.platform.docs, tree: async () => null } } as unknown as Caller["platform"] }
      )
    );
    const noList = await safe(() =>
      runOperation(
        edOp("ls"),
        { document: doc1.id },
        { ...ada, platform: { ...s.platform, docs: { ...s.platform.docs, files: async () => null } } as unknown as Caller["platform"] }
      )
    );
    assert(
      !noTree.ok && noTree.status === 404 && noTree.message === "There's no such document." && !noList.ok && noList.status === 404,
      "ls null tree/list -> 404 exact"
    );

    // 2. rename_document: exact empty 400, slug only, name fallback/explicit, patch keys, !r.ok -> 409, forgetAddress called ONLY when address changes!
    const renEmpty = await safe(() => runOperation(edOp("rename_document"), { document: doc1.id }, ada));
    assert(!renEmpty.ok && renEmpty.message === "Give a title, a slug, or both.", "rename empty exact 400");

    const deletedUrls: string[] = [];
    const seenPerson: string[] = [];
    const seenPatches: Record<string, unknown>[] = [];
    const trackRenamePlat = {
      ...s.platform,
      edge: {
        ...s.platform.edge,
        cache: {
          match: async () => undefined,
          put: async () => {},
          delete: async (req: Request | string) => {
            deletedUrls.push(typeof req === "string" ? req : req.url);
            return true;
          },
        },
      },
      docs: {
        ...s.platform.docs,
        rename: async (d: typeof doc1, person: { id: string; name: string }, patch: { title?: string; slug?: string }) => {
          seenPerson.push(person.name);
          seenPatches.push({ ...patch });
          return s.platform.docs.rename(d, person, patch);
        },
      },
    } as unknown as Caller["platform"];
    // Slug change: address changes (/ada/one -> /ada/renamed-slug) -> calls forgetAddress for new address
    deletedUrls.length = 0;
    const renSlug = (await runOperation(
      edOp("rename_document"),
      { document: doc1.id, slug: "renamed-slug" },
      { ...ada, name: undefined, platform: trackRenamePlat }
    )) as { slug: string; address: string };
    assert(
      renSlug.slug === "renamed-slug" &&
        seenPerson[0] === "ada" &&
        !("title" in seenPatches[0]!) &&
        seenPatches[0]!.slug === "renamed-slug",
      "rename slug only & personOf name fallback"
    );
    const slugChangedNewDeletes = deletedUrls.filter((u) => u.includes("renamed-slug")).length;
    assert(slugChangedNewDeletes > 0, "rename calls forgetAddress when address changed");

    // Title-only change when slugSet is already true: address unchanged -> skips extra forgetAddress call
    deletedUrls.length = 0;
    const renSameAddr = (await runOperation(
      edOp("rename_document"),
      { document: doc1.id, title: "Updated Title" },
      { ...ada, name: "Ada Real", platform: trackRenamePlat }
    )) as { address: string };
    assert(
      renSameAddr.address === "/ada/renamed-slug" &&
        seenPerson.at(-1) === "Ada Real" &&
        !("slug" in seenPatches.at(-1)!) &&
        seenPatches.at(-1)!.title === "Updated Title",
      "rename title keeps explicit slug, forwards caller.name & omits slug"
    );
    const sameAddrDeletes = deletedUrls.filter((u) => u.includes("renamed-slug")).length;
    assert(sameAddrDeletes === slugChangedNewDeletes, "rename same address only calls forgetDecisions, not extra forgetAddress");

    // docs.rename returns !ok -> 409
    const renFail = await safe(() =>
      runOperation(
        edOp("rename_document"),
        { document: doc1.id, title: "X" },
        {
          ...ada,
          platform: {
            ...s.platform,
            docs: { ...s.platform.docs, rename: async () => ({ ok: false as const, error: "taken" }) },
          } as unknown as Caller["platform"],
        }
      )
    );
    assert(!renFail.ok && renFail.status === 409 && renFail.message === "taken", "rename !ok -> 409");

    // 3. new, rm, mv (same doc whitespace to_document, same doc explicit to_document error, cross-doc folder move deletes folder, refused/unapplied skips src delete), cp (viewer open-only cross-doc cp, ".", "./", existing folder target, self copy, snapshot null, missing from)
    const newPage = (await runOperation(edOp("new"), { document: doc1.id, path: "extra.html" }, ada)) as {
      document: { id: string };
      entries: { path: string }[];
    };
    assert(newPage.document.id === doc1.id && newPage.entries.some((e) => e.path === "extra.html"), "new page returns document & entries");
    const newEmpty = await safe(() => runOperation(edOp("new"), { document: doc1.id }, ada));
    assert(!newEmpty.ok && newEmpty.status === 400, "new missing path fails cleanly");

    // Same-doc mv with whitespace to_document uses treeOp("move")
    const mvSame = (await runOperation(
      edOp("mv"),
      { document: doc1.id, from: "extra.html", to: "extra2.html", to_document: "   " },
      ada
    )) as {
      entries: { path: string }[];
    };
    assert(
      mvSame.entries.some((e) => e.path === "extra2.html"),
      "mv whitespace to_document uses treeOp"
    );

    // Same-doc mv with explicit to_document === doc1.id succeeds and forwards treeOp error
    const mvSameExplicit = (await runOperation(
      edOp("mv"),
      { document: doc1.id, from: "extra2.html", to: "extra3.html", to_document: doc1.id },
      ada
    )) as { entries: { path: string }[] };
    assert(
      mvSameExplicit.entries.some((e) => e.path === "extra3.html"),
      "mv same to_document succeeds"
    );
    const mvSameErr = await safe(() =>
      runOperation(edOp("mv"), { document: doc1.id, from: "missing.html", to: "x.html", to_document: doc1.id }, ada)
    );
    assert(!mvSameErr.ok && mvSameErr.status === 404, "mv same to_document forwards treeOp !ok");

    // Same-doc mv with NO to_document uses treeOp("move") & handles missing from/to cleanly
    const mvOmitToDoc = (await runOperation(edOp("mv"), { document: doc1.id, from: "extra3.html", to: "extra4.html" }, ada)) as {
      entries: { path: string }[];
      from?: unknown;
    };
    assert(mvOmitToDoc.entries.some((e) => e.path === "extra4.html") && !("from" in mvOmitToDoc), "mv without to_document uses treeOp");
    const mvMissingArgs = await safe(() => runOperation(edOp("mv"), { document: doc1.id }, ada));
    assert(!mvMissingArgs.ok && mvMissingArgs.status === 400, "mv missing from/to fails cleanly");

    // Same-doc cp into existing folder ("dir"), trailing-slash dir ("sub/"), and missing from/to
    const cpSameFolder = (await runOperation(edOp("cp"), { document: doc1.id, from: "extra4.html", to: "dir" }, ada)) as {
      written: string[];
      refused?: unknown;
    };
    assert(
      cpSameFolder.written.includes("dir/extra4.html") && !("refused" in cpSameFolder),
      "same-doc cp into existing folder & omits refused when clean"
    );
    const cpTrailSlash = (await runOperation(edOp("cp"), { document: doc1.id, from: "extra4.html", to: "nested/" }, ada)) as {
      written: string[];
    };
    assert(cpTrailSlash.written.includes("nested/extra4.html"), "same-doc cp trailing slash places inside folder");
    const cpMissArgs = await safe(() => runOperation(edOp("cp"), { document: doc1.id }, ada));
    assert(!cpMissArgs.ok && cpMissArgs.status === 400, "cp missing from/to -> 400");
    // A path that leaves the document is refused in its own words, wherever one is given: never as a server fault
    // (ls: ops-docs-files-laws.ts, ls_dotdot_400).
    for (const [op, args] of [
      ["cp", { document: SHARED_DOCUMENT, from: "..", to_document: doc1.id }],
      ["set_head", { document: doc1.id, path: "..", title: "T" }],
    ] as const) {
      const bad = await safe(() => runOperation(edOp(op), args, ada));
      assert(!bad.ok && bad.status === 400 && bad.message.includes("isn't a path inside"), `${op} of ".." -> 400: ${JSON.stringify(bad)}`);
    }

    // Viewer (bob) CAN cp from doc1 (where bob is viewer, "open" only) into doc2 (where bob is owner, "edit")!
    const cpViewer = (await runOperation(edOp("cp"), { document: doc1.id, from: ".", to: "dest", to_document: doc2.id }, bob)) as {
      written: string[];
      replaced: string[];
      removed?: unknown;
    };
    assert(cpViewer.written.includes("dest/index.html") && !("removed" in cpViewer), "viewer cross-doc cp '.' into existing folder 'dest'");
    // Viewer CANNOT cross-doc mv from doc1 (requires edit on src!)
    const mvViewer = await safe(() =>
      runOperation(edOp("mv"), { document: doc1.id, from: "dir/style.css", to: "s.css", to_document: doc2.id }, bob)
    );
    assert(!mvViewer.ok && mvViewer.status === 403, "viewer cannot cross-doc mv");
    // Nor cp INTO doc1 from his own doc2: the destination asks the right to edit.
    const cpIntoViewed = await safe(() =>
      runOperation(edOp("cp"), { document: doc2.id, from: "index.html", to: "bobs.html", to_document: doc1.id }, bob)
    );
    assert(!cpIntoViewed.ok && cpIntoViewed.status === 403, "viewer cannot cp into the document");

    // cp "./" into "./" across docs & cp replacing existing file populates replaced[]
    const cpDot = (await runOperation(edOp("cp"), { document: doc1.id, from: "./", to: "./", to_document: doc2.id }, ada)) as {
      written: string[];
      replaced: string[];
    };
    assert(cpDot.written.includes("index.html") && cpDot.replaced.includes("index.html"), "cp ./ into ./ replaces index.html");

    // Same-doc cp of "." or folder into itself -> 400
    const cpDotSelf = await safe(() => runOperation(edOp("cp"), { document: doc1.id, from: ".", to: "sub/" }, ada));
    const cpIntoSelf = await safe(() => runOperation(edOp("cp"), { document: doc1.id, from: "dir", to: "dir/nested" }, ada));
    assert(!cpDotSelf.ok && cpDotSelf.status === 400 && !cpIntoSelf.ok && cpIntoSelf.status === 400, "cp . or folder into itself -> 400");

    // cp snapshot null -> 404 & missing source file -> 404
    const cpNoSnap = await safe(() =>
      runOperation(
        edOp("cp"),
        { document: doc1.id, from: "index.html", to: "x.html" },
        { ...ada, platform: { ...s.platform, docs: { ...s.platform.docs, snapshot: async () => null } } as unknown as Caller["platform"] }
      )
    );
    const cpNoFile = await safe(() => runOperation(edOp("cp"), { document: doc1.id, from: "nope.html", to: "x.html" }, ada));
    assert(
      !cpNoSnap.ok &&
        cpNoSnap.status === 404 &&
        cpNoSnap.message === "There's no such document." &&
        !cpNoFile.ok &&
        cpNoFile.status === 404,
      "cp null snap exact / missing file -> 404"
    );

    // Cross-doc cp of folder does NOT delete src folder; cross-doc mv of single file does NOT call treeOp("delete"); cross-doc mv of folder DOES!
    const treeOps: unknown[] = [];
    const mvTrackPlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        treeOp: async (d: typeof doc1, op: unknown, by: unknown) => {
          treeOps.push(op);
          return s.platform.docs.treeOp(d, op as never, by as never);
        },
      },
    } as unknown as Caller["platform"];
    await runOperation(
      edOp("cp"),
      { document: doc1.id, from: "dir", to: "copied-dir", to_document: doc2.id },
      { ...ada, platform: mvTrackPlat }
    );
    assert(treeOps.length === 0, "cross-doc cp of folder skips treeOp(delete)");
    await runOperation(
      edOp("mv"),
      { document: doc1.id, from: "nested/extra4.html", to: "moved-single.html", to_document: doc2.id },
      { ...ada, platform: mvTrackPlat }
    );
    assert(treeOps.length === 0, "cross-doc mv of single file skips treeOp(delete)");
    const mvFolder = (await runOperation(
      edOp("mv"),
      { document: doc1.id, from: "dir", to: "moved-dir", to_document: doc2.id },
      { ...ada, platform: mvTrackPlat }
    )) as { removed: string[]; written: string[] };
    assert(mvFolder.written.includes("moved-dir/sub.html") && mvFolder.removed.length === 3, "cross-doc mv folder moves all files");
    assert(
      treeOps.some((o) => (o as { op: string; path: string }).op === "delete" && (o as { path: string }).path === "dir"),
      "cross-doc mv folder deletes empty dir"
    );

    // Cross-doc mv when dst write returns refused or unapplied: does NOT remove from src, returns refused / partial+unapplied+note
    let srcWriteCalls = 0;
    const partialPlat = (refused: unknown[], unapplied?: unknown[]) =>
      ({
        ...s.platform,
        docs: {
          ...s.platform.docs,
          write: async (d: { id: string }) => {
            if (d.id === doc1.id) srcWriteCalls++;
            return { written: [], removed: [], refused, ...(unapplied ? { unapplied } : {}) };
          },
        },
      }) as unknown as Caller["platform"];
    srcWriteCalls = 0;
    const mvRef = (await runOperation(
      edOp("mv"),
      { document: doc1.id, from: "extra4.html", to: "x.html", to_document: doc2.id },
      { ...ada, platform: partialPlat([{ path: "x.html", why: "too big" }]) }
    )) as { refused?: unknown[]; removed: string[] };
    assert(
      srcWriteCalls === 0 && mvRef.refused?.length === 1 && mvRef.removed.length === 0,
      "mv refused skips src delete & returns refused"
    );

    srcWriteCalls = 0;
    const mvUnap = (await runOperation(
      edOp("mv"),
      { document: doc1.id, from: "extra4.html", to: "x.html", to_document: doc2.id },
      { ...ada, platform: partialPlat([], [{ path: "x.html", reason: "locked" }]) }
    )) as { partial?: boolean; unapplied?: unknown[]; note?: string; removed: string[] };
    assert(
      srcWriteCalls === 0 && mvUnap.partial === true && mvUnap.unapplied?.length === 1 && typeof mvUnap.note === "string",
      "mv unapplied skips src delete & returns partial"
    );

    // rm missing path fails cleanly, valid path returns entries
    const rmMiss = await safe(() => runOperation(edOp("rm"), { document: doc1.id }, ada));
    assert(!rmMiss.ok && rmMiss.status === 400, "rm missing path 400");

    // 4. set_head: exact empty 400, snapshot null 404, missing .html 404, unchanged skips write, refused 409, unapplied partial
    const headOp = edOp("set_head");
    const hEmpty = await safe(() => runOperation(headOp, { document: doc1.id }, ada));
    assert(!hEmpty.ok && hEmpty.message === "Give at least one of title, description, icon and image.", "set_head empty exact 400");
    const hNoSnap = await safe(() =>
      runOperation(
        headOp,
        { document: doc1.id, title: "A" },
        { ...ada, platform: { ...s.platform, docs: { ...s.platform.docs, snapshot: async () => null } } as unknown as Caller["platform"] }
      )
    );
    const hMissHtml = await safe(() => runOperation(headOp, { document: doc1.id, path: "ghost.html", title: "A" }, ada));
    assert(
      !hNoSnap.ok && hNoSnap.status === 404 && hNoSnap.message === "There's no such document." && !hMissHtml.ok && hMissHtml.status === 404,
      "set_head null snap exact & missing .html -> 404"
    );

    // Set once (clean omits partial), then set identical value -> 2nd call MUST skip docs.write!
    const hClean = (await runOperation(headOp, { document: doc1.id, title: "SameTab" }, ada)) as Record<string, unknown>;
    assert(!("partial" in hClean), "clean set_head omits partial");
    let headWriteCalls = 0;
    const countHeadPlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        write: async (...a: Parameters<typeof s.platform.docs.write>) => {
          headWriteCalls++;
          return s.platform.docs.write(...a);
        },
      },
    } as unknown as Caller["platform"];
    await runOperation(headOp, { document: doc1.id, title: "SameTab" }, { ...ada, platform: countHeadPlat });
    assert(headWriteCalls === 0, "set_head skips write when head unchanged");
    // Its file goes with the text that it was made from (what snapshot gave): what a person types meanwhile stays.
    let headRead: unknown = null,
      headFrom: unknown = null;
    const fromPlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        snapshot: async (...a: Parameters<typeof s.platform.docs.snapshot>) => {
          const r = await s.platform.docs.snapshot(...a);
          headRead = r?.files["index.html"];
          return r;
        },
        write: async (...a: Parameters<typeof s.platform.docs.write>) => {
          headFrom = typeof a[5] == "object" ? a[5]["index.html"] : a[5];
          return s.platform.docs.write(...a);
        },
      },
    } as unknown as Caller["platform"];
    await runOperation(headOp, { document: doc1.id, title: "FromTab" }, { ...ada, platform: fromPlat });
    assert(typeof headRead == "string" && headFrom === headRead, "set_head sends the text it read as the base of its file");

    const hRef = await safe(() =>
      runOperation(headOp, { document: doc1.id, title: "Changed1" }, { ...ada, platform: partialPlat([{ path: "index.html", why: "no" }]) })
    );
    assert(!hRef.ok && hRef.status === 409 && hRef.message === "no", "set_head refused -> 409");
    const hUnap = (await runOperation(
      headOp,
      { document: doc1.id, title: "Changed2" },
      { ...ada, platform: partialPlat([], [{ path: "index.html", reason: "locked" }]) }
    )) as { partial?: boolean; unapplied?: unknown[] };
    assert(hUnap.partial === true && hUnap.unapplied?.length === 1, "set_head unapplied -> partial");

    // 5. versions & restore_version: diff delegation (from only & to only + URL + return value), before/limit args, state null 404, restore with/without/non-string path & !ok error
    const verOp = edOp("versions");
    let diffArgs: Record<string, unknown> | null = null;
    let diffPath = "";
    const verArgsSeen: { before: unknown; limit: unknown }[] = [];
    const restorePaths: (string | null)[] = [];
    const verPlat = {
      ...s.platform,
      docs: {
        ...s.platform.docs,
        fetch: async (_d: unknown, req: Request) => {
          diffPath = new URL(req.url).pathname;
          diffArgs = (await req.json()) as Record<string, unknown>;
          return new Response(JSON.stringify({ ok: true, content: [{ type: "text", text: "diff" }] }), {
            headers: { "Content-Type": "application/json" },
          });
        },
        versions: async (_d: unknown, opts: { before: unknown; limit: unknown }) => {
          verArgsSeen.push(opts);
          return opts.before === "null-state" ? null : { versions: [], more: false };
        },
        restore: async (_d: unknown, ver: string, _by: unknown, path: string | null) => {
          restorePaths.push(path);
          return ver === "bad"
            ? { ok: false as const, error: "no such version", status: 404 }
            : { ok: true as const, current: "v2", from: ver, files: path ? [path] : ["index.html"] };
        },
      },
    } as unknown as Caller["platform"];
    const rDiff1 = (await runOperation(verOp, { document: doc1.id, from: "v1" }, { ...ada, platform: verPlat })) as {
      type: string;
      text: string;
    }[];
    assert(
      diffPath === "/api/operations/diff_versions" && (diffArgs as { from?: string } | null)?.from === "v1" && rDiff1[0]?.text === "diff",
      "versions with from delegates to diff_versions & returns result"
    );
    await runOperation(verOp, { document: doc1.id, to: "v2" }, { ...ada, platform: verPlat });
    assert((diffArgs as { to?: string } | null)?.to === "v2", "versions with to delegates to diff_versions");

    await runOperation(verOp, { document: doc1.id, before: "v5", limit: 10 }, { ...ada, platform: verPlat });
    assert(verArgsSeen.at(-1)!.before === "v5" && verArgsSeen.at(-1)!.limit === 10, "versions passes string before & number limit");
    await runOperation(verOp, { document: doc1.id, before: 99, limit: "10" }, { ...ada, platform: verPlat });
    assert(
      verArgsSeen.at(-1)!.before === null && verArgsSeen.at(-1)!.limit === undefined,
      "versions ignores non-string before & non-number limit"
    );
    const verNull = await safe(() => runOperation(verOp, { document: doc1.id, before: "null-state" }, { ...ada, platform: verPlat }));
    assert(!verNull.ok && verNull.status === 404 && verNull.message === "There's no such document.", "versions null state -> 404 exact");

    const restOp = edOp("restore_version");
    const rRestOk = (await runOperation(restOp, { document: doc1.id, version: "v1", path: "sub.html" }, { ...ada, platform: verPlat })) as {
      current: string;
      from: string;
      files: string[];
    };
    assert(
      rRestOk.current === "v2" && rRestOk.from === "v1" && rRestOk.files[0] === "sub.html" && restorePaths.at(-1) === "sub.html",
      "restore_version with path"
    );
    const rRestAll = (await runOperation(restOp, { document: doc1.id, path: "" }, { ...ada, platform: verPlat })) as {
      from: string;
      files: string[];
    };
    assert(rRestAll.from === "" && restorePaths.at(-1) === null, "restore_version empty path -> null");
    await runOperation(restOp, { document: doc1.id, version: "v1", path: 123 }, { ...ada, platform: verPlat });
    assert(restorePaths.at(-1) === null, "restore_version non-string path -> null");
    const rRestFail = await safe(() => runOperation(restOp, { document: doc1.id, version: "bad" }, { ...ada, platform: verPlat }));
    assert(!rRestFail.ok && rRestFail.status === 404 && rRestFail.message === "no such version", "restore_version !ok forwards error");
  } finally {
    await disposeServer(s);
  }
}

export async function runSharedDeepChecks(): Promise<void> {
  // Build rich shared manifest: text files (exact 50KB budget + exact 300/301 line + 101 match lines + huge >2MB skipped by grep), binary file (part.at), library
  const exact50k = "a".repeat(50 * 1024);
  const line300 = "x".repeat(300);
  const line301 = "y".repeat(301);
  const lines105 = Array.from({ length: 105 }, (_, i) => `match-line-${i}`).join("\n");
  const binBytes = new Uint8Array([1, 2, 3, 4]);
  const binHash = "c".repeat(64);
  const manifest = {
    ...MANIFEST,
    shared: {
      "a-big.css": { size: exact50k.length, type: "text/css; charset=utf-8", about: "Big css.", sha256: "1".repeat(64) },
      "b-next.css": { size: 12, type: "text/css; charset=utf-8", about: "", sha256: "2".repeat(64) },
      "lines.txt": { size: lines105.length + 700, type: "text/plain; charset=utf-8", about: "Lines.", sha256: "3".repeat(64) },
      "exact-2m.txt": { size: 2_000_000, type: "text/plain; charset=utf-8", about: "At cap.", sha256: "4".repeat(64) },
      "over-2m.txt": { size: 2_000_001, type: "text/plain; charset=utf-8", about: "Over cap.", sha256: "5".repeat(64) },
      "sub/mod.js": { size: 10, type: "text/javascript; charset=utf-8", about: "Sub.", sha256: "6".repeat(64) },
      "engine.wasm": { size: 4, type: "application/wasm", about: "Engine.", at: "/assets/engine.wasm", sha256: binHash },
      "room.js": { size: 500, type: "text/javascript; charset=utf-8", about: "Room.", library: "room.js" },
    },
  };
  const linesBody = `${line300}\n${line301}\n${lines105}`;
  const s = server({
    manifest,
    assets: {
      "/erga/a-big.css": exact50k,
      "/erga/b-next.css": "body{margin:0}",
      "/erga/lines.txt": linesBody,
      "/erga/exact-2m.txt": "EXACT_CAP_HIT",
      "/erga/over-2m.txt": "OVER_CAP_SKIP",
      "/erga/sub/mod.js": "export {};",
      "/assets/engine.wasm": new TextDecoder().decode(binBytes),
    },
  });
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc1 = (await s.dir.add({ id: "sh111111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
    const doc2 = (await s.dir.add({ id: "sh222222", owner: "ada", title: "Two", slug: "two", created: 2000 })).doc;
    await s.platform.docs.create(doc1, { "index.html": "<h1>One</h1>", "dest/old.txt": "1" }, "index.html", { expires: null });
    await s.platform.docs.create(doc2, { "index.html": "<h1>Two</h1>" }, "index.html", { expires: null });

    const ada: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const adaNoOrig: Caller = { ...ada, origin: undefined };

    // 1. lsShared: root ("", ".", "./", "///"), glob="", url toggle, kinds (library/file/text), title exact, about toggle
    const lRoot = Effect.runSync(lsShared({}, ada));
    assert(
      lRoot.title === "Erga's shared parts" && lRoot.address === SHARED_DOCUMENT && lRoot.url === `${ROOT}${SHARED_DOCUMENT}`,
      "lsShared root header"
    );
    assert(lRoot.entries.find((e) => e.path === "room.js")!.kind === "library", "lsShared library kind");
    assert(
      lRoot.entries.find((e) => e.path === "engine.wasm")!.kind === "file" &&
        lRoot.entries.find((e) => e.path === "a-big.css")!.type === "file" &&
        lRoot.entries.find((e) => e.path === "a-big.css")!.about === "Big css.",
      "lsShared file kind, type=file & non-empty about"
    );
    assert(
      lRoot.entries.find((e) => e.path === "b-next.css")!.kind === "text" &&
        !("about" in lRoot.entries.find((e) => e.path === "b-next.css")!),
      "lsShared text kind & omits empty about"
    );
    assert(
      Effect.runSync(lsShared({ path: "." }, adaNoOrig)).entries.length === lRoot.entries.length &&
        !("url" in Effect.runSync(lsShared({}, adaNoOrig))),
      "lsShared '.' & no origin omits url"
    );
    assert(Effect.runSync(lsShared({ path: "./", glob: "" }, ada)).entries.length === lRoot.entries.length, "lsShared './' & empty glob");
    assert(Effect.runSync(lsShared({ path: "///" }, ada)).entries.length === lRoot.entries.length, "lsShared '///'");
    const lSub = Effect.runSync(lsShared({ path: " /sub/ " }, ada));
    assert(
      lSub.entries.length === 1 &&
        lSub.entries[0]!.path === "sub/mod.js" &&
        Effect.runSync(lsShared({ glob: "*.wasm" }, ada)).entries.length === 1,
      "lsShared subdir strict & glob"
    );

    // 2. readShared: origin used vs fallback, blank/proto key 404 (skips asset fetch), binary file description, glob matching no text -> 404, glob 50KB exact budget cap, offset/limit default vs explicit, missing asset -> 404
    const seenAssetUrls: string[] = [];
    const spyAssetPlat = {
      ...s.platform,
      assets: async (req: Request) => {
        seenAssetUrls.push(req.url);
        return s.platform.assets(req);
      },
    } as unknown as Caller["platform"];
    await Effect.runPromise(readShared({ path: "b-next.css" }, { ...ada, platform: spyAssetPlat }));
    assert(seenAssetUrls[0] === `${ROOT}/erga/b-next.css`, "readShared uses caller.origin");
    const rNoOrig = await Effect.runPromise(readShared({ path: "b-next.css" }, adaNoOrig));
    assert(rNoOrig[0]!.type === "text" && rNoOrig[0]!.text.includes("margin:0"), "readShared without origin uses fallback");
    seenAssetUrls.length = 0;
    const rBlank = await safe(() => Effect.runPromise(readShared({}, { ...ada, platform: spyAssetPlat })));
    const rProto = await safe(() => Effect.runPromise(readShared({ path: "toString" }, { ...ada, platform: spyAssetPlat })));
    assert(
      !rBlank.ok && rBlank.status === 404 && !rProto.ok && rProto.status === 404 && seenAssetUrls.length === 0,
      "readShared blank & proto key -> 404 without asset fetch"
    );

    const rBin = await Effect.runPromise(readShared({ path: "engine.wasm" }, ada));
    assert(
      rBin[0]!.type === "text" && rBin[0]!.text.includes("isn't text") && rBin[0]!.text.includes("/erga/engine.wasm"),
      "readShared binary part.at"
    );

    const rGlobNoText = await safe(() => Effect.runPromise(readShared({ path: "*.wasm" }, ada)));
    assert(!rGlobNoText.ok && rGlobNoText.status === 404, "readShared glob matching only binary -> 404");

    // Glob over *.css: a-big.css uses exact 50*1024 bytes (left === 0!) so b-next.css gets [b-next.css: not shown...]
    const rGlobCap = await Effect.runPromise(readShared({ path: "*.css" }, ada));
    const capText = rGlobCap[0]!.type === "text" ? rGlobCap[0]!.text : "";
    assert(
      capText.includes("[a-big.css]") && capText.includes("[b-next.css: not shown. Read it by its path.]"),
      "readShared glob exact 50KB budget stops"
    );

    // offset/limit non-number falls back to 1/2000; explicit offset=2, limit=1 strictly returns only line 2
    const rOff2 = await Effect.runPromise(readShared({ path: "lines.txt", offset: 2, limit: 1 }, ada));
    const rOffStr = await Effect.runPromise(readShared({ path: "lines.txt", offset: "2", limit: "1" }, ada));
    assert(
      rOff2[0]!.type === "text" &&
        !rOff2[0]!.text.includes(line300) &&
        rOff2[0]!.text.includes("y".repeat(50)) &&
        !rOff2[0]!.text.includes("match-line-0"),
      "readShared explicit offset=2 limit=1 returns only line 2"
    );
    assert(
      rOffStr[0]!.type === "text" && rOffStr[0]!.text.includes(line300) && rOffStr[0]!.text.includes("match-line-104"),
      "readShared non-number offset/limit defaults to 1/MAX_LINES"
    );

    // Missing underlying asset -> 404
    const missAssetPlat = { ...s.platform, assets: async () => new Response("nope", { status: 404 }) } as unknown as Caller["platform"];
    const rMissAsset = await safe(() => Effect.runPromise(readShared({ path: "b-next.css" }, { ...ada, platform: missAssetPlat })));
    assert(!rMissAsset.ok && rMissAsset.status === 404, "readShared missing asset -> 404");

    // 3. grepShared: omitted pattern, literal escape vs regex, ignoreCase toggle, glob empty/non-string/filter, GREP_MAX exact 2_000_000 included vs +1 skipped, line 300 exact vs 301 truncated with …, 99 vs 100 cap
    const gOmit = await Effect.runPromise(grepShared({ glob: "b-next.css" }, ada));
    assert(gOmit[0]!.type === "text" && gOmit[0]!.text.includes("b-next.css:1:"), "grepShared omitted pattern matches");
    const gCapHit = await Effect.runPromise(grepShared({ pattern: "EXACT_CAP_HIT" }, ada));
    const gCapSkip = await Effect.runPromise(grepShared({ pattern: "OVER_CAP_SKIP" }, ada));
    assert(gCapHit[0]!.type === "text" && gCapHit[0]!.text.includes("exact-2m.txt:1:"), "grepShared includes exact GREP_MAX 2MB");
    assert(gCapSkip[0]!.type === "text" && gCapSkip[0]!.text === "No matches.", "grepShared skips > GREP_MAX");

    const gCaseMiss = await Effect.runPromise(grepShared({ pattern: "exact_cap_hit" }, ada));
    const gCaseHit = await Effect.runPromise(grepShared({ pattern: "exact_cap_hit", ignoreCase: true }, ada));
    assert(
      gCaseMiss[0]!.type === "text" &&
        gCaseMiss[0]!.text === "No matches." &&
        gCaseHit[0]!.type === "text" &&
        gCaseHit[0]!.text.includes("exact-2m.txt:1:"),
      "grepShared case-sensitive default vs ignoreCase:true"
    );
    const gRegexDot = await Effect.runPromise(grepShared({ pattern: "EXACT.CAP", literal: false, glob: "" }, ada));
    const gLitDot = await Effect.runPromise(grepShared({ pattern: "EXACT.CAP", literal: true, glob: "" }, ada));
    assert(
      gRegexDot[0]!.type === "text" &&
        gRegexDot[0]!.text.includes("exact-2m.txt:1:") &&
        gLitDot[0]!.type === "text" &&
        gLitDot[0]!.text === "No matches.",
      "grepShared literal escapes dot while regex matches"
    );
    const gNonStrGlob = await Effect.runPromise(grepShared({ pattern: "match-line-0$", glob: 123 }, ada));
    const gMissGlob = await Effect.runPromise(grepShared({ pattern: "match-line-0$", glob: "*.css" }, ada));
    assert(
      gNonStrGlob[0]!.type === "text" &&
        gNonStrGlob[0]!.text.includes("lines.txt:") &&
        gMissGlob[0]!.type === "text" &&
        gMissGlob[0]!.text === "No matches.",
      "grepShared non-string glob ignored while glob filters"
    );
    const g300 = await Effect.runPromise(grepShared({ pattern: "^x+$", glob: "lines.txt" }, ada));
    const g301 = await Effect.runPromise(grepShared({ pattern: "^y+$", glob: "lines.txt" }, ada));
    assert(g300[0]!.type === "text" && g300[0]!.text === `lines.txt:1:${line300}`, "grepShared 300-char line not truncated");
    assert(
      g301[0]!.type === "text" && g301[0]!.text === `lines.txt:2:${"y".repeat(300)}…`,
      "grepShared 301-char line truncated with ellipsis"
    );

    // 100+ matches capped at 100 with footer; 1 match has no footer
    const g100 = await Effect.runPromise(grepShared({ pattern: "match-line-", glob: "lines.txt" }, ada));
    const g100Text = g100[0]!.type === "text" ? g100[0]!.text : "";
    assert(g100Text.endsWith("\n[First 100 matches.]") && g100Text.split("\n").length === 101, "grepShared caps at 100 matches + footer");
    const gOne = await Effect.runPromise(grepShared({ pattern: "match-line-0$", glob: "lines.txt" }, ada));
    assert(gOne[0]!.type === "text" && !gOne[0]!.text.includes("[First 100 matches.]"), "grepShared <100 omits footer");

    // 4. copyShared: caller.here fallback vs explicit to_document overrides here, no to_document/here exact 400, from="." / "./" / missing 404, to="" / "." / "./" / "dir/" / existing folder, binary part (blob head hit vs storeBlob vs no blobs Uint8Array vs asset 404), refused/unapplied/note
    const cpNoTarget = await safe(() => Effect.runPromise(copyShared({ from: "b-next.css", to: "b.css" }, ada)));
    assert(
      !cpNoTarget.ok &&
        cpNoTarget.status === 400 &&
        cpNoTarget.message === "Name the document to copy into: to_document. The shared parts can't be changed.",
      "copyShared no target exact 400"
    );

    // Using caller.here when to_document omitted/whitespace & clean copy omits refused
    const cpHere = await Effect.runPromise(copyShared({ from: "b-next.css", to: "", to_document: "   " }, { ...ada, here: doc1.id }));
    assert(
      cpHere.to.id === doc1.id &&
        cpHere.written.includes("b-next.css") &&
        !("refused" in cpHere) &&
        cpHere.from.title === "Erga's shared parts" &&
        cpHere.note.includes("relative path"),
      "copyShared uses caller.here, empty to & omits refused"
    );

    // Explicit to_document overrides caller.here; to=undefined, to="nested/", to=".", to="./", and to="dest" (existing folder in doc1)
    const cpOmitTo = await Effect.runPromise(copyShared({ from: "b-next.css", to_document: doc1.id }, ada));
    assert(cpOmitTo.written.includes("b-next.css"), "copyShared undefined to defaults to root");
    // A target whose object still runs the code from before a deploy: a 503 to try again, never a server fault.
    const behind = new Proxy(s.platform.docs, { get: (_, call) => () => Promise.reject(new DocumentBehind(String(call))) });
    const cpBehind = await safe(() =>
      runOperation(
        edOp("cp"),
        { document: SHARED_DOCUMENT, from: "b-next.css", to_document: doc1.id },
        { ...ada, platform: { ...s.platform, docs: behind } }
      )
    );
    assert(
      !cpBehind.ok && cpBehind.status === 503 && cpBehind.message.includes("still runs the code from before the last update"),
      `copyShared into a document that is behind: ${JSON.stringify(cpBehind)}`
    );
    const cpTrail = await Effect.runPromise(copyShared({ from: "sub/mod.js", to: "nested/", to_document: doc1.id }, ada));
    assert(cpTrail.written.includes("nested/mod.js"), "copyShared trailing slash destination");
    const cpNoFrom = await safe(() => Effect.runPromise(copyShared({ to: "x.css", to_document: doc1.id }, ada)));
    assert(!cpNoFrom.ok && cpNoFrom.status === 400, "copyShared missing from -> 400");

    const cpOverride = await Effect.runPromise(copyShared({ from: "./", to: ".", to_document: doc2.id }, { ...ada, here: doc1.id }));
    assert(
      cpOverride.to.id === doc2.id && cpOverride.written.includes("sub/mod.js") && !cpOverride.written.includes("room.js"),
      "copyShared ./ into . copies all non-libraries to to_document"
    );
    const cpFolderInto = await Effect.runPromise(copyShared({ from: "sub/mod.js", to: "dest", to_document: doc1.id }, ada));
    assert(cpFolderInto.written.includes("dest/mod.js"), "copyShared into existing folder without trailing slash");
    const cpDot = await Effect.runPromise(copyShared({ from: ".", to: "./", to_document: doc2.id }, ada));
    assert(cpDot.replaced.includes("sub/mod.js"), "copyShared '.' into './' reports replaced");
    const cpMiss = await safe(() => Effect.runPromise(copyShared({ from: "nope.js", to: "x.js", to_document: doc1.id }, ada)));
    assert(!cpMiss.ok && cpMiss.status === 404, "copyShared missing part -> 404");

    // Binary part.at: (a) blob already in blobs.head -> ref without fetching asset; (b) blob missing -> fetches asset & stores; (c) no blobs -> Uint8Array; (d) asset 404 -> 404
    let assetFetches = 0;
    let writtenBin: unknown = null;
    const mkBinPlat = (opts: { hasBlobs?: boolean; headHit?: boolean; assetOk?: boolean; refused?: unknown[]; unapplied?: unknown[] }) =>
      ({
        ...s.platform,
        blobs: opts.hasBlobs
          ? () => ({
              head: async () => (opts.headHit ? { size: 4 } : null),
              put: async () => {},
            })
          : undefined,
        assets: async () => {
          assetFetches++;
          return opts.assetOk === false ? new Response("no", { status: 404 }) : new Response(binBytes, { status: 200 });
        },
        docs: {
          ...s.platform.docs,
          write: async (_d: unknown, files: Record<string, unknown>) => {
            writtenBin = files["e.wasm"];
            return {
              written: Object.keys(files),
              removed: [],
              refused: opts.refused ?? [],
              ...(opts.unapplied ? { unapplied: opts.unapplied } : {}),
            };
          },
        },
      }) as unknown as Caller["platform"];

    assetFetches = 0;
    await Effect.runPromise(
      copyShared(
        { from: "engine.wasm", to: "e.wasm", to_document: doc1.id },
        { ...ada, platform: mkBinPlat({ hasBlobs: true, headHit: true }) }
      )
    );
    assert(assetFetches === 0 && (writtenBin as { hash: string }).hash === binHash, "copyShared blob head hit skips asset fetch");

    assetFetches = 0;
    await Effect.runPromise(
      copyShared(
        { from: "engine.wasm", to: "e.wasm", to_document: doc1.id },
        { ...ada, platform: mkBinPlat({ hasBlobs: true, headHit: false }) }
      )
    );
    assert(assetFetches === 1 && typeof (writtenBin as { hash: string }).hash === "string", "copyShared stores missing blob");

    await Effect.runPromise(
      copyShared({ from: "engine.wasm", to: "e.wasm", to_document: doc1.id }, { ...ada, platform: mkBinPlat({ hasBlobs: false }) })
    );
    assert(writtenBin instanceof Uint8Array && writtenBin.length === 4, "copyShared without blobs writes Uint8Array");
    const nullBlobsPlat = { ...mkBinPlat({ hasBlobs: false }), blobs: () => null } as unknown as Caller["platform"];
    await Effect.runPromise(copyShared({ from: "engine.wasm", to: "e.wasm", to_document: doc1.id }, { ...ada, platform: nullBlobsPlat }));
    assert(writtenBin instanceof Uint8Array && writtenBin.length === 4, "copyShared blobs()===null writes Uint8Array");

    const bin404 = await safe(() =>
      Effect.runPromise(
        copyShared(
          { from: "engine.wasm", to: "e.wasm", to_document: doc1.id },
          { ...ada, platform: mkBinPlat({ hasBlobs: false, assetOk: false }) }
        )
      )
    );
    assert(!bin404.ok && bin404.status === 404, "copyShared asset 404 -> 404");

    // refused & unapplied propagated
    const cpPart = await Effect.runPromise(
      copyShared(
        { from: "b-next.css", to: "e.wasm", to_document: doc1.id },
        { ...ada, platform: mkBinPlat({ refused: [{ path: "e.wasm", why: "no" }], unapplied: [{ path: "e.wasm", reason: "locked" }] }) }
      )
    );
    assert(
      cpPart.refused?.length === 1 && cpPart.partial === true && cpPart.unapplied?.length === 1,
      "copyShared forwards refused & unapplied"
    );

    // sharedTool non-read/grep -> 403
    const stWrite = await safe(() => Effect.runPromise(sharedTool("write", {}, ada)));
    assert(!stWrite.ok && stWrite.status === 403, "sharedTool rejects write 403");
  } finally {
    await disposeServer(s);
  }
}
