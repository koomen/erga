// Oracles for Document operations and Tree operations.
// Owned module: document/api/operations.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { NoSuchOperation, runOperation, runTreeOp } from "../../../document/api/operations.ts";
import { putText, textAt } from "../../../document/model/content.ts";
import { TreeError } from "../../../document/model/pages.ts";
import type { Participant, Room } from "../../../document/room/room.ts";
import { StoreError } from "../../../document/store/storage.ts";
import { defineOracle, differs, pass, type OracleTarget } from "../index.ts";
import { driveMoreOps, MORE_OPS_SCENARIOS } from "./ops-more-scenarios.ts";
import { makeReach, txt } from "./ops-reach.ts";
import { driveShown, SHOWN_CASE_NAMES, SHOWN_CASES } from "./shown-lines.ts";

// ============================================================================
// 1. Document operations & Tree ops (`document/api/operations.ts`)
// ============================================================================

const OpsScenarioSchema = Schema.Struct({
  scenario: Schema.Literals([
    "read-text-and-offset-and-selector",
    "read-glob-and-truncation",
    "read-version-and-viewer-refusal",
    "read-image-limits-and-binary-fallback",
    "edit-exact-and-changed-restore-variants",
    "edit-glob-mixed-selector-empty-and-nomatch",
    "write-text-base64-limits-and-kinds",
    "grep-regex-literal-glob-and-100-cap",
    "document-api-textapi-and-missing-module",
    "diff-versions-context-and-path",
    "open-page-and-unknown-and-validation",
    "tree-ops-all-paths-and-nested-index",
    ...MORE_OPS_SCENARIOS,
  ]),
});
type OpsScenario = typeof OpsScenarioSchema.Type;

const realOpsTarget: OracleTarget<OpsScenario> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    switch (c.scenario) {
      case "read-text-and-offset-and-selector": {
        const { reach } = makeReach();
        const r1 = txt(await runOperation(reach, "read", { path: "sub/notes.html", offset: 1, limit: 1 }));
        const r2 = txt(await runOperation(reach, "read", { path: "index.html", selector: "#p1" }));
        const r3 = txt(await runOperation(reach, "read", { path: "style.css", css_rule: ".box" }));
        const badSel = await runOperation(reach, "read", { path: "index.html", selector: "#nope" }).catch((e) => String(e));
        const eofErr = await runOperation(reach, "read", { path: "sub/notes.html", offset: 99 }).catch((e) => String(e));
        observe("out", {
          ok:
            r1.includes("Alpha note") &&
            r2.includes('element "#p1"') &&
            r3.includes('CSS rule ".box"') &&
            String(badSel).includes("#nope") &&
            String(eofErr).includes("beyond the end"),
        });
        return;
      }
      case "read-glob-and-truncation": {
        const { doc, reach } = makeReach();
        doc.transact(() => {
          putText(doc, "big1.txt", new Y.Text("x".repeat(30_000)));
          putText(doc, "big2.txt", new Y.Text("y".repeat(30_000)));
        });
        const r = txt(await runOperation(reach, "read", { path: "./*.html" }));
        const trunc = txt(await runOperation(reach, "read", { path: "big*.txt" }));
        const none = await runOperation(reach, "read", { path: "*.doesnotexist" }).catch((e) => String(e));
        observe("out", {
          ok:
            r.includes("==> index.html <==") &&
            !r.includes("more:") &&
            trunc.includes("[1 more: big2.txt.") &&
            String(none).includes("No text file matches"),
        });
        return;
      }
      case "read-version-and-viewer-refusal": {
        const { reach } = makeReach({ canEdit: true });
        const v1 = txt(await runOperation(reach, "read", { path: "index.html", version: "v1" }));
        const imgV1 = await runOperation(reach, "read", { path: "img.png", version: "v1" });
        const binV1 = txt(await runOperation(reach, "read", { path: "bad.bin", version: "v1" }));
        const badVer = await runOperation(reach, "read", { path: "index.html", version: "v999" }).catch((e) => String(e));
        const noFile = await runOperation(reach, "read", { path: "nope.html", version: "v1" }).catch((e) => String(e));
        const viewer = makeReach({ canEdit: false }).reach;
        const viewerErr = await runOperation(viewer, "read", { path: "index.html", version: "v1" }).catch((e) => String(e));
        observe("out", {
          ok:
            v1.includes("Old version") &&
            imgV1[0]?.type === "image" &&
            binV1.includes("that isn't text") &&
            String(badVer).includes('no version "v999"') &&
            String(noFile).includes("has no file nope.html") &&
            String(noFile).includes("index.html, sub/notes.html") &&
            String(viewerErr).includes("Only people who can edit"),
        });
        return;
      }
      case "read-image-limits-and-binary-fallback": {
        const { reach } = makeReach({ statsFail: true });
        const img = await runOperation(reach, "read", { path: "img.png" });
        const huge = await runOperation(reach, "read", { path: "huge.png" }).catch((e) => String(e));
        const tall = await runOperation(reach, "read", { path: "tall.png" }).catch((e) => String(e));
        const binFallback = txt(await runOperation(reach, "read", { path: "data.bin" }));
        const missingAsset = await runOperation(reach, "read", { path: "missing-asset.bin" }).catch((e) => String(e));
        const { reach: r2 } = makeReach({ statsFail: false });
        const binTyped = txt(await runOperation(r2, "read", { path: "data.bin" }));
        observe("out", {
          ok:
            img[0]?.type === "image" &&
            img[0].mimeType === "image/png" &&
            String(huge).includes("too big to see") &&
            String(tall).includes("view_page") &&
            binFallback.includes("a file that isn't text") &&
            String(missingAsset).includes("doesn't exist") &&
            binTyped.includes("application/octet-stream"),
        });
        return;
      }
      case "edit-exact-and-changed-restore-variants": {
        const { doc, reach, editedCalls, setStateFail } = makeReach({ pending: true });
        await runOperation(reach, "read", { path: "index.html" });
        const ok1 = txt(
          await runOperation(reach, "edit", { path: "index.html", edits: [{ oldText: "Alpha beta", newText: "Gamma delta" }] })
        );
        doc.transact(() => {
          const t = textAt(doc, "index.html")!;
          t.delete(0, t.length);
          t.insert(0, "<p>Restored elsewhere</p>");
        });
        const changedErr = await runOperation(reach, "edit", {
          path: "index.html",
          edits: [{ oldText: "Gamma delta", newText: "Z" }],
        }).catch((e) => String(e));
        setStateFail(true);
        const fallbackErr = await runOperation(reach, "edit", {
          path: "index.html",
          edits: [{ oldText: "Gamma delta", newText: "Z" }],
        }).catch((e) => String(e));
        const { doc: d2, reach: r2 } = makeReach({ pending: false });
        await runOperation(r2, "read", { path: "index.html" });
        d2.transact(() => {
          const t = textAt(d2, "index.html")!;
          t.delete(0, t.length);
          t.insert(0, "<p>Other</p>");
        });
        const noPendErr = await runOperation(r2, "edit", { path: "index.html", edits: [{ oldText: "Alpha beta", newText: "Z" }] }).catch(
          (e) => String(e)
        );
        observe("out", {
          ok:
            ok1.includes("Edited index.html") &&
            editedCalls.length === 1 &&
            String(changedErr).includes("by bo, cy") &&
            String(changedErr).includes("by (unknown)") &&
            String(changedErr).includes("; ") &&
            String(changedErr).includes("(with edits since, not yet a version)") &&
            String(fallbackErr).includes("changed since") &&
            !String(fallbackErr).includes("The current version is") &&
            !String(noPendErr).includes("with edits since"),
        });
        return;
      }
      case "edit-glob-mixed-selector-empty-and-nomatch": {
        const { doc, reach } = makeReach();
        const beforeIndex = textAt(doc, "index.html")!.toString();
        const beforeNotes = textAt(doc, "sub/notes.html")!.toString();
        const mixedErr = await runOperation(reach, "edit", {
          path: "**/*.html",
          edits: [
            { oldText: "Alpha", newText: "MUTATED" },
            { oldText: "note", selector: "p", newText: "X" },
          ],
        }).catch((e) => String(e));
        const untouched =
          textAt(doc, "index.html")!.toString() === beforeIndex && textAt(doc, "sub/notes.html")!.toString() === beforeNotes;
        const emptyErr = await runOperation(reach, "edit", { path: "**/*.html", edits: [] }).catch((e) => String(e));
        const noMatchErr = await runOperation(reach, "edit", { path: "**/*.html", edits: [{ oldText: "NO_SUCH", newText: "X" }] }).catch(
          (e) => String(e)
        );
        doc.transact(() => {
          textAt(doc, "sub/notes.html")!.insert(0, "Alpha ");
        });
        const globOk = txt(await runOperation(reach, "edit", { path: "**/*.html", edits: [{ oldText: "Alpha", newText: "Beta" }] }));
        const replacedAll = !textAt(doc, "sub/notes.html")!.toString().includes("Alpha");
        observe("out", {
          ok:
            untouched &&
            String(mixedErr).includes("no selector or cssRule") &&
            String(emptyErr).includes("no edits given") &&
            String(noMatchErr).includes("nothing was changed") &&
            globOk.includes("index.html") &&
            globOk.includes("sub/notes.html") &&
            replacedAll,
        });
        return;
      }
      case "write-text-base64-limits-and-kinds": {
        const { reach } = makeReach();
        const bothErr = await runOperation(reach, "write", { path: "a.txt", content: "x", content_base64: btoa("x") }).catch((e) =>
          String(e)
        );
        const neitherErr = await runOperation(reach, "write", { path: "a.txt" }).catch((e) => String(e));
        const badB64 = await runOperation(reach, "write", { path: "a.bin", content_base64: "%%%" }).catch((e) => String(e));
        const okText = txt(await runOperation(reach, "write", { path: "new.txt", content: "hi" }));
        const okBytesAsText = txt(await runOperation(reach, "write", { path: "fresh.txt", content_base64: btoa("abc") }));
        const okBin = txt(await runOperation(reach, "write", { path: "data.bin", content_base64: btoa("abc") }));
        observe("out", {
          ok:
            String(bothErr).includes("one of them") &&
            String(neitherErr).includes("one of them") &&
            String(badB64).includes("isn't base64") &&
            okText.includes("Created new.txt") &&
            okBytesAsText.includes("Wrote fresh.txt") &&
            okBytesAsText.includes("as text") &&
            okBin.includes("Replaced data.bin") &&
            okBin.includes("a file kept whole"),
        });
        return;
      }
      case "grep-regex-literal-glob-and-100-cap": {
        const { doc, reach } = makeReach();
        doc.transact(() => {
          const many = Array.from({ length: 110 }, (_, i) => `HIT_${i}_` + "z".repeat(310)).join("\n");
          putText(doc, "many.txt", new Y.Text(many));
        });
        const g1 = txt(await runOperation(reach, "grep", { pattern: "alpha", ignoreCase: true, glob: "./*.html" }));
        const g2 = txt(await runOperation(reach, "grep", { pattern: ".box", literal: true }));
        const g3 = txt(await runOperation(reach, "grep", { pattern: "ZZZ_NOT_FOUND" }));
        const gCap = txt(await runOperation(reach, "grep", { pattern: "HIT_", glob: "many.txt" }));
        const badRe = await runOperation(reach, "grep", { pattern: "[unclosed" }).catch((e) => String(e));
        observe("out", {
          ok:
            g1.includes("index.html:1:") &&
            g2.includes("style.css:1:") &&
            g3 === "No matches." &&
            gCap.includes("[First 100 matches.]") &&
            gCap.includes("…") &&
            String(badRe).includes("bad pattern"),
        });
        return;
      }
      case "document-api-textapi-and-missing-module": {
        const { reach } = makeReach({ apiMode: "ok" });
        const apis = JSON.parse(txt(await runOperation(reach, "document_api", {}))) as { apis: { api: string }[] };
        const badInput = await runOperation(reach, "call_edit", { edit: "set_p", input: {} }).catch((e) => String(e));
        const refused = await runOperation(reach, "call_edit", { edit: "set_p", input: { text: "REFUSE" } }).catch((e) => String(e));
        const okOwn = txt(await runOperation(reach, "call_edit", { edit: "set_p", input: { text: "Done" } }));
        const unknownEdit = await runOperation(reach, "call_edit", { edit: "nope", input: {} }).catch((e) => String(e));
        const nonHtml = await runOperation(reach, "document_api", { path: "style.css" }).catch((e) => String(e));
        const { reach: rMiss } = makeReach({ apiMode: "missing" });
        const missMod = await runOperation(rMiss, "document_api", {}).catch((e) => String(e));
        const { reach: rText } = makeReach({ apiMode: "none" });
        const textApis = JSON.parse(txt(await runOperation(rText, "document_api", {}))) as { apis: { api: string }[] };
        const textOk = txt(
          await runOperation(rText, "call_edit", { edit: "replace_text", input: { selector: "#p1", find: "Alpha", text: "Omega" } })
        );
        const { doc: optOutDoc, reach: rOptOut } = makeReach({ apiMode: "none" });
        optOutDoc.transact(() => {
          putText(
            optOutDoc,
            "index.html",
            new Y.Text('<!doctype html><script type="module" src="/erga/canvas/canvas.js"></script><p id="p1">Alpha</p>')
          );
        });
        const optOutApis = JSON.parse(txt(await runOperation(rOptOut, "document_api", {}))) as { apis: { api: string }[] };
        const optOutTextErr = await runOperation(rOptOut, "call_edit", {
          edit: "replace_text",
          input: { selector: "#p1", find: "Alpha", text: "Omega" },
        }).catch((e) => String(e));
        const { doc: optOutOwnDoc, reach: rOptOutOwn } = makeReach({ apiMode: "ok" });
        optOutOwnDoc.transact(() => {
          putText(
            optOutOwnDoc,
            "index.html",
            new Y.Text(
              '<!doctype html><meta name="erga-api" content="api.js"><script type="module" src="/erga/canvas/canvas.js"></script><p id="p1">Alpha</p>'
            )
          );
        });
        const optOutOwnApis = JSON.parse(txt(await runOperation(rOptOutOwn, "document_api", {}))) as { apis: { api: string }[] };
        const optOutOwnOk = txt(await runOperation(rOptOutOwn, "call_edit", { edit: "set_p", input: { text: "Kept" } }));
        const optOutOwnTextErr = await runOperation(rOptOutOwn, "call_edit", {
          edit: "replace_text",
          input: { selector: "#p1", find: "Kept", text: "No" },
        }).catch((e) => String(e));
        observe("out", {
          ok:
            apis.apis.length === 2 &&
            apis.apis[0]!.api === "custom" &&
            String(badInput).includes("text is required") &&
            String(refused).includes("refused by api") &&
            okOwn.includes("Made custom's set_p") &&
            String(unknownEdit).includes('no edit named "nope"') &&
            String(nonHtml).includes("isn't a page") &&
            String(missMod).includes("no such file") &&
            textApis.apis.length === 1 &&
            textOk.includes("Edited index.html") &&
            optOutApis.apis.length === 0 &&
            String(optOutTextErr).includes("doesn't load Erga's text editor") &&
            optOutOwnApis.apis.length === 1 &&
            optOutOwnApis.apis[0]!.api === "custom" &&
            optOutOwnOk.includes("Made custom's set_p") &&
            String(optOutOwnTextErr).includes("doesn't load Erga's text editor") &&
            String(optOutOwnTextErr).includes("custom's edits: set_p"),
        });
        return;
      }
      case "diff-versions-context-and-path": {
        const { reach, setLastTurn } = makeReach();
        const d1 = txt(await runOperation(reach, "diff_versions", { context: 100 }));
        const dPath = txt(await runOperation(reach, "diff_versions", { from: "v1", to: "current", path: "./index.html", context: -5 }));
        const dSame = txt(await runOperation(reach, "diff_versions", { from: "now", to: "current" }));
        const dPathNone = txt(await runOperation(reach, "diff_versions", { from: "now", to: "current", path: "./index.html" }));
        setLastTurn(null);
        const noTurn = await runOperation(reach, "diff_versions", {}).catch((e) => String(e));
        const badVer = await runOperation(reach, "diff_versions", { from: "v999" }).catch((e) => String(e));
        const viewer = makeReach({ canEdit: false }).reach;
        const viewerErr = await runOperation(viewer, "diff_versions", {}).catch((e) => String(e));
        observe("out", {
          ok:
            d1.includes("where your last turn ended") &&
            d1.includes("4 file(s) differ") &&
            dPath.includes("in index.html: 1 file(s) differ") &&
            dSame.startsWith("No changes from current") &&
            dPathNone.startsWith("No changes in index.html from current") &&
            String(noTurn).includes("no last turn") &&
            String(badVer).includes('no version "v999"') &&
            String(viewerErr).includes("Only people who can edit"),
        });
        return;
      }
      case "open-page-and-unknown-and-validation": {
        const { reach } = makeReach({ canEdit: false });
        const opened = txt(await runOperation(reach, "open_page", { path: "sub/notes.html" }));
        const unknown = await runOperation(reach, "does_not_exist", {}).catch((e) => e);
        const viewRefused = await runOperation(reach, "write", { path: "a.txt", content: "x" }).catch((e) => String(e));
        const badArgs = await runOperation(reach, "read", { path: 123 }).catch((e) => String(e));
        observe("out", {
          ok:
            opened === "Opened sub/notes.html." &&
            unknown instanceof NoSuchOperation &&
            String(viewRefused).includes("can only view") &&
            String(badArgs).includes("Validation failed"),
        });
        return;
      }
      case "tree-ops-all-paths-and-nested-index": {
        const filesMap = new Map<string, string>([
          ["site/index.html", "<h1>Home</h1>"],
          ["about.html", "<h1>About</h1>"],
        ]);
        const folderSet = new Set<string>(["site", "empty"]);
        let failStore = false;
        const exists = (p: string): "file" | "folder" | null => {
          if (filesMap.has(p)) return "file";
          if (folderSet.has(p) || [...filesMap.keys()].some((k) => k.startsWith(p + "/"))) return "folder";
          return null;
        };
        const fakeRoom = {
          exists,
          create: (p: string, body: string) =>
            failStore ? Effect.fail(new StoreError({ message: "disk full" })) : Effect.sync(() => void filesMap.set(p, body)),
          mkdir: (p: string) => Effect.sync(() => void folderSet.add(p)),
          move: (from: string, to: string) =>
            Effect.sync(() => {
              if (filesMap.has(from)) {
                filesMap.set(to, filesMap.get(from)!);
                filesMap.delete(from);
              } else {
                folderSet.delete(from);
                folderSet.add(to);
                for (const [k, v] of [...filesMap.entries()]) {
                  if (k.startsWith(from + "/")) {
                    filesMap.delete(k);
                    filesMap.set(to + k.slice(from.length), v);
                  }
                }
              }
            }),
          remove: (p: string) =>
            Effect.sync(() => {
              filesMap.delete(p);
              folderSet.delete(p);
              for (const k of [...filesMap.keys()]) if (k.startsWith(p + "/")) filesMap.delete(k);
            }),
          texts: { needPaths: () => Effect.void },
        } as unknown as Room;
        const by = {
          act: { login: "ada" },
          author: { user: "ada", name: "Ada", color: "#000", kind: "person" },
          canEdit: () => true,
        } as Participant;
        const runT = (raw: unknown, extra?: { only?: string; unwait?: (p: string) => Promise<boolean> }) =>
          Effect.runPromise(Effect.result(runTreeOp(fakeRoom, raw, { by, index: "site/index.html", ...extra })));

        const badJson = await runT([]);
        const onlyErr = await runT({ op: "new_page", path: "x" }, { only: "index.html" });
        const newPage = await runT({ op: "new_page", path: "blog/post" });
        const newPageHtml = await runT({ op: "new_page", path: "blog/two.html" });
        const badExt = await runT({ op: "new_page", path: "bad.txt" });
        const dupPage = await runT({ op: "new_page", path: "blog/post.html" });
        const dupFolder = await runT({ op: "new_folder", path: "empty" });
        const underFile = await runT({ op: "new_folder", path: "about.html/sub" });
        const newFolder = await runT({ op: "new_folder", path: "docs" });
        const moveMissing = await runT({ op: "move", from: "ghost.html", to: "x.html" });
        const moveSelf = await runT({ op: "move", from: "about.html", to: "about" });
        const moveIntoSelf = await runT({ op: "move", from: "docs", to: "docs/sub" });
        const moveIndex = await runT({ op: "move", from: "site/index.html", to: "other.html" });
        const moveIndexFolder = await runT({ op: "move", from: "site", to: "archive" });
        const delIndexFolder = await runT({ op: "delete", path: "site" });
        const delIndex = await runT({ op: "delete", path: "site/index.html" });
        const delUnwait = await runT({ op: "delete", path: "pending.png" }, { unwait: async (p) => p === "pending.png" });
        const delMissing = await runT({ op: "delete", path: "ghost.html" });
        const moveOk = await runT({ op: "move", from: "about.html", to: "docs/team" });
        const moveFolder = await runT({ op: "move", from: "empty", to: "empty2" });
        const delOk = await runT({ op: "delete", path: "empty2" });
        const unknownOp = await runT({ op: "explode" });
        failStore = true;
        const storeFail = await runT({ op: "new_page", path: "fail.html" });

        observe("out", {
          ok:
            badJson._tag === "Failure" &&
            onlyErr._tag === "Failure" &&
            onlyErr.failure.status === 403 &&
            newPage._tag === "Success" &&
            newPage.success.op === "new_page" &&
            newPage.success.path === "blog/post.html" &&
            newPageHtml._tag === "Success" &&
            badExt._tag === "Failure" &&
            dupPage._tag === "Failure" &&
            dupPage.failure.status === 409 &&
            dupFolder._tag === "Failure" &&
            dupFolder.failure.message.includes("a folder") &&
            underFile._tag === "Failure" &&
            underFile.failure.status === 409 &&
            newFolder._tag === "Success" &&
            moveMissing._tag === "Failure" &&
            moveMissing.failure.status === 404 &&
            moveSelf._tag === "Success" &&
            moveSelf.success.op === "move" &&
            moveSelf.success.to === "about.html" &&
            moveIntoSelf._tag === "Failure" &&
            moveIndex._tag === "Failure" &&
            moveIndexFolder._tag === "Failure" &&
            delIndexFolder._tag === "Failure" &&
            delIndex._tag === "Failure" &&
            filesMap.has("site/index.html") &&
            delUnwait._tag === "Success" &&
            delMissing._tag === "Failure" &&
            delMissing.failure.status === 404 &&
            moveOk._tag === "Success" &&
            moveOk.success.op === "move" &&
            moveOk.success.to === "docs/team.html" &&
            moveFolder._tag === "Success" &&
            delOk._tag === "Success" &&
            unknownOp._tag === "Failure" &&
            unknownOp.failure instanceof TreeError &&
            storeFail._tag === "Failure" &&
            storeFail.failure.status === 500,
        });
        return;
      }
      default:
        observe("out", await driveMoreOps(c.scenario));
    }
  },
};

defineOracle<OpsScenario, OpsScenario, { ok: boolean }>({
  id: "workspace.operations",
  owns: ["document/api/operations.ts"],
  law: {
    id: "workspace.operations",
    statement:
      "runOperation and runTreeOp enforce permissions, schema validation, path normalization, glob safety, limits, version access, page APIs, and index-page/ancestor-folder protection across all operations.",
    authority: "document/api/operations.ts",
  },
  arbitrary: Arbitrary.schema(OpsScenarioSchema),
  histories: {
    fixedSeeds: [0],
    runs: 25,
    fixed: [
      { name: "read-text-and-offset-and-selector", history: { scenario: "read-text-and-offset-and-selector" } },
      { name: "read-glob-and-truncation", history: { scenario: "read-glob-and-truncation" } },
      { name: "read-version-and-viewer-refusal", history: { scenario: "read-version-and-viewer-refusal" } },
      { name: "read-image-limits-and-binary-fallback", history: { scenario: "read-image-limits-and-binary-fallback" } },
      { name: "edit-exact-and-changed-restore-variants", history: { scenario: "edit-exact-and-changed-restore-variants" } },
      { name: "edit-glob-mixed-selector-empty-and-nomatch", history: { scenario: "edit-glob-mixed-selector-empty-and-nomatch" } },
      { name: "write-text-base64-limits-and-kinds", history: { scenario: "write-text-base64-limits-and-kinds" } },
      { name: "grep-regex-literal-glob-and-100-cap", history: { scenario: "grep-regex-literal-glob-and-100-cap" } },
      { name: "document-api-textapi-and-missing-module", history: { scenario: "document-api-textapi-and-missing-module" } },
      { name: "diff-versions-context-and-path", history: { scenario: "diff-versions-context-and-path" } },
      { name: "open-page-and-unknown-and-validation", history: { scenario: "open-page-and-unknown-and-validation" } },
      { name: "tree-ops-all-paths-and-nested-index", history: { scenario: "tree-ops-all-paths-and-nested-index" } },
      ...MORE_OPS_SCENARIOS.map((scenario) => ({ name: scenario, history: { scenario } })),
    ],
  },
  targets: [realOpsTarget],
  model: () => ({ ok: true }),
  check: (_p, trace, expected) =>
    differs("workspace.operations", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});

// What an answer shows of a file is what the agent has seen of it (the cases: shown-lines.ts).
defineOracle<{ name: string }, { name: string }, { text: string }>({
  id: "workspace.shown-lines",
  owns: ["document/api/operations.ts", "document/room/workspace.ts"],
  law: {
    id: "workspace.shown-lines",
    statement:
      "An agent has seen the lines of a file that an answer showed it whole, as they are now, and no other line: a grep's matches, a part of a read (lines or an element), the nearest line of an edit that failed. Its next write changes nothing in a line that it writes as shown, and what others did in the lines that no answer showed stays.",
    authority: "document/api/operations.ts; document/room/workspace.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(SHOWN_CASE_NAMES) })),
  histories: { fixedSeeds: [0], runs: 5, fixed: SHOWN_CASE_NAMES.map((name) => ({ name, history: { name } })) },
  targets: [{ name: "real", kind: "real", drive: async (h, observe) => observe("text", await driveShown(h.name)) }],
  model: (h) => ({ text: SHOWN_CASES[h.name]!.text }),
  check: (_p, trace, expected) =>
    differs("workspace.shown-lines", "text", trace.find((o) => o.checkpoint === "text")?.value, expected) ?? pass,
});
