// Oracle for /documents page script:
//   - client/inline/documents.ts
// Imported by dev/oracles/client/client-machines.oracle.test.ts.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import docs from "../../../client/inline/documents.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { type DomEl, makeEnv, mkEv } from "./inline-dom-harness.ts";

const DocsCaseSchema = Schema.Literals(["delete-move-and-counts", "share-asks-and-clipboard", "tree-preload-refresh-and-warm"]);
const DocsHistorySchema = Schema.Struct({
  kind: DocsCaseSchema,
  failOp: Schema.Boolean,
  speculate: Schema.Boolean,
});
type DocsHistory = typeof DocsHistorySchema.Type;

async function flushMicrotasks(n = 6) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function buildDocsPage(doc: ReturnType<typeof makeEnv>["doc"], rows: Array<{ id: string; title: string; disk?: boolean; edit?: boolean }>) {
  const curScript = doc.createElement("script");
  curScript.nonce = "nonce-xyz";
  doc.currentScript = curScript;

  const findBox = doc.createElement("input");
  findBox.className = "find";
  const count = doc.createElement("p");
  count.id = "documents-count";
  const labels = doc.createElement("div");
  labels.className = "labels";
  const empty = doc.createElement("p");
  empty.className = "empty";
  const none = doc.createElement("p");
  none.id = "documents-none";

  const list = doc.createElement("ol");
  list.className = "rows";
  list.setAttribute("data-live-kind", "doc");
  list.setAttribute("data-live-view", "documents");
  list.setAttribute("data-live-at", "10000");

  for (const r of rows) {
    const li = doc.createElement("li");
    li.setAttribute("data-live", `doc:${r.id}`);
    const twist = doc.createElement("button");
    twist.className = "twist";
    twist.setAttribute("data-id", r.id);
    twist.setAttribute("data-base", `/d/${r.id}`);
    twist.setAttribute("data-title", r.title);
    if (r.edit !== false) twist.setAttribute("data-edit", "");
    const a = doc.createElement("a");
    a.className = "doc";
    a.href = `https://app.example.com/d/${r.id}#edit`;
    a.textContent = r.title;
    const shareBtn = doc.createElement("button");
    shareBtn.className = "share";
    shareBtn.setAttribute("data-id", r.id);
    shareBtn.setAttribute("data-title", r.title);
    shareBtn.setAttribute("data-address", `/d/${r.id}`);
    const moveBtn = doc.createElement("button");
    moveBtn.className = "move";
    moveBtn.setAttribute("data-op", "archive_document");
    moveBtn.setAttribute("data-id", r.id);
    const delForm = doc.createElement("form");
    delForm.setAttribute("data-title", r.title);
    if (r.disk) delForm.setAttribute("data-disk", "");
    const idInput = doc.createElement("input");
    idInput.name = "id";
    idInput.value = r.id;
    delForm.append(idInput);
    li.append(twist, a, shareBtn, moveBtn, delForm);
    list.append(li);
  }

  // Share dialog
  const share = doc.createElement("dialog");
  share.id = "share";
  share.setAttribute("data-me", "ada");
  const h2 = doc.createElement("h2");
  const people = doc.createElement("ul");
  people.className = "people";
  const addForm = doc.createElement("form");
  addForm.className = "add";
  const addInput = doc.createElement("input");
  addInput.name = "who";
  addForm.append(addInput);
  const anyoneWrap = doc.createElement("div");
  anyoneWrap.className = "anyone";
  const anyone = doc.createElement("select");
  anyone.id = "share-anyone";
  anyoneWrap.append(anyone);
  const hint = doc.createElement("p");
  hint.id = "share-hint";
  const copyBtn = doc.createElement("button");
  copyBtn.className = "copy";
  const doneBtn = doc.createElement("button");
  doneBtn.className = "done";
  share.append(h2, people, addForm, anyoneWrap, hint, copyBtn, doneBtn);

  // Access requests list
  const asks = doc.createElement("ul");
  asks.className = "asks";
  const ask1 = doc.createElement("li");
  ask1.setAttribute("data-doc", "d1");
  ask1.setAttribute("data-login", "bob");
  const askShare = doc.createElement("button");
  askShare.className = "share";
  const askDecline = doc.createElement("button");
  askDecline.className = "decline";
  ask1.append(askShare, askDecline);
  const ask2 = doc.createElement("li");
  ask2.setAttribute("data-doc", "d2");
  ask2.setAttribute("data-login", "carol");
  const ask2Decline = doc.createElement("button");
  ask2Decline.className = "decline";
  ask2.append(ask2Decline);
  asks.append(ask1, ask2);

  doc.body.append(findBox, count, labels, empty, none, list, share, asks);
  return { findBox, count, labels, empty, none, list, share, h2, hint, copyBtn, doneBtn, asks, ask1, askShare, ask2, ask2Decline };
}

let cachedOkTreePath: string | null = null;
async function getOkTreePath(): Promise<string> {
  if (!cachedOkTreePath) {
    const dir = mkdtempSync(join(tmpdir(), "erga-docs-tree-ok-"));
    cachedOkTreePath = join(dir, "tree-ok.js");
    writeFileSync(cachedOkTreePath, "export default 1;\n");
    await import(cachedOkTreePath);
  }
  return cachedOkTreePath;
}

defineOracle({
  id: "client.inline.documents-list",
  owns: ["client/inline/documents.ts"],
  law: {
    id: "client-documents-list-operations",
    statement:
      "documents.ts confirms deletes (with disk-aware wording), optimistically hides rows during delete/archive and restores with alert on error while forgetting drafts on delete, wires the share dialog and clipboard fallback, resolves access-request Share/Decline buttons via share_document, caches tree ls readAhead and open/kept session state, refreshes visible open trees on visibilitychange and interval, and rate-limits nonced speculationrules prefetch plus one-time editor prefetch.",
    authority: "client/inline/documents.ts",
  },
  arbitrary: Arbitrary.schema(DocsHistorySchema),
  histories: {
    fixedSeeds: [4207, 4208],
    runs: 8,
    fixed: [
      {
        name: "docs-delete-move-counts-ok",
        enters: ["docs:delete-move", "docs:counts"],
        history: { kind: "delete-move-and-counts", failOp: false, speculate: true },
      },
      {
        name: "docs-delete-move-error-rollback",
        enters: ["docs:delete-move"],
        history: { kind: "delete-move-and-counts", failOp: true, speculate: false },
      },
      {
        name: "docs-share-asks-clipboard-ok",
        enters: ["docs:share-asks"],
        history: { kind: "share-asks-and-clipboard", failOp: false, speculate: true },
      },
      {
        name: "docs-share-asks-private-ok",
        enters: ["docs:share-asks"],
        history: { kind: "share-asks-and-clipboard", failOp: false, speculate: false },
      },
      {
        name: "docs-share-asks-error",
        enters: ["docs:share-asks"],
        history: { kind: "share-asks-and-clipboard", failOp: true, speculate: false },
      },
      {
        name: "docs-tree-preload-and-warm-speculate",
        enters: ["docs:tree", "docs:warm"],
        history: { kind: "tree-preload-refresh-and-warm", failOp: false, speculate: true },
      },
      {
        name: "docs-tree-error-and-no-speculate",
        enters: ["docs:tree", "docs:warm"],
        history: { kind: "tree-preload-refresh-and-warm", failOp: true, speculate: false },
      },
    ],
  },
  states: ["docs:delete-move", "docs:counts", "docs:share-asks", "docs:tree", "docs:warm"],
  model: (h: DocsHistory) => ({ outcome: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const okTreePath = await getOkTreePath();
        const badTreePath = `/nonexistent/erga-missing-tree-${h.speculate ? 1 : 0}.js`;

        const toolCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
        let failTools = h.failOp;
        const env = makeEnv({
          origin: "https://app.example.com",
          pathname: "/documents",
          search: "",
          hash: "",
          confirmResult: true,
          clipboardThrows: h.failOp,
          speculationSupported: h.speculate,
          initialStorage: {
            "erga:agent-draft:d1:ada:embedded": "half-typed-1",
            "erga:agent-draft:d2:ada:embedded": "half-typed-2",
          },
          initialSession: h.kind == "tree-preload-refresh-and-warm" ? { "erga:docs-open": JSON.stringify(["d1"]) } : {},
          fetchHandler: async (url, init) => {
            const name = decodeURIComponent(url.split("/api/tools/")[1]?.split("?")[0] ?? "");
            const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            toolCalls.push({ name, body });
            if (failTools) return new Response(JSON.stringify({ ok: false, error: `Denied ${name}` }), { status: 403 });
            if (name == "ls")
              return new Response(
                JSON.stringify({
                  ok: true,
                  result: { entries: [{ path: "index.html" }], canEdit: true, access: { permissions: [], publicSharing: h.speculate } },
                }),
                { status: 200 }
              );
            if (name == "list_shares")
              return new Response(JSON.stringify({ ok: true, result: { shares: [], publicSharing: true, anyone: "none" } }), {
                status: 200,
              });
            return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
          },
        });

        const viewAc = new AbortController();
        (globalThis as Record<string, unknown>).ergaView = { signal: viewAc.signal };
        let outcome = "bad";
        try {
          if (h.kind == "delete-move-and-counts") {
            const ui = buildDocsPage(env.doc, [
              { id: "d1", title: "Alpha Note", disk: false },
              { id: "d2", title: "Disk Folder", disk: true },
            ]);
            docs({ close: "x", tree: okTreePath, query: "", editor: ["/ed.js"] });

            // Find filter updates counts + empty-match message
            ui.findBox.value = "nomatch";
            ui.findBox.dispatchEvent(mkEv("input", { target: ui.findBox }));
            const noMatchOk =
              ui.count.textContent == "0 of 2 documents" &&
              ui.labels.hidden &&
              !ui.none.hidden &&
              ui.none.textContent == "No documents match “nomatch”.";

            ui.findBox.value = "alpha";
            ui.findBox.dispatchEvent(mkEv("input", { target: ui.findBox }));
            const oneMatchOk = ui.count.textContent == "1 of 2 documents" && !ui.labels.hidden && ui.none.hidden;

            ui.findBox.value = "";
            ui.findBox.dispatchEvent(mkEv("input", { target: ui.findBox }));
            if (noMatchOk && oneMatchOk) observe("reach", "docs:counts");

            // Cancel delete on disk row leaves row intact and checks disk prompt wording
            const row1 = ui.list.children[0]!;
            const row2 = ui.list.children[1]!;
            const form1 = row1.querySelector("form")!;
            const form2 = row2.querySelector("form")!;
            env.confirmResult = false;
            form2.dispatchEvent(mkEv("submit", { target: form2 }));
            await flushMicrotasks();
            const cancelOk =
              env.confirms[0]?.includes("Take “Disk Folder” off your list? Its files stay where they are.") &&
              !row2.hidden &&
              toolCalls.length == 0;

            // Confirm delete on row1
            env.confirmResult = true;
            form1.dispatchEvent(mkEv("submit", { target: form1 }));
            const hiddenImmediately = row1.hidden === true;
            await flushMicrotasks();
            const singularAfterOne = h.failOp ? true : ui.count.textContent == "1 document";

            // Move (archive) row2
            const move2 = row2.querySelector("button.move")!;
            move2.click();
            await flushMicrotasks();
            const delCall = toolCalls.find((c) => c.name == "delete_document");
            const arcCall = toolCalls.find((c) => c.name == "archive_document");

            const opOk = h.failOp
              ? hiddenImmediately &&
                !row1.hidden &&
                !row2.hidden &&
                env.alerts.some((a) => a.includes("Denied delete_document")) &&
                env.alerts.some((a) => a.includes("Denied archive_document")) &&
                env.storage.has("erga:agent-draft:d1:ada:embedded") &&
                env.storage.has("erga:agent-draft:d2:ada:embedded")
              : hiddenImmediately &&
                singularAfterOne &&
                delCall?.body.document == "d1" &&
                arcCall?.body.document == "d2" &&
                !ui.list.children.includes(row1) &&
                !ui.list.children.includes(row2) &&
                ui.count.hidden &&
                ui.list.hidden &&
                !ui.empty.hidden &&
                ui.findBox.hidden &&
                !env.storage.has("erga:agent-draft:d1:ada:embedded") &&
                env.storage.has("erga:agent-draft:d2:ada:embedded") &&
                env.confirms[1]?.includes("Delete “Alpha Note”? This can't be undone.");
            if (cancelOk && opOk) observe("reach", "docs:delete-move");
            if (noMatchOk && oneMatchOk && cancelOk && opOk) outcome = h.kind;
          } else if (h.kind == "share-asks-and-clipboard") {
            const shareDocId = `d1-${h.speculate ? "pub" : "priv"}-${h.failOp ? "err" : "ok"}`;
            const ui = buildDocsPage(env.doc, [{ id: shareDocId, title: "Spec Doc" }]);
            docs({ close: "x", tree: okTreePath, query: "", editor: ["/ed.js"] });

            // Open share dialog
            const shareBtn = ui.list.children[0]!.querySelector("button.share")!;
            shareBtn.click();
            await flushMicrotasks();
            const anyoneHiddenOk = h.failOp ? true : ui.share.querySelector(".anyone")!.hidden == !h.speculate;
            const openedShare = ui.share.open && ui.h2.textContent == "Share “Spec Doc”" && anyoneHiddenOk;

            // Copy link (both clipboard success and fallback on clipboard throw)
            ui.copyBtn.click();
            await flushMicrotasks();
            const copyUrl = `https://app.example.com/d/${shareDocId}`;
            const copyOk = h.failOp
              ? ui.hint.textContent == copyUrl
              : env.clipboardWrites[0] == copyUrl && ui.hint.textContent == `Link copied: ${copyUrl}`;

            // Done closes dialog
            ui.doneBtn.click();
            const closedShare = !ui.share.open;

            // Access requests: Share -> viewer, Decline -> none, removes empty ul.asks on success, restores disabled on error
            ui.askShare.click();
            await flushMicrotasks();
            ui.ask2Decline.click();
            await flushMicrotasks();
            const shareCall = toolCalls.find((c) => c.name == "share_document" && c.body.login == "bob");
            const declineCall = toolCalls.find((c) => c.name == "share_document" && c.body.login == "carol");
            const asksOk = h.failOp
              ? !ui.askShare.disabled && ui.asks.children.includes(ui.ask1) && env.alerts.some((a) => a.includes("Denied share_document"))
              : shareCall?.body.role == "viewer" && declineCall?.body.role == "none" && !env.doc.body.children.includes(ui.asks);

            if (openedShare && copyOk && closedShare && asksOk) {
              observe("reach", "docs:share-asks");
              outcome = h.kind;
            }
          } else {
            // tree-preload-refresh-and-warm: 8 rows to test WARM_MAX=6 cap + speculationrules nonce + editor prefetch once + tree mount/toggle/refresh/error
            const rows = Array.from({ length: 8 }, (_, i) => ({ id: `d${i + 1}`, title: `Doc ${i + 1}`, edit: true }));
            const ui = buildDocsPage(env.doc, rows);

            let mountedCount = 0;
            let refreshedCount = 0;
            let closeMenuCount = 0;
            let destroyedCount = 0;
            const captured: {
              onChange: ((a: { entries: unknown; canEdit: unknown }) => void) | null;
              run: ((n: string, a: unknown) => Promise<unknown>) | null;
            } = { onChange: null, run: null };
            (globalThis as Record<string, unknown>).ergaTree = {
              mountTree(
                _box: unknown,
                opts: { onChange: (a: { entries: unknown; canEdit: unknown }) => void; run: (n: string, a: unknown) => Promise<unknown> }
              ) {
                mountedCount++;
                captured.onChange = opts.onChange;
                captured.run = opts.run;
                return {
                  refresh() {
                    refreshedCount++;
                  },
                  closeMenu() {
                    closeMenuCount++;
                  },
                  destroy() {
                    destroyedCount++;
                  },
                };
              },
            };

            // Keep fetch succeeding for ls even when failOp=true (we use badTreePath for import error when failOp=true)
            failTools = false;
            docs({ close: "x", tree: h.failOp ? badTreePath : okTreePath, query: "?user=ada", editor: ["/ed1.js", "/ed2.js"] });
            env.flushIdle();
            await flushMicrotasks(12);

            let treeOk = false;
            const sub1 = env.doc.getElementById("pages-d1");
            if (h.failOp) {
              const box = sub1?.querySelector(".sub-tree") as DomEl | null;
              treeOk = Boolean(sub1 && box?.classList.contains("error") && box.textContent.includes("Couldn't load the pages"));
            } else {
              // Trigger onChange to persist kept tree in sessionStorage; run readAhead ls; close & reopen; visibilitychange + interval refresh
              captured.onChange?.({ entries: [{ path: "index.html" }], canEdit: true });
              const lsRes = await captured.run?.("ls", { document: "d1" });
              const keptSaved = Boolean(env.session.get("erga:docs-tree:d1")?.includes("index.html"));
              const twist1 = ui.list.children[0]!.querySelector("button.twist")!;
              // Close sub1
              twist1.click();
              const closedSub = sub1?.hidden === true && closeMenuCount == 1;
              // Reopen sub1
              twist1.click();
              const reopenedSub = sub1?.hidden === false;
              // Visibilitychange + interval refresh visible open trees (skipped when hidden)
              env.doc.visibilityState = "hidden";
              env.doc.dispatchEvent(mkEv("visibilitychange"));
              for (const iv of env.intervals.values()) iv.fn();
              const refWhileHidden = refreshedCount;
              env.doc.visibilityState = "visible";
              env.doc.dispatchEvent(mkEv("visibilitychange"));
              for (const iv of env.intervals.values()) iv.fn();
              const refWhileVisible = refreshedCount - refWhileHidden;
              // Delete d1 calls removing() -> destroys tree & removes #pages-d1
              ui.list.children[0]!.querySelector("form")!.dispatchEvent(
                mkEv("submit", { target: ui.list.children[0]!.querySelector("form")! })
              );
              await flushMicrotasks();
              treeOk =
                mountedCount == 1 &&
                Boolean(lsRes) &&
                keptSaved &&
                closedSub &&
                reopenedSub &&
                refWhileHidden == 0 &&
                refWhileVisible == 2 &&
                destroyedCount == 1 &&
                !env.doc.getElementById("pages-d1");
            }
            if (treeOk) observe("reach", "docs:tree");

            // Warm speculation rules (capped at WARM_MAX=6) + editor prefetch once + pointerenter/pointerleave cancel
            const li2 = ui.list.children[1]!;
            li2.dispatchEvent(mkEv("pointerenter"));
            li2.dispatchEvent(mkEv("pointerleave"));
            const timerCancelled = env.timers.size == 0;
            for (const li of ui.list.children) {
              const a = li.querySelector("a.doc");
              if (!a) continue;
              a.dispatchEvent(mkEv("focus"));
              a.dispatchEvent(mkEv("focus")); // duplicate skipped
            }
            const specScripts = env.doc.head.querySelectorAll("script").filter((s) => s.type == "speculationrules");
            const prefetchLinks = env.doc.head.querySelectorAll("link").filter((l) => l.rel == "prefetch");
            const warmOk =
              timerCancelled &&
              (h.speculate ? specScripts.length == 6 && specScripts.every((s) => s.nonce == "nonce-xyz") : specScripts.length == 0) &&
              prefetchLinks.length == 2;
            if (warmOk) observe("reach", "docs:warm");
            if (treeOk && warmOk) outcome = h.kind;
          }
        } finally {
          viewAc.abort();
          delete (globalThis as Record<string, unknown>).ergaView;
          env.teardown();
        }
        observe("docs", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "docs")?.value;
    return differs("client-documents-list-operations", "docs", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "delete-without-confirm-caught",
      law: "client-documents-list-operations",
      history: "docs-delete-move-counts-ok",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "docs" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});
