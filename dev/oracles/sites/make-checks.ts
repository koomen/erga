// Deep behavioral & security checks for server/documents/make.ts (newDoc, scratchDoc, startingFiles, templateFiles, makeDoc).
import * as Effect from "effect/Effect";
import { UNTITLED } from "../../../document/model/names.ts";
import { Directory } from "../../../server/directory/index.ts";
import { makeDoc, newDoc, scratchDoc, startingFiles, templateFiles } from "../../../server/documents/make.ts";
import { TEMPLATES } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import type { FixedHistory } from "../index.ts";
import { check, runRoute } from "./view-cache-checks.ts";

export type MakeCheckCase = "make-newdoc-and-scratchdoc-routes" | "make-doc-expiry-metadata-and-retries";

export const MAKE_CHECK_CASES: readonly FixedHistory<MakeCheckCase>[] = [
  { name: "make-newdoc-and-scratchdoc-routes", history: "make-newdoc-and-scratchdoc-routes" },
  { name: "make-doc-expiry-metadata-and-retries", history: "make-doc-expiry-metadata-and-retries" },
];

function makeHarness(opts: { deleteHours?: number | null } = {}) {
  const sql = memory();
  const dir = new Directory(sql, {
    admins: ["ada"],
    defaults: { delete_docs_after_hours: opts.deleteHours === undefined ? 24 : opts.deleteHours },
  });
  let session: Session | null = { login: "Ada", name: "Ada", admin: true };
  let devMode = false;
  let createOk = true;
  let configGetCalls = 0;
  let dirGetCalls = 0;
  let addCalls = 0;
  let failAddCount = 0;
  const addedRows: any[] = [];
  const createdCalls: Array<{ doc: any; files: any; index: string; opts: any }> = [];
  const removedIds: string[] = [];
  const deletedEdgeKeys: string[] = [];

  const origConfigGet = dir.config.get.bind(dir.config);
  const origGet = dir.get.bind(dir);
  const origAdd = dir.add.bind(dir);
  const origRemove = dir.remove.bind(dir);
  const directory = Object.assign(Object.create(dir), {
    config: {
      ...dir.config,
      get: async (k: string) => {
        configGetCalls++;
        return origConfigGet(k as never);
      },
    },
    get: async (id: string) => {
      dirGetCalls++;
      return origGet(id);
    },
    add: async (row: any) => {
      addCalls++;
      addedRows.push({ ...row });
      if (failAddCount > 0) {
        failAddCount--;
        return { doc: row, added: false };
      }
      return origAdd(row);
    },
    remove: async (id: string) => {
      removedIds.push(id);
      return origRemove(id);
    },
  });

  const templates: Record<string, Record<string, string>> = {};
  for (const t of TEMPLATES) templates[t.files] = { "index.html": `<h1>${t.name}</h1>` };

  const platform = {
    sessionOf: async () => session,
    templates: async (folder: string) => templates[folder] ?? null,
    dev: () => devMode,
    deploy: { app: "app.example", domains: [], version: null },
    directory,
    docs: {
      snapshot: async () => ({ index: "index.html", files: { "index.html": "<h1>Copied</h1>" } }),
      create: async (doc: any, files: any, index: string, createOpts: any) => {
        createdCalls.push({ doc, files, index, opts: createOpts });
        return createOk;
      },
    },
    edge: {
      cache: {
        match: async () => undefined,
        put: async () => {},
        delete: async (k: string) => {
          deletedEdgeKeys.push(k);
          return true;
        },
      },
      background: () => {},
    },
  } as unknown as Platform;

  return {
    sql,
    dir,
    platform,
    templates,
    addedRows,
    createdCalls,
    removedIds,
    deletedEdgeKeys,
    setSession(s: Session | null) {
      session = s;
    },
    setDev(v: boolean) {
      devMode = v;
    },
    setCreateOk(v: boolean) {
      createOk = v;
    },
    setFailAddCount(n: number) {
      failAddCount = n;
    },
    get configGetCalls() {
      return configGetCalls;
    },
    resetConfigGetCalls() {
      configGetCalls = 0;
    },
    get dirGetCalls() {
      return dirGetCalls;
    },
    resetDirGetCalls() {
      dirGetCalls = 0;
    },
    get addCalls() {
      return addCalls;
    },
    resetAddCalls() {
      addCalls = 0;
    },
  };
}

export async function runMakeCheckCase(kind: MakeCheckCase): Promise<boolean> {
  if (kind === "make-newdoc-and-scratchdoc-routes") {
    const h = makeHarness();
    const realNow = Date.now;
    Date.now = () => 1_000_000;
    try {
      await Effect.runPromise(h.dir.users.add({ login: "ada", admin: true }, "bo"));
      const secondTpl = TEMPLATES[1]!;

      // 1. Signed-out redirects (/new, /new?q, /scratch)
      h.setSession(null);
      const rOut1 = await runRoute(newDoc, new Request("https://app.example/new"), h.platform);
      const rOut2 = await runRoute(newDoc, new Request("https://app.example/new?template=page"), h.platform);
      const rOutScr = await runRoute(scratchDoc, new Request("https://app.example/scratch"), h.platform);
      check(
        rOut1.status === 302 &&
          rOut1.headers.get("location") === "/auth/sign-in?next=%2Fnew" &&
          rOut2.status === 302 &&
          rOut2.headers.get("location") === "/auth/sign-in?next=%2Fnew%3Ftemplate%3Dpage" &&
          rOutScr.status === 302 &&
          rOutScr.headers.get("location") === "/auth/sign-in?next=%2Fscratch",
        "signed-out /new and /scratch redirect cleanly"
      );

      // 2. onlyDoc token refused 403 on BOTH /new AND /scratch with exact messages!
      h.setSession({ login: "ada", name: "Ada", onlyDoc: "only1111" });
      const rOnlyNew = await runRoute(
        newDoc,
        new Request("https://app.example/new", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      const rOnlyScr = await runRoute(
        scratchDoc,
        new Request("https://app.example/scratch", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      const txtOnlyNew = await rOnlyNew.text();
      const txtOnlyScr = await rOnlyScr.text();
      check(
        rOnlyNew.status === 403 &&
          txtOnlyNew.includes("One document only") &&
          txtOnlyNew.includes("This token is for one document: it can't make others.") &&
          rOnlyScr.status === 403 &&
          txtOnlyScr.includes("One document only") &&
          txtOnlyScr.includes("This token is for one document: it can't make others."),
        "onlyDoc refused 403 on both /new and /scratch with exact messages"
      );

      // 3. Unknown template 404, cross-site confirmAction titles for from / template / blank / scratch
      h.setSession({ login: "Ada", name: "Ada", admin: true });
      const rBadTpl = await runRoute(
        newDoc,
        new Request("https://app.example/new?template=no-such-tpl", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      check(rBadTpl.status === 404 && (await rBadTpl.text()).includes("No such template"), "unknown template returns 404 No such template");

      const rConfBlank = await runRoute(
        newDoc,
        new Request("https://app.example/new", { headers: { "Sec-Fetch-Site": "cross-site" } }),
        h.platform
      );
      const rConfFrom = await runRoute(
        newDoc,
        new Request("https://app.example/new?from=doc11111", { headers: { "Sec-Fetch-Site": "cross-site" } }),
        h.platform
      );
      const rConfTpl = await runRoute(
        newDoc,
        new Request(`https://app.example/new?template=${secondTpl.id}`, { headers: { "Sec-Fetch-Site": "cross-site" } }),
        h.platform
      );
      const rConfScr = await runRoute(
        scratchDoc,
        new Request("https://app.example/scratch", { headers: { "Sec-Fetch-Site": "cross-site" } }),
        h.platform
      );
      const [tBlank, tFrom, tTpl, tScr] = await Promise.all([rConfBlank.text(), rConfFrom.text(), rConfTpl.text(), rConfScr.text()]);
      check(
        tBlank.includes("<title>New document") &&
          tBlank.includes("Make a new document") &&
          tFrom.includes("Make your copy of this page") &&
          tTpl.includes(`Make a new document: ${secondTpl.name}`) &&
          tScr.includes("Scratch document") &&
          tScr.includes("Make a scratch document"),
        "cross-site confirmAction renders exact headings and labels for blank, from, template, and scratch"
      );

      // 4. Unauthorized / missing ?from= -> 404 Nothing to copy
      const rNoCopy = await runRoute(
        newDoc,
        new Request("https://app.example/new?from=zzzz9999", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      check(rNoCopy.status === 404 && (await rNoCopy.text()).includes("Nothing to copy"), "missing ?from returns 404 Nothing to copy");

      // 5. Production (dev=false) ignores ?id= and ?unedited=, Dev (dev=true) honors valid ?id= and ?unedited= and ignores bad ?id=
      h.setDev(false);
      h.createdCalls.length = 0;
      const rProdNew = await runRoute(
        newDoc,
        new Request("https://app.example/new?id=prodid11&unedited=5000", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      check(
        rProdNew.status === 302 &&
          h.createdCalls[0]!.doc.id !== "prodid11" &&
          h.createdCalls[0]!.opts.expires === 1_000_000 + 24 * 3_600_000,
        "prod /new ignores ?id and ?unedited"
      );
      const rProdScr = await runRoute(
        scratchDoc,
        new Request("https://app.example/scratch?unedited=5000", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      check(
        rProdScr.status === 302 &&
          h.createdCalls[1]!.opts.scratch === true &&
          h.createdCalls[1]!.opts.expires === 1_000_000 + 24 * 3_600_000,
        "prod /scratch sets scratch:true and ignores ?unedited"
      );

      h.setDev(true);
      h.createdCalls.length = 0;
      const rDevNew = await runRoute(
        newDoc,
        new Request("https://app.example/new?id=devid111&unedited=5000", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      const rDevBadId = await runRoute(
        newDoc,
        new Request("https://app.example/new?id=NOT_VALID_ID", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      const rDevScr = await runRoute(
        scratchDoc,
        new Request("https://app.example/scratch?unedited=7000", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      check(
        rDevNew.status === 302 &&
          h.createdCalls[0]!.doc.id === "devid111" &&
          h.createdCalls[0]!.opts.expires === 1_005_000 &&
          rDevBadId.status === 302 &&
          h.createdCalls[1]!.doc.id !== "NOT_VALID_ID" &&
          rDevScr.status === 302 &&
          h.createdCalls[2]!.opts.expires === 1_007_000,
        "dev /new and /scratch honor valid ?id and ?unedited and reject invalid ?id"
      );

      // 6. made === null -> 500 with exact title & body on both /new and /scratch; missing blank template -> 500 on /scratch
      h.setCreateOk(false);
      const rNew500 = await runRoute(
        newDoc,
        new Request("https://app.example/new", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      const rScr500 = await runRoute(
        scratchDoc,
        new Request("https://app.example/scratch", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      const [tNew500, tScr500] = await Promise.all([rNew500.text(), rScr500.text()]);
      check(
        rNew500.status === 500 &&
          tNew500.includes("Couldn&#39;t make a document") &&
          tNew500.includes('href="/new"') &&
          rScr500.status === 500 &&
          tScr500.includes("Couldn&#39;t make a document") &&
          tScr500.includes('href="/scratch"'),
        "failed makeDoc returns 500 with exact title & retry link on /new and /scratch"
      );

      h.setCreateOk(true);
      delete h.templates[TEMPLATES[0]!.files];
      const rScrNoTpl = await runRoute(
        scratchDoc,
        new Request("https://app.example/scratch", { headers: { "Sec-Fetch-Site": "same-origin" } }),
        h.platform
      );
      const tScrNoTpl = await rScrNoTpl.text();
      check(
        rScrNoTpl.status === 500 && tScrNoTpl.includes("Couldn&#39;t make a document") && tScrNoTpl.includes("no blank page"),
        "missing blank template on /scratch returns 500 with exact title & body"
      );
    } finally {
      Date.now = realNow;
    }
    return true;
  }

  // make-doc-expiry-metadata-and-retries
  const h = makeHarness({ deleteHours: 12 });
  const realNow = Date.now;
  Date.now = () => 2_000_000;
  try {
    // 1. templateFiles & startingFiles guards (invalid id & missing who skip directory.get!)
    const only = (files: Record<string, string> | null) => ({ templates: async () => files }) as unknown as Platform;
    check((await templateFiles(only(null), TEMPLATES[0]!)) === null, "templateFiles missing null");
    check((await templateFiles(only({ "a.txt": "x" }), TEMPLATES[0]!)) === null, "templateFiles without index.html null");
    h.resetDirGetCalls();
    check(
      (await startingFiles(h.platform, "BAD!", { login: "ada" })) === null && h.dirGetCalls === 0,
      "startingFiles rejects invalid id without DB get"
    );
    check(
      (await startingFiles(h.platform, "abcd1234", undefined)) === null && h.dirGetCalls === 0,
      "startingFiles rejects missing who without DB get"
    );

    // 2. uploaded:true (non-scratch) skips config.get, default index="index.html", string title extracted, expires=null, modified=created on BOTH dir.add and docs.create, scratch omitted on dir.add!
    h.resetConfigGetCalls();
    h.addedRows.length = 0;
    h.createdCalls.length = 0;
    const dUp = await makeDoc(
      h.platform,
      "ada",
      { "index.html": "<h1>Uploaded</h1>" },
      { uploaded: true, origin: "https://app.example", who: { login: "ada" } }
    );
    check(
      dUp !== null &&
        h.configGetCalls === 0 &&
        dUp.title === "Uploaded" &&
        dUp.expires === null &&
        dUp.modified === 2_000_000 &&
        !("scratch" in h.addedRows[0]!) &&
        h.addedRows[0]!.modified === 2_000_000 &&
        h.createdCalls[0]!.index === "index.html" &&
        h.createdCalls[0]!.opts.expires === null &&
        h.createdCalls[0]!.opts.modified === 2_000_000 &&
        !("scratch" in h.createdCalls[0]!.opts) &&
        h.deletedEdgeKeys.length > 0,
      "uploaded non-scratch skips config.get, defaults index.html, extracts string title, omits scratch, sets modified, and calls forgetAddress"
    );

    // Non-uploaded with BlobRef page falls back to UNTITLED, omits modified on dir.add & docs.create; deleteHours=null yields expires=null
    const hNoExp = makeHarness({ deleteHours: null });
    const dBlobPage = await makeDoc(hNoExp.platform, "ada", { "index.html": { hash: "a".repeat(64), size: 10, at: 1 } }, {});
    check(
      dBlobPage !== null &&
        dBlobPage.title === UNTITLED &&
        dBlobPage.expires === null &&
        !("modified" in hNoExp.addedRows[0]!) &&
        !("modified" in hNoExp.createdCalls[0]!.opts),
      "BlobRef index page yields UNTITLED, omits modified, and deleteHours=null yields expires=null"
    );

    // 3. uploaded:true + scratch:true STILL expires via delete_docs_after_hours (12h); uploaded:true + scratch:false + unedited STILL never expires!
    h.resetConfigGetCalls();
    h.createdCalls.length = 0;
    const dUpScr = await makeDoc(h.platform, "ada", { "index.html": "<h1>UpScratch</h1>" }, { uploaded: true, scratch: true });
    const dUpUned = await makeDoc(h.platform, "ada", { "index.html": "<h1>Kept</h1>" }, { uploaded: true, scratch: false, unedited: 5000 });
    check(
      dUpScr !== null &&
        h.configGetCalls === 1 &&
        dUpScr.scratch === true &&
        dUpScr.slug === dUpScr.id &&
        dUpScr.slugSet === true &&
        dUpScr.expires === 2_000_000 + 12 * 3_600_000 &&
        h.createdCalls[0]!.opts.scratch === true &&
        h.createdCalls[0]!.opts.expires === 2_000_000 + 12 * 3_600_000 &&
        dUpUned !== null &&
        dUpUned.expires === null,
      "uploaded scratch expires at created + hours*HOUR while uploaded non-scratch ignores unedited and never expires"
    );

    // 4. unedited skips config.get, exact created + unedited, omits modified when uploaded=false; custom index, Uint8Array heading, UNTITLED fallback, title/slug/atId
    h.resetConfigGetCalls();
    h.createdCalls.length = 0;
    const dBytes = await makeDoc(
      h.platform,
      "ada",
      { "main.html": new TextEncoder().encode("<h1>From Bytes</h1>") },
      { index: "main.html", unedited: 4500, atId: true }
    );
    check(
      dBytes !== null &&
        h.configGetCalls === 0 &&
        dBytes.title === "From Bytes" &&
        dBytes.slug === dBytes.id &&
        dBytes.slugSet === true &&
        dBytes.expires === 2_004_500 &&
        !("modified" in h.createdCalls[0]!.opts) &&
        h.createdCalls[0]!.index === "main.html",
      "Uint8Array page decoded for titleOf, custom index preserved, unedited skips config.get"
    );

    const paper = await makeDoc(h.platform, "ada", { "index.html": '<main data-typeset="main.typ"></main>', "main.typ": "= Results" }, {});
    check(paper?.title === "Results" && !paper.titleSet, "a copy of a paper starts with the source title and follows it");

    const dUntitled = await makeDoc(h.platform, "ada", { "index.html": "<p>no heading</p>" }, { title: "   ", slug: "custom-slug" });
    const dTitled = await makeDoc(h.platform, "ada", { "index.html": "<h1>Ignored</h1>" }, { title: "Explicit", slug: "   " });
    check(
      dUntitled !== null &&
        dUntitled.title === UNTITLED &&
        dUntitled.titleSet === false &&
        dUntitled.slug === "custom-slug" &&
        dUntitled.slugSet === true &&
        dTitled !== null &&
        dTitled.title === "Explicit" &&
        dTitled.titleSet === true &&
        dTitled.slugSet === false,
      "title/slug trim handling sets titleSet/slugSet accurately and falls back to UNTITLED"
    );

    // 5. Retry counts: explicit opts.id tries 1 time; auto id retries up to 5 times (succeeds on 5th, fails after 5)
    h.resetAddCalls();
    h.setFailAddCount(1);
    const dExpFail = await makeDoc(h.platform, "ada", { "index.html": "<p>x</p>" }, { id: "fixed111" });
    check(dExpFail === null && h.addCalls === 1, "explicit opts.id tries exactly once");

    h.resetAddCalls();
    h.setFailAddCount(4);
    const dRetry5Ok = await makeDoc(h.platform, "ada", { "index.html": "<p>x</p>" }, {});
    check(dRetry5Ok !== null && h.addCalls === 5, "auto id succeeds on 5th try");

    h.resetAddCalls();
    h.setFailAddCount(5);
    const dRetry5Fail = await makeDoc(h.platform, "ada", { "index.html": "<p>x</p>" }, {});
    check(dRetry5Fail === null && h.addCalls === 5, "auto id stops after 5 failed tries");

    // 6. docs.create returning false removes orphaned directory row
    h.removedIds.length = 0;
    h.setCreateOk(false);
    const dOrphan = await makeDoc(h.platform, "ada", { "index.html": "<p>x</p>" }, { id: "orph1111" });
    check(dOrphan === null && h.removedIds.includes("orph1111"), "failed docs.create cleans up directory row");
  } finally {
    Date.now = realNow;
  }
  return true;
}
