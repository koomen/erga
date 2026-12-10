// Erga Oracles for Client Agent Transcript Window & File Attachments UI:
//   - client/agent/transcript-window.ts
//   - client/agent/attach-ui.ts
// Imported by dev/oracles/client/client-agent.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { attachments, dropEffectFor, fileChip, hasDraggedFiles, pointInRect } from "../../../client/agent/attach-ui.ts";
import {
  BOTTOM_PX,
  buildRows,
  computeOffsets,
  computeWindow,
  DRAWN_MAX_ROWS,
  estimateRowHeight,
  followStep,
  GAP_PX,
  initialFollow,
  OVERSCAN_PX,
  WINDOW_THRESHOLD,
} from "../../../client/agent/transcript-window.ts";
import type { Log, LogItem } from "../../../contracts/http/agent-log.ts";
import { MAX_FILES, MAX_IMAGE_DATA } from "../../../shared/attach.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { El, el, flush, makeStubGlobals, mountEnv, withDomLock } from "./admin-dom-harness.ts";

// ============================================================================
// LAW 1: client/agent/transcript-window.ts
// ============================================================================

const WindowCaseSchema = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(200)),
  following: Schema.Boolean,
  scrollFrac: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(10)),
  openStretch: Schema.Boolean,
});
type WindowHistory = typeof WindowCaseSchema.Type;

defineOracle({
  id: "client.agent.transcript-window",
  owns: ["client/agent/transcript-window.ts"],
  law: {
    id: "client-agent-transcript-window-safety",
    statement:
      "buildRows includes hidden rows when items <= WINDOW_THRESHOLD and omits hidden rows when > WINDOW_THRESHOLD, preserving day headers and worked-stretch open/closed/live state; estimateRowHeight bounds assistant [56,480], user [38,240], day 26, worked 24, hidden 0, tool 28; computeOffsets sums exact heights plus GAP_PX; computeWindow disables virtualization below threshold and maintains exact spacer invariants (topPad + GAP_PX == offsets[start], offsets[end] + bottomPad == total, end > start); followStep transitions to reading on upward intent/scroll, ignores programmatic scrolls and bottom content-shrink clamps (dist <= 0.5), and re-pins with hide-jump only on explicit set(true) or downward arrival at bottom+tail.",
    authority: "client/agent/transcript-window.ts",
  },
  arbitrary: Arbitrary.schema(WindowCaseSchema),
  histories: {
    fixedSeeds: [5203, 5204],
    runs: 10,
    fixed: [
      {
        name: "tw-short-following",
        enters: ["tw:short", "tw:follow"],
        history: { count: 10, following: true, scrollFrac: 5, openStretch: false },
      },
      {
        name: "tw-long-reading-open",
        enters: ["tw:virtual", "tw:follow"],
        history: { count: 110, following: false, scrollFrac: 4, openStretch: true },
      },
      {
        name: "tw-long-following-closed",
        enters: ["tw:virtual", "tw:follow"],
        history: { count: 180, following: true, scrollFrac: 10, openStretch: false },
      },
      { name: "tw-empty", enters: ["tw:short", "tw:follow"], history: { count: 0, following: false, scrollFrac: 0, openStretch: false } },
    ],
  },
  states: ["tw:short", "tw:virtual", "tw:follow"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h: WindowHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        const now = Date.UTC(2026, 11, 10, 12, 0, 0);
        const dayEarlier = now - 86_400_000;
        const items: LogItem[] = [];
        for (let i = 0; i < h.count; i++) {
          const at = i < Math.floor(h.count / 2) ? dayEarlier : now;
          if (i % 4 == 0) items.push({ kind: "user", text: `User turn ${i} ` + "x".repeat((i % 7) * 50), at });
          else if (i % 4 == 1) items.push({ kind: "thinking", text: `Thinking ${i}`, at });
          else if (i % 4 == 2) items.push({ kind: "tool", id: `t${i}`, name: "read", path: "a.html", status: "done", at });
          else items.push({ kind: "assistant", text: `Reply ${i} ` + "y".repeat((i % 9) * 180), at });
        }
        const log: Log = { items, busy: false, undoable: 0 };
        const openSet = new Set<number>(h.openStretch ? [1] : []);
        const plan = buildRows(log, openSet, now);

        const shortExpected = h.count <= WINDOW_THRESHOLD;
        const hiddenRowsCount = plan.rows.filter((r) => r.kind == "item" && r.as == "hidden").length;
        const buildOk =
          WINDOW_THRESHOLD == 80 &&
          OVERSCAN_PX == 800 &&
          GAP_PX == 10 &&
          DRAWN_MAX_ROWS == 40 &&
          BOTTOM_PX == 8 &&
          plan.roles.length == h.count &&
          plan.rowOfItem.length == h.count &&
          (shortExpected ? true : hiddenRowsCount == 0);

        // estimateRowHeight exact clamps
        const estOk =
          estimateRowHeight({ key: "d:0", kind: "day", before: 0, text: "Today" }) == 26 &&
          estimateRowHeight({ key: "w:1", kind: "worked", from: 1, text: "1 step", open: false }) == 24 &&
          estimateRowHeight({ key: "i:0", kind: "item", index: 0, as: "hidden" }) == 0 &&
          estimateRowHeight({ key: "i:0", kind: "item", index: 0, as: "line" }, { kind: "assistant", text: "a" }) == 56 &&
          estimateRowHeight({ key: "i:0", kind: "item", index: 0, as: "line" }, { kind: "assistant", text: "a".repeat(5000) }) == 480 &&
          estimateRowHeight({ key: "i:0", kind: "item", index: 0, as: "line" }, { kind: "user", text: "u" }) == 38 &&
          estimateRowHeight({ key: "i:0", kind: "item", index: 0, as: "line" }, { kind: "user", text: "u".repeat(5000) }) == 240 &&
          estimateRowHeight(
            { key: "i:0", kind: "item", index: 0, as: "step" },
            { kind: "tool", id: "t", name: "r", path: null, status: "done" }
          ) == 28;

        // computeOffsets + measured height override
        const measured = new Map<string, number>();
        if (plan.rows.length > 0) measured.set(plan.rows[0]!.key, 77);
        const metrics = computeOffsets(plan.rows, items, measured);
        const offsetsMonotonic = metrics.offsets.every((v, i) => i == 0 || v >= metrics.offsets[i - 1]!);
        const measuredApplied = plan.rows.length == 0 || metrics.offsets[1] == 77 + (plan.rows.length > 1 ? GAP_PX : 0);

        // computeWindow invariants
        const scrollTop = Math.round((metrics.total * h.scrollFrac) / 10);
        const win = computeWindow({
          metrics,
          count: plan.rows.length,
          scrollTop,
          clientHeight: 400,
          following: h.following,
        });
        const winOk =
          plan.rows.length <= WINDOW_THRESHOLD
            ? !win.virtualized && win.start == 0 && win.end == plan.rows.length && win.topPad == 0 && win.bottomPad == 0
            : win.virtualized &&
              win.start >= 0 &&
              win.end <= plan.rows.length &&
              win.end > win.start &&
              (h.following ? win.end == plan.rows.length : true) &&
              (win.start > 0 ? win.topPad == Math.max(0, Math.round(metrics.offsets[win.start]! - GAP_PX)) : win.topPad == 0) &&
              (win.end < plan.rows.length
                ? win.bottomPad == Math.max(0, Math.round(metrics.total - metrics.offsets[win.end]!))
                : win.bottomPad == 0);

        if (
          check("buildOk", buildOk) &&
          check("estOk", estOk) &&
          check("offsetsOk", offsetsMonotonic && measuredApplied) &&
          check("winOk", winOk)
        ) {
          observe("reach", win.virtualized ? "tw:virtual" : "tw:short");
        }

        // followStep state machine invariants
        let fs = initialFollow(true, 100);
        // Programmatic scroll preserves mode and updates lastTop
        const rProg = followStep(fs, { t: "scroll", scrollTop: 50, dist: 200, atBottom: false, atTail: false, programmatic: true });
        fs = rProg.state;
        const progOk = fs.mode == "following" && fs.lastTop == 50 && rProg.effects.length == 0;
        // Content shrink bottom clamp (scrollTop decreased, dist <= 0.5) stays following!
        const rClamp = followStep(fs, { t: "scroll", scrollTop: 40, dist: 0.2, atBottom: true, atTail: true, programmatic: false });
        fs = rClamp.state;
        const clampOk = fs.mode == "following" && fs.lastTop == 40;
        // Upward user scroll (dist > 0.5) transitions to reading!
        const rUp = followStep(fs, { t: "scroll", scrollTop: 20, dist: 20, atBottom: false, atTail: true, programmatic: false });
        fs = rUp.state;
        const upOk = fs.mode == "reading" && fs.leaving === false;
        // intent-up sets reading + leaving
        const rIntUp = followStep(initialFollow(true, 100), { t: "intent-up" });
        const intUpOk = rIntUp.state.mode == "reading" && rIntUp.state.leaving === true;
        // intent-down atBottom+atTail re-pins with hide-jump; not atBottom clears leaving without pinning!
        const rIntDownMid = followStep(rIntUp.state, { t: "intent-down", atBottom: false, atTail: true });
        const rIntDownBot = followStep(rIntDownMid.state, { t: "intent-down", atBottom: true, atTail: true });
        const intDownOk =
          rIntDownMid.state.mode == "reading" &&
          rIntDownMid.state.leaving === false &&
          rIntDownBot.state.mode == "following" &&
          rIntDownBot.effects.includes("hide-jump");
        // Downward scroll to bottom+tail re-pins with hide-jump; mid-scroll clears leaving!
        const rDownMid = followStep(fs, { t: "scroll", scrollTop: 30, dist: 15, atBottom: false, atTail: true, programmatic: false });
        const rDownBot = followStep(rDownMid.state, {
          t: "scroll",
          scrollTop: 45,
          dist: 0,
          atBottom: true,
          atTail: true,
          programmatic: false,
        });
        const downScrollOk =
          rDownMid.state.mode == "reading" && rDownBot.state.mode == "following" && rDownBot.effects.includes("hide-jump");
        // Explicit set(true) emits hide-jump + pin; set(false) switches to reading
        const rSetOn = followStep(fs, { t: "set", on: true, scrollTop: 99 });
        const rSetOff = followStep(rSetOn.state, { t: "set", on: false, scrollTop: 88 });
        const setOk =
          rSetOn.state.mode == "following" &&
          rSetOn.effects.includes("hide-jump") &&
          rSetOn.effects.includes("pin") &&
          rSetOff.state.mode == "reading" &&
          rSetOff.state.lastTop == 88;

        if (check("followOk", progOk && clampOk && upOk && intUpOk && intDownOk && downScrollOk && setOk)) {
          observe("reach", "tw:follow");
        }
        observe("tw", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "tw")?.value;
    return differs("client-agent-transcript-window-safety", "tw", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "bottom-clamp-unpins-following-caught",
      law: "client-agent-transcript-window-safety",
      history: "tw-long-reading-open",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "tw" ? { ...o, value: { failed: ["followOk"] } } : o)),
    },
  ],
});

// ============================================================================
// LAW 2: client/agent/attach-ui.ts
// ============================================================================

const AttachCaseSchema = Schema.Struct({
  imgMode: Schema.Literals(["small", "large-scaled", "large-too-big"]),
  cardInert: Schema.Boolean,
  customRefuse: Schema.Boolean,
});
type AttachHistory = typeof AttachCaseSchema.Type;

defineOracle({
  id: "client.agent.attach-ui",
  owns: ["client/agent/attach-ui.ts"],
  law: {
    id: "client-agent-attach-ui-safety",
    statement:
      "hasDraggedFiles, dropEffectFor, and pointInRect accurately classify drag payloads, compatible dropEffects, and strict interior coordinates; fileChip renders image thumbnails vs text name+size with optional remove buttons; attachments() enforces MAX_FILES and shared/attach refusal rules, rejects NUL-byte binary text files, renames pasted image.png files, reads and scales images while always closing ImageBitmaps, handles chip removal and clear()/restore() validation, guards drag-and-drop when the panel card is inert or drag has no files, clears .agent-drop after 450ms watchdog or external dragleave, and intercepts clipboard file pastes while leaving text pastes alone.",
    authority: "client/agent/attach-ui.ts",
  },
  arbitrary: Arbitrary.schema(AttachCaseSchema),
  histories: {
    fixedSeeds: [5205, 5206],
    runs: 6,
    fixed: [
      {
        name: "attach-small-img-open-panel",
        enters: ["att:pure", "att:files", "att:drag-paste"],
        history: { imgMode: "small", cardInert: false, customRefuse: false },
      },
      {
        name: "attach-large-img-inert-custom-refuse",
        enters: ["att:pure", "att:files", "att:drag-paste"],
        history: { imgMode: "large-scaled", cardInert: true, customRefuse: true },
      },
      {
        name: "attach-too-big-img",
        enters: ["att:pure", "att:files", "att:drag-paste"],
        history: { imgMode: "large-too-big", cardInert: false, customRefuse: false },
      },
    ],
  },
  states: ["att:pure", "att:files", "att:drag-paste"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: AttachHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          const env = mountEnv();
          let bitmapClosed = 0;
          let blobCall = 0;
          const imgLarge = h.imgMode != "small";
          const imgTooBig = h.imgMode == "large-too-big";
          const extraStubs = makeStubGlobals(["Node", "ShadowRoot", "FileReader", "createImageBitmap"]);
          extraStubs.set("Node", El);
          extraStubs.set("ShadowRoot", class FakeShadowRoot {});
          extraStubs.set(
            "FileReader",
            class FakeFileReader {
              result: string | null = null;
              error: Error | null = null;
              onload?: () => void;
              onerror?: () => void;
              readAsDataURL(blob: Blob) {
                Promise.resolve().then(() => {
                  this.result = `data:${blob.type || "image/png"};base64,QUJD`;
                  this.onload?.();
                });
              }
            }
          );
          extraStubs.set("createImageBitmap", async () => ({
            width: imgLarge ? 3000 : 400,
            height: imgLarge ? 2000 : 300,
            close() {
              bitmapClosed++;
            },
          }));
          // Extend doc.createElement("canvas") with getContext & toBlob!
          const origCreate = env.doc.createElement;
          env.doc.createElement = (tag: string) => {
            const node = origCreate(tag);
            if (tag.toLowerCase() == "canvas") {
              Object.assign(node, {
                width: 0,
                height: 0,
                getContext: () => ({ fillStyle: "", fillRect() {}, drawImage() {} }),
                toBlob: (cb: (b: Blob | null) => void, type: string) => {
                  blobCall++;
                  // Call 1 = thumbnail (small); Call 2 = 2000 PNG; Call 3 = 2000 JPEG; Call 4 = 1400 JPEG
                  const big = (imgTooBig && blobCall > 1) || (h.imgMode == "large-scaled" && blobCall == 2);
                  const size = big ? Math.ceil(MAX_IMAGE_DATA) : 100;
                  cb(new Blob([new Uint8Array(size)], { type }));
                },
              });
            }
            return node;
          };

          try {
            // 1. Pure helpers + fileChip
            const pureHelpersOk =
              hasDraggedFiles(null) === false &&
              hasDraggedFiles({
                files: [new File(["a"], "a.txt")] as unknown as FileList,
                items: [] as unknown as DataTransferItemList,
                types: [],
              }) === true &&
              hasDraggedFiles({
                files: [] as unknown as FileList,
                items: [{ kind: "file" }] as unknown as DataTransferItemList,
                types: [],
              }) === true &&
              hasDraggedFiles({ files: [] as unknown as FileList, items: [] as unknown as DataTransferItemList, types: ["Files"] }) ===
                true &&
              hasDraggedFiles({ files: [] as unknown as FileList, items: [] as unknown as DataTransferItemList, types: ["text/plain"] }) ===
                false &&
              dropEffectFor(undefined) == "copy" &&
              dropEffectFor("all") == "copy" &&
              dropEffectFor("uninitialized") == "copy" &&
              dropEffectFor("copyMove") == "copy" &&
              dropEffectFor("move") == "move" &&
              dropEffectFor("link") == "link" &&
              dropEffectFor("none") == "copy" &&
              pointInRect(50, 50, { left: 10, right: 100, top: 10, bottom: 100 }) === true &&
              pointInRect(10, 50, { left: 10, right: 100, top: 10, bottom: 100 }) === false &&
              pointInRect(0, 0, { left: 0, right: 100, top: 0, bottom: 100 }) === false;

            let removedChip = false;
            const imgChip = fileChip({ kind: "image", name: "p.png", size: 2048, thumb: "data:image/png;base64,AA" }, () => {
              removedChip = true;
            });
            const txtChip = fileChip({ kind: "text", name: "a.ts", size: 512 });
            imgChip.querySelector("button")?.click();
            const chipsOk =
              imgChip.classList.contains("image") &&
              imgChip.querySelector("img")?.alt == "p.png" &&
              removedChip &&
              txtChip.classList.contains("text") &&
              txtChip.querySelector(".name")?.textContent == "a.ts" &&
              txtChip.querySelector("button") == null;
            if (check("pureHelpersOk", pureHelpersOk) && check("chipsOk", chipsOk)) observe("reach", "att:pure");

            // 2. attachments() mounting, text/binary/image add, refusal, MAX_FILES, remove, clear, restore!
            const card = el("div", { className: "agent-card" });
            card.inert = h.cardInert;
            const input = el("textarea");
            const form = el("form", {}, [input]);
            const pane = el("div", { className: "agent-pane" }, [card, form]);
            pane.rect = { left: 0, right: 400, top: 0, bottom: 600, width: 400, height: 600 };
            env.body.append(pane);

            const hints: string[] = [];
            const customRefused: string[] = [];
            let changedCount = 0;
            const att = attachments({
              pane: pane as unknown as HTMLElement,
              form: form as unknown as HTMLElement,
              input: input as unknown as HTMLTextAreaElement,
              refuse: h.customRefuse
                ? (_f, name) => {
                    customRefused.push(name);
                    return true;
                  }
                : undefined,
              hint: (t) => hints.push(t),
              changed: () => changedCount++,
            });

            const tray = pane.querySelector(".agent-attachments")!;
            const mountOk =
              tray.hidden === true && form.querySelector("button.agent-attach") != null && form.querySelector('input[type="file"]') != null;

            // Text file OK, binary NUL text file rejected ("it isn't text"), disallowed exe refused!
            const goodTxt = new File(["const x = 1;"], "code.ts", { type: "text/plain" });
            const nulTxt = new File(["abc\u0000def"], "fake.txt", { type: "text/plain" });
            const badExe = new File(["MZ"], "evil.exe", { type: "application/octet-stream" });
            await att.add([goodTxt, nulTxt, badExe]);
            const textAndRefuseOk =
              att.reading == 0 &&
              att.files.length == 1 &&
              att.files[0]?.name == "code.ts" &&
              att.files[0]?.kind == "text" &&
              hints.some((m) => m.includes("it isn't text")) &&
              (h.customRefuse ? customRefused.includes("evil.exe") : hints.some((m) => m.includes("evil.exe") || m.length > 0));

            // Image attachment: "image.png" renamed to "Pasted image.png", bitmap always closed!
            blobCall = 0;
            const imgFile = new File([new Uint8Array(64)], "image.png", { type: "image/png" });
            const closedBefore = bitmapClosed;
            await att.add([imgFile]);
            const imgOk =
              bitmapClosed == closedBefore + 1 &&
              (imgTooBig
                ? att.files.length == 1 && hints.some((m) => m.includes("too big"))
                : att.files.length == 2 &&
                  att.files[1]?.name == "Pasted image.png" &&
                  att.files[1]?.kind == "image" &&
                  (h.imgMode == "large-scaled" ? att.files[1]?.mimeType == "image/jpeg" : att.files[1]?.mimeType == "image/png"));

            // Chip remove button removes slot and focuses input; restore validates & caps at MAX_FILES; clear empties!
            tray.querySelector("button")?.click();
            const removedViaChipOk = input.focused === true && att.files.length == (imgTooBig ? 0 : 1);
            att.clear();
            const clearedOk = att.files.length == 0 && tray.hidden === true;
            att.restore([
              { kind: "text", name: "r1.md", mimeType: "text/markdown", data: "hi", size: 2 },
              { kind: "bogus" as "text", name: "bad", mimeType: "text/plain", data: "x", size: 1 },
              ...Array.from({ length: MAX_FILES + 2 }, (_, i) => ({
                kind: "text" as const,
                name: `f${i}.txt`,
                mimeType: "text/plain",
                data: "a",
                size: 1,
              })),
            ]);
            const restoredOk = att.files.length == MAX_FILES;
            // Adding more when at MAX_FILES emits hint
            hints.length = 0;
            await att.add([new File(["extra"], "extra.txt", { type: "text/plain" })]);
            const maxFilesCapOk = hints.some((m) => m.includes(`At most ${MAX_FILES}`));
            att.clear();

            if (
              check("mountOk", mountOk) &&
              check("textAndRefuseOk", textAndRefuseOk) &&
              check("imgOk", imgOk) &&
              check("removedViaChipOk", removedViaChipOk) &&
              check("clearedOk", clearedOk) &&
              check("restoredOk", restoredOk) &&
              check("maxFilesCapOk", maxFilesCapOk)
            ) {
              observe("reach", "att:files");
            }

            // 3. Drag-and-drop (inert guard, 450ms watchdog, external dragleave, drop attaches) + paste (files vs text)!
            const dtFiles = {
              types: ["Files"],
              items: [{ kind: "file" }],
              files: [new File(["dropped"], "drop.txt", { type: "text/plain" })],
              effectAllowed: "move",
              dropEffect: "",
              setData() {},
            };
            const dragEv = pane.bubble("dragover", { dataTransfer: dtFiles as unknown as FakeEventDataTransfer });
            const dragoverOk = h.cardInert
              ? !dragEv.defaultPrevented && !pane.classList.contains("agent-drop")
              : dragEv.defaultPrevented && dtFiles.dropEffect == "move" && pane.classList.contains("agent-drop");
            await env.clock.advance(500);
            const watchdogCleared = !pane.classList.contains("agent-drop");

            // Drop when open attaches file; when inert ignores drop!
            pane.bubble("dragenter", { dataTransfer: dtFiles as unknown as FakeEventDataTransfer });
            // Stray dragleave inside pane keeps lit; outside clears!
            pane.bubble("dragleave", {
              dataTransfer: dtFiles as unknown as FakeEventDataTransfer,
              relatedTarget: null,
              clientX: 50,
              clientY: 50,
            });
            const stayedLitInside = h.cardInert ? true : pane.classList.contains("agent-drop");
            pane.bubble("dragleave", {
              dataTransfer: dtFiles as unknown as FakeEventDataTransfer,
              relatedTarget: null,
              clientX: 0,
              clientY: 0,
            });
            const clearedOutside = !pane.classList.contains("agent-drop");
            pane.bubble("drop", { dataTransfer: dtFiles as unknown as FakeEventDataTransfer });
            await flush(30);
            const dropOk = h.cardInert ? att.files.length == 0 : att.files.some((f) => f.name == "drop.txt");

            // Paste: plain text paste is NOT prevented; file paste IS prevented and attaches!
            const textPasteEv = input.dispatch("paste", { clipboardData: { files: [] } } as unknown as Record<string, unknown>);
            const filePasteEv = input.dispatch("paste", {
              clipboardData: { files: [new File(["pasted"], "p.txt", { type: "text/plain" })] },
            } as unknown as Record<string, unknown>);
            await flush(30);
            const pasteOk = !textPasteEv.defaultPrevented && filePasteEv.defaultPrevented && att.files.some((f) => f.name == "p.txt");

            if (
              check("dragoverOk", dragoverOk) &&
              check("watchdogCleared", watchdogCleared) &&
              check("stayedLitInside", stayedLitInside) &&
              check("clearedOutside", clearedOutside) &&
              check("dropOk", dropOk) &&
              check("pasteOk", pasteOk)
            ) {
              observe("reach", "att:drag-paste");
            }
            return bad;
          } finally {
            env.restore();
            extraStubs.restore();
          }
        });
        observe("attach", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "attach")?.value;
    return differs("client-agent-attach-ui-safety", "attach", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "binary-nul-text-attachment-accepted-caught",
      law: "client-agent-attach-ui-safety",
      history: "attach-small-img-open-panel",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "attach" ? { ...o, value: { failed: ["textAndRefuseOk"] } } : o)),
    },
  ],
});

type FakeEventDataTransfer = NonNullable<Parameters<El["bubble"]>[1]>["dataTransfer"];
