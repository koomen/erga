// Erga Oracles for Client Shell Uploads & Tree Files Drag/Drop:
//   - client/shell/uploads.ts
//   - client/shell/tree-files.ts
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import type { TreeHandle } from "../../../client/pages/pages-tree.ts";
import type { Shell } from "../../../client/shell/shell.ts";
import { DISMISS, type Raise } from "../../../shared/browser/alerts.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { flush, makeStubGlobals, mountEnv } from "./admin-dom-harness.ts";
import { withShellUiLock } from "./shell-ui-and-alerts.ts";

async function settle(): Promise<void> {
  await flush(30);
}

type UploadMods = {
  shell: typeof import("../../../client/shell/shell.ts");
  uploads: typeof import("../../../client/shell/uploads.ts");
  treeFiles: typeof import("../../../client/shell/tree-files.ts");
};
let cachedUploadMods: UploadMods | null = null;
async function getUploadMods(): Promise<UploadMods> {
  if (cachedUploadMods) return cachedUploadMods;
  const [shell, uploads, treeFiles] = await Promise.all([
    import("../../../client/shell/shell.ts"),
    import("../../../client/shell/uploads.ts"),
    import("../../../client/shell/tree-files.ts"),
  ]);
  cachedUploadMods = { shell, uploads, treeFiles };
  return cachedUploadMods;
}

class FakeXHR {
  static instances: FakeXHR[] = [];
  method = "";
  url = "";
  status = 200;
  responseText = "";
  aborted = false;
  sentBody: unknown = null;
  upload: { onprogress?: (e: { loaded: number; total: number }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  constructor() {
    FakeXHR.instances.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  send(body: unknown) {
    this.sentBody = body;
  }
  abort() {
    this.aborted = true;
  }
}

const UploadsCaseSchema = Schema.Struct({
  isAdmin: Schema.Boolean,
  mode: Schema.Literals(["upload-and-security", "errors-limit-and-retry", "agents-and-tree-files"]),
});
type UploadsHistory = typeof UploadsCaseSchema.Type;

defineOracle({
  id: "client.shell.uploads-and-tree-files",
  owns: ["client/shell/uploads.ts", "client/shell/tree-files.ts"],
  law: {
    id: "client-shell-uploads-and-tree-files-safety",
    statement:
      "mountUploads enforces strict path validation on page-originated add() (only images/* or files/* with no dot-segments, File instances, max 50), deduplicates names in addIn(), hashes non-empty files and uploads waiting blobs via XHR PUT /api/blobs/<hash> with progress and empty-file base64 shortcut, keeps admin-only set_setting(max_file_mb) gated strictly to the card's own raise button (never from page act()), removes waiting server writes on cancel without removing non-waiting paths or Undo-removed page elements, tracks awaits() for 10s after landing, manages remote agent pending files and neverCame timeouts; treeFiles shows/hides the drop-chip with singular/plural count and folder name, forwards dropped files to addIn(), appends pending rows, marks .pending/.et-pct/.et-track, and refreshes vs repaints on erga-uploads.",
    authority: "client/shell/uploads.ts, client/shell/tree-files.ts",
  },
  arbitrary: Arbitrary.schema(UploadsCaseSchema),
  histories: {
    fixedSeeds: [5003, 5004],
    runs: 6,
    fixed: [
      {
        name: "up-admin-upload-and-security",
        enters: ["up:upload-security"],
        history: { isAdmin: true, mode: "upload-and-security" },
      },
      {
        name: "up-user-upload-and-security",
        enters: ["up:upload-security"],
        history: { isAdmin: false, mode: "upload-and-security" },
      },
      {
        name: "up-admin-errors-limit-retry",
        enters: ["up:errors-limit"],
        history: { isAdmin: true, mode: "errors-limit-and-retry" },
      },
      {
        name: "up-user-errors-limit-retry",
        enters: ["up:errors-limit"],
        history: { isAdmin: false, mode: "errors-limit-and-retry" },
      },
      {
        name: "up-admin-agents-and-tree-files",
        enters: ["up:agents-tree"],
        history: { isAdmin: true, mode: "agents-and-tree-files" },
      },
      {
        name: "up-user-agents-and-tree-files",
        enters: ["up:agents-tree"],
        history: { isAdmin: false, mode: "agents-and-tree-files" },
      },
    ],
  },
  states: ["up:upload-security", "up:errors-limit", "up:agents-tree"],
  model: (h: UploadsHistory) => ({ mode: h.mode, failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: UploadsHistory, observe) => {
        const res = await withShellUiLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };
          FakeXHR.instances = [];
          const origCrypto = globalThis.crypto;
          const xhrStub = makeStubGlobals(["XMLHttpRequest", "crypto"]);
          xhrStub.set("XMLHttpRequest", FakeXHR);
          xhrStub.set("crypto", {
            getRandomValues: origCrypto.getRandomValues.bind(origCrypto),
            subtle: {
              digest: async (_alg: unknown, data: ArrayBuffer | ArrayBufferView) => {
                const h = new Bun.CryptoHasher("sha256");
                const view =
                  data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                h.update(view);
                const out = h.digest();
                return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
              },
            },
          });
          const toolCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
          let writeResponder: (body: Record<string, unknown>) => Promise<Response> | Response = (body) => {
            const files = Object.keys((body.files as Record<string, unknown>) ?? {});
            return Response.json({ ok: true, result: { waiting: files } });
          };
          let setSettingFails = false;
          const copied: string[] = [];
          const env = mountEnv({
            pathname: "/d/doc-1/",
            clipboard: {
              writeText: async (text: string) => {
                copied.push(text);
              },
            },
            fetch: async (url, init) => {
              const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
              const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              toolCalls.push({ name, body });
              if (name == "write") return writeResponder(body);
              if (name == "set_setting") {
                return setSettingFails
                  ? Response.json({ ok: false, error: "Admin only" }, { status: 403 })
                  : Response.json({ ok: true, result: {} });
              }
              return Response.json({ ok: true, result: {} });
            },
          });

          try {
            const mods = await getUploadMods();
            const alertHears = new Map<string, (action: string, row?: string) => void>();
            const raisedAlerts: Raise[] = [];
            const endedAlerts: Array<{ key: string; title?: string }> = [];
            const removedFromPage: string[] = [];
            const pageUploadsCalls: Array<{ files: unknown[]; landed: string[] }> = [];
            const uploadsOfCalls: Array<Record<string, unknown>> = [];
            const flashes: string[] = [];
            let treeEntries: Shell["treeEntries"] = [
              { path: "index.html", type: "page" },
              { path: "images/existing.png", type: "file" },
            ];
            const fakeShell = {
              docId: "doc-1",
              pagePath: "index.html",
              info: { maxFileMb: 10, userId: "ada" },
              get treeEntries() {
                return treeEntries;
              },
              people: { accountLinks: { admin: h.isAdmin } },
              toast: { flash: (t: string) => flashes.push(t) },
              alerts: {
                raise: (a: Raise, hear?: (action: string, row?: string) => void) => {
                  raisedAlerts.push(a);
                  if (hear) alertHears.set(a.key, hear);
                },
                row: () => {},
                end: (key: string, title?: string) => endedAlerts.push({ key, title }),
              },
              page: {
                uploads: (files: unknown[], landed: string[]) => pageUploadsCalls.push({ files, landed }),
                uploadsOf: (files: Record<string, unknown>) => uploadsOfCalls.push(files),
                removeUpload: (id: string) => removedFromPage.push(id),
              },
            } as unknown as Shell;

            const uploads = mods.uploads.mountUploads(fakeShell);
            fakeShell.uploads = uploads;

            // ============================================================ Mode 1: upload-and-security
            if (h.mode == "upload-and-security") {
              // Path validation rejects traversal, dot-segments, non-images/files roots, non-File objects!
              const dummyFile = new File(["hello"], "pic.png", { type: "image/png" });
              const rejected = uploads.add([
                { file: dummyFile, path: "../secret.txt" },
                { file: dummyFile, path: "images/.hidden.png" },
                { file: dummyFile, path: "scripts/evil.js" },
                { file: "not-a-file" as unknown as File, path: "images/a.png" },
              ]);

              // Valid upload with noPlace -> raises noPlace alert with Copy action -> copies path & flashes "Copied"!
              const added = uploads.add([{ file: dummyFile, path: "images/pic.png", noPlace: "Not editable here" }], { x: 10, y: 20 });
              await settle();
              const noPlaceAlert = raisedAlerts.find((a) => a.actions?.some((x) => x.id == "copy"));
              if (noPlaceAlert) alertHears.get(noPlaceAlert.key)?.("copy");
              await settle();
              const xhr = FakeXHR.instances[0];
              const awaitingDuring = uploads.awaits("images/pic.png") == "yes";
              const awaitingExisting = uploads.awaits("images/existing.png") == "no";
              const awaitingUnknown = uploads.awaits("images/never.png") == "maybe";
              // Progress & XHR 200 -> landed!
              env.setPerfNow(1500);
              xhr?.upload.onprogress?.({ loaded: 3, total: 5 });
              const pendingMid = uploads.pending()["images/pic.png"] ?? 0;
              if (xhr) {
                xhr.status = 200;
                xhr.onload?.();
              }
              await settle();
              const awaitingRightAfter = uploads.awaits("images/pic.png") == "yes";
              await env.clock.advance(11_000);
              const awaitingExpired = uploads.awaits("images/pic.png") == "maybe";

              // Empty file (size 0): sends { base64: "" } and skips XHR PUT!
              const xhrCountBeforeEmpty = FakeXHR.instances.length;
              writeResponder = () => Response.json({ ok: true, result: { waiting: [] } });
              const emptyPaths = uploads.addIn("images", [new File([], "existing.png", { type: "image/png" })]);
              await settle();
              const emptyWrite = toolCalls.find((c) => c.name == "write" && emptyPaths[0]! in (c.body.files as object));
              const emptyOk =
                emptyPaths[0] == "images/existing-2.png" && // deduped against treeEntries!
                FakeXHR.instances.length == xhrCountBeforeEmpty &&
                JSON.stringify((emptyWrite?.body.files as Record<string, unknown>)?.[emptyPaths[0]!]) == '{"base64":""}';

              // Security invariant: page-originated act(path, "raise") NEVER calls set_setting!
              uploads.act("images/pic.png", "raise");
              await settle();
              const noPageSetSetting = !toolCalls.some((c) => c.name == "set_setting");

              // Undo ("gone") cancels in-flight upload WITHOUT calling shell.page.removeUpload, and calls rm for waiting write!
              writeResponder = (body) => Response.json({ ok: true, result: { waiting: Object.keys(body.files as object) } });
              uploads.add([{ file: new File(["bytes"], "undo.png", { type: "image/png" }), path: "images/undo.png" }]);
              await settle();
              const undoXhr = FakeXHR.instances.at(-1)!;
              uploads.act("images/undo.png", "gone");
              await settle();
              const undoOk =
                !!undoXhr?.aborted &&
                !removedFromPage.includes("images/undo.png") &&
                toolCalls.some((c) => c.name == "rm" && c.body.path == "images/undo.png");

              // asked() resets given & resends uploadsOf
              const uploadsOfBefore = uploadsOfCalls.length;
              uploads.asked();

              const ok =
                check("rejected", rejected === false) &&
                check("added", added === true) &&
                check("copied", copied.includes("images/pic.png")) &&
                check("flashed", flashes.includes("Copied")) &&
                check("xhr-method", xhr?.method == "PUT") &&
                check("xhr-url", !!xhr?.url.startsWith(`${mods.shell.BASE}/api/blobs/`)) &&
                check("awaitingDuring", awaitingDuring) &&
                check("awaitingExisting", awaitingExisting) &&
                check("awaitingUnknown", awaitingUnknown) &&
                check("pendingMid", pendingMid > 0) &&
                check("awaitingRightAfter", awaitingRightAfter) &&
                check("awaitingExpired", awaitingExpired) &&
                check("emptyOk", emptyOk) &&
                check("noPageSetSetting", noPageSetSetting) &&
                check("undoOk", undoOk) &&
                check("uploadsOf", uploadsOfCalls.length == uploadsOfBefore + 1) &&
                check("ergaUploads", typeof (env.win as unknown as Window).ergaUploads?.addIn == "function");
              if (ok) observe("reach", "up:upload-security");
              return { mode: h.mode, failed: bad };
            }

            // ============================================================ Mode 2: errors-limit-and-retry
            if (h.mode == "errors-limit-and-retry") {
              // 1. Server refuses file for max_file_mb -> admin card button calls set_setting(max_file_mb); non-admin cannot!
              const bigFile = new File([new Uint8Array(1024)], "big.bin");
              writeResponder = () =>
                Response.json({
                  ok: true,
                  result: {
                    refused: [{ path: "files/big.bin", why: "Too big", limit: { setting: "max_file_mb", value: 10 } }],
                  },
                });
              uploads.add([{ file: bigFile, path: "files/big.bin" }]);
              await settle();
              const bigAlert = raisedAlerts.find((a) => a.key.includes("files/big.bin"));
              // Switch writeResponder to accept after limit raised (or fail set_setting if we test error first)
              writeResponder = () => Response.json({ ok: true, result: { waiting: [] } });
              if (bigAlert) alertHears.get(bigAlert.key)?.("raise", "files/big.bin");
              await settle();
              const raiseCall = toolCalls.find((c) => c.name == "set_setting");
              const limitRaiseOk = h.isAdmin ? raiseCall?.body.key == "max_file_mb" : raiseCall === undefined;

              // If admin, also test set_setting failure raises upload:limit error alert!
              let limitErrOk = true;
              if (h.isAdmin) {
                setSettingFails = true;
                writeResponder = () =>
                  Response.json({
                    ok: true,
                    result: { refused: [{ path: "files/big2.bin", why: "Too big", limit: { setting: "max_file_mb", value: 10 } }] },
                  });
                uploads.add([{ file: new File([new Uint8Array(1024)], "big2.bin"), path: "files/big2.bin" }]);
                await settle();
                const big2Alert = raisedAlerts.find((a) => a.key.includes("files/big2.bin"));
                if (big2Alert) alertHears.get(big2Alert.key)?.("raise", "files/big2.bin");
                await settle();
                limitErrOk = raisedAlerts.some((a) => a.key == "upload:limit" && a.detail == "Admin only");
                setSettingFails = false;
              }

              // 2. XHR 404 gone -> re-checks after pause -> XHR 403 refused + cancel (NEVER calls rm for non-waiting refused file!) + DISMISS hides until act("raise")!
              writeResponder = (body) => Response.json({ ok: true, result: { waiting: Object.keys(body.files as object) } });
              uploads.add([{ file: new File(["abc"], "err.txt"), path: "files/err.txt" }]);
              await settle();
              const xhr404 = FakeXHR.instances.at(-1)!;
              xhr404.status = 404;
              xhr404.responseText = "not waiting";
              xhr404.onload?.();
              const writesBefore404Resume = toolCalls.filter((c) => c.name == "write").length;
              await env.clock.advance(1100);
              await settle();
              const retriedAfter404 = toolCalls.filter((c) => c.name == "write").length > writesBefore404Resume;
              const errXhr = FakeXHR.instances.at(-1)!;
              errXhr.status = 403;
              errXhr.responseText = JSON.stringify({ error: "Policy denied" });
              errXhr.onload?.();
              await settle();
              const errAlert = raisedAlerts.find((a) => a.key.includes("files/err.txt"));
              // Dismiss alert from card, then act("raise") re-opens it, then cancel removes from page!
              if (errAlert) alertHears.get(errAlert.key)?.(DISMISS);
              const raisedBeforeReopen = raisedAlerts.length;
              uploads.act("files/err.txt", "raise");
              const reopenedOk = raisedAlerts.length > raisedBeforeReopen;
              uploads.act("files/err.txt", "cancel");
              await settle();
              const cancelRemovedPage = removedFromPage.includes("files/err.txt");

              // 3. Space limit refusal (max_project_gb) + cancel NEVER calls rm (non-waiting file!)
              writeResponder = () =>
                Response.json({
                  ok: true,
                  result: {
                    refused: [{ path: "files/space.bin", why: "Full", limit: { setting: "max_project_gb", value: 1, used: 1 } }],
                  },
                });
              uploads.add([{ file: new File(["x"], "space.bin"), path: "files/space.bin" }]);
              await settle();
              const spaceRefusedOk = raisedAlerts.some((a) => a.key.includes("files/space.bin"));
              uploads.act("files/space.bin", "cancel");
              await settle();
              const refusedCancelNoRm = !toolCalls.some((c) => c.name == "rm" && c.body.path == "files/space.bin");

              // 4. Unreadable file -> refused with "The browser can't read this file."
              const badReadFile = new File(["z"], "bad.bin");
              badReadFile.arrayBuffer = () => Promise.reject(new Error("EIO"));
              uploads.add([{ file: badReadFile, path: "files/bad.bin" }]);
              await settle();
              const unreadableOk = raisedAlerts.some(
                (a) => a.key.includes("files/bad.bin") && (a.detail?.includes("can't read this file") ?? false)
              );

              // 5. Server 500 on write -> pause & retry; network lost (fetch throws) while offline -> waits for window "online" event!
              let writeMode: "500" | "throw" | "have" = "500";
              writeResponder = () => {
                if (writeMode == "500") return Response.json({ ok: false, error: "Server busy" }, { status: 500 });
                if (writeMode == "throw") return Promise.reject(new Error("offline"));
                return Response.json({ ok: true, result: { waiting: [] } });
              };
              uploads.add([{ file: new File(["retry"], "flaky.txt"), path: "files/flaky.txt" }]);
              await settle();
              writeMode = "throw";
              (navigator as unknown as { onLine: boolean }).onLine = false;
              await env.clock.advance(1100);
              await settle();
              // Still offline after AGAIN_MS (3000ms): does NOT retry until window dispatches "online"!
              const writesBeforeOnline = toolCalls.filter((c) => c.name == "write").length;
              await env.clock.advance(3500);
              await settle();
              const waitedWhileOffline = toolCalls.filter((c) => c.name == "write").length == writesBeforeOnline;
              writeMode = "have";
              (navigator as unknown as { onLine: boolean }).onLine = true;
              env.winEl.dispatch("online");
              await settle();
              const landedAfterOnline = toolCalls.filter((c) => c.name == "write").length > writesBeforeOnline;

              // 6. XHR onerror (lost) + cancel-all batch + 500ms painting timer
              writeResponder = (body) => Response.json({ ok: true, result: { waiting: Object.keys(body.files as object) } });
              uploads.add([
                { file: new File(["b1"], "b1.txt"), path: "files/b1.txt" },
                { file: new File(["b2"], "b2.txt"), path: "files/b2.txt" },
              ]);
              await settle();
              const batchXhr = FakeXHR.instances.at(-1)!;
              // 500ms painting timer triggers show() while sending
              const pageCallsBeforePaint = pageUploadsCalls.length;
              await env.clock.advance(600);
              const paintTimerTicked = pageUploadsCalls.length > pageCallsBeforePaint;
              batchXhr.onerror?.();
              const batchAlert = [...raisedAlerts].reverse().find((a) => a.key.startsWith("upload:") && a.key != "upload:limit");
              if (batchAlert) alertHears.get(batchAlert.key)?.("cancel-all");
              await settle();
              const cancelAllOk = removedFromPage.includes("files/b1.txt") && removedFromPage.includes("files/b2.txt");

              const ok =
                check("limitRaiseOk", limitRaiseOk) &&
                check("limitErrOk", limitErrOk) &&
                check("retriedAfter404", retriedAfter404) &&
                check("reopenedOk", reopenedOk) &&
                check("cancelRemovedPage", cancelRemovedPage) &&
                check("spaceRefusedOk", spaceRefusedOk) &&
                check("refusedCancelNoRm", refusedCancelNoRm) &&
                check("unreadableOk", unreadableOk) &&
                check("waitedWhileOffline", waitedWhileOffline) &&
                check("landedAfterOnline", landedAfterOnline) &&
                check("paintTimerTicked", paintTimerTicked) &&
                check("cancelAllOk", cancelAllOk);
              if (ok) observe("reach", "up:errors-limit");
              return { mode: h.mode, failed: bad };
            }

            // ============================================================ Mode 3: agents-and-tree-files
            // 1. Remote agent uploads via uploads.heard(): progress -> completes (present in treeEntries -> "1 file uploaded"), taken back (absent -> undefined), and timeout -> neverCame!
            uploads.heard({
              "images/agent1.png": { login: "ada", name: "Ada", via: "mcp", size: 1000, got: 400, until: env.clock.now() + 5000 },
              "images/agent2.png": { login: "bob", name: "Bob", via: "mcp", size: 1000, got: 100, until: env.clock.now() + 3000 },
              "images/agent3.png": { login: "bob", name: "Bob", via: "mcp", size: 1000, got: 100, until: env.clock.now() + 5000 },
            });
            const agentRaised = raisedAlerts.some((a) => a.key.includes("images/agent1.png"));
            // Advance progress on agent1
            env.setPerfNow(2000);
            uploads.heard({
              "images/agent1.png": { login: "ada", name: "Ada", via: "mcp", size: 1000, got: 800, until: env.clock.now() + 5000 },
              "images/agent2.png": { login: "bob", name: "Bob", via: "mcp", size: 1000, got: 100, until: env.clock.now() + 3000 },
              "images/agent3.png": { login: "bob", name: "Bob", via: "mcp", size: 1000, got: 100, until: env.clock.now() + 5000 },
            });
            // agent1 lands in treeEntries and leaves others -> ends with "1 file uploaded"; agent3 leaves without landing -> ends with undefined!
            treeEntries = [...treeEntries, { path: "images/agent1.png", type: "file" }];
            uploads.heard({
              "images/agent2.png": { login: "bob", name: "Bob", via: "mcp", size: 1000, got: 100, until: env.clock.now() + 3000 },
            });
            const agentEndedOk =
              endedAlerts.some((e) => e.title == "1 file uploaded") &&
              endedAlerts.some((e) => e.key.includes("images/agent3.png") && e.title === undefined);
            // agent2 times out -> neverCame alert raised with "remove" action!
            await env.clock.advance(4000);
            const neverAlert = raisedAlerts.find(
              (a) => a.title.includes("agent2.png") || a.detail?.includes("agent2.png") || a.rows?.some((r) => r.id == "images/agent2.png")
            );
            if (neverAlert) alertHears.get(neverAlert.key)?.("remove");
            const neverOk = neverAlert != null;

            // 2. tree-files.ts (treeFiles): over -> drop-chip singular/plural + dir/top-folder + null row hide + 300ms hide; drop -> addIn; with/mark; erga-uploads refresh({quiet:true}) vs paint!
            const treeRoot = env.doc.createElement("div");
            env.body.append(treeRoot);
            const refreshes: Array<{ quiet?: boolean } | undefined> = [];
            const fakeTree = {
              element: treeRoot as unknown as HTMLElement,
              refresh: async (opts?: { quiet?: boolean }) => {
                refreshes.push(opts);
              },
            } as unknown as TreeHandle;
            const tf = mods.treeFiles.treeFiles(fakeShell, () => fakeTree);
            // drop before any over() (when chip == null) is safe
            tf.drop("images", { dataTransfer: { files: [], items: [] } } as unknown as DragEvent);
            await settle();

            const folderRow = env.doc.createElement("div");
            folderRow.rect = { top: 100, left: 10, right: 200, bottom: 130, width: 190, height: 30 };
            const dt1 = { dropEffect: "", items: [{ kind: "file" }], files: [] };
            tf.over("images", folderRow as unknown as Element, { dataTransfer: dt1 } as unknown as DragEvent);
            const chip = env.body.querySelector(".drop-chip")!;
            const chip1Ok =
              chip.tag == "div" &&
              dt1.dropEffect == "copy" &&
              !chip.hidden &&
              chip.dataset.says == "Add 1 fileto images/" &&
              chip.querySelector("span")?.textContent == "to images/" &&
              chip.style.cssText == "left:214px;top:103px";

            // over() with null row hides chip!
            tf.over("images", null, { dataTransfer: dt1 } as unknown as DragEvent);
            const nullRowHidChip = chip.hidden === true;

            const dt2 = { dropEffect: "", items: [{ kind: "file" }, { kind: "file" }], files: [] };
            tf.over("", folderRow as unknown as Element, { dataTransfer: dt2 } as unknown as DragEvent);
            const chip2Ok = chip.dataset.says == "Add 2 filesto the top folder" && !chip.hidden;
            await env.clock.advance(350);
            const chipAutoHidden = chip.hidden === true;

            // drop hides chip, forwards files to uploads.addIn, and triggers tree.refresh({ quiet: true }) on new pending path!
            const refBeforeDrop = refreshes.length;
            tf.over("images", folderRow as unknown as Element, { dataTransfer: dt1 } as unknown as DragEvent);
            const dropFile = new File(["pic"], "dropped.png", { type: "image/png" });
            tf.drop("images", { dataTransfer: { files: [dropFile], items: [] } } as unknown as DragEvent);
            await settle();
            const dropHidChip = chip.hidden === true;
            const dropRefreshedQuiet = refreshes.length > refBeforeDrop && refreshes.at(-1)?.quiet === true;
            const dropPending = uploads.pending();
            const dropPath = Object.keys(dropPending).find((p) => p.includes("dropped.png"))!;

            // with() appends pending files not already in list; mark() skips non-pending paths and marks pending row with span.et-pct + i.et-track!
            const merged = tf.with([{ path: "index.html", type: "page" }]);
            const withHasPending = merged.some((e) => e.path == dropPath && e.type == "file");
            const nonPendingRow = env.doc.createElement("div");
            tf.mark(nonPendingRow as unknown as HTMLElement, "index.html");
            const nonPendingSkipped = !nonPendingRow.classList.contains("pending");
            const pendingRow = env.doc.createElement("div");
            pendingRow.className = "et-row";
            pendingRow.dataset.path = dropPath;
            treeRoot.append(pendingRow);
            tf.mark(pendingRow as unknown as HTMLElement, dropPath);
            const markedOk =
              pendingRow.classList.contains("pending") &&
              pendingRow.draggable === false &&
              pendingRow.querySelector("span.et-pct")?.textContent == "0%" &&
              pendingRow.querySelector("i.et-track") != null &&
              pendingRow.style["--p"] == "0";
            // Progress change on same pending path -> repaints .et-pct and --p in place WITHOUT calling tree.refresh()!
            const refBeforeProgress = refreshes.length;
            const dropXhr = FakeXHR.instances.at(-1)!;
            env.setPerfNow(2500);
            dropXhr.upload.onprogress?.({ loaded: 2, total: 3 });
            const repaintedInPlace =
              refreshes.length == refBeforeProgress &&
              pendingRow.querySelector("span.et-pct")!.textContent != "0%" &&
              pendingRow.style["--p"] != "0";

            const ok =
              check("agentRaised", agentRaised) &&
              check("agentEndedOk", agentEndedOk) &&
              check("neverOk", neverOk) &&
              check("chip1Ok", chip1Ok) &&
              check("nullRowHidChip", nullRowHidChip) &&
              check("chip2Ok", chip2Ok) &&
              check("chipAutoHidden", chipAutoHidden) &&
              check("dropHidChip", dropHidChip) &&
              check("dropRefreshedQuiet", dropRefreshedQuiet) &&
              check("dropPath", !!dropPath) &&
              check("withHasPending", withHasPending) &&
              check("nonPendingSkipped", nonPendingSkipped) &&
              check("markedOk", markedOk) &&
              check("repaintedInPlace", repaintedInPlace);
            if (ok) observe("reach", "up:agents-tree");
            return { mode: h.mode, failed: bad };
          } finally {
            env.restore();
            xhrStub.restore();
          }
        });
        observe("uploads", res);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "uploads")?.value;
    return differs("client-shell-uploads-and-tree-files-safety", "uploads", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "uploads-traversal-path-accepted-caught",
      law: "client-shell-uploads-and-tree-files-safety",
      history: "up-admin-upload-and-security",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "uploads" ? { ...o, value: { mode: "upload-and-security", failed: ["rejected"] } } : o)),
    },
  ],
});
