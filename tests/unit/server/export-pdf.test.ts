import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizePdfFilename } from "../../../contracts/page/pdf.ts";
import { PAGE_PRINT_CSS, printDocumentPage } from "../../../page-runtime/reader/page-pdf.ts";
import { pdfFilename, resolveExportPage } from "../../../server/documents/export-pdf.ts";

const { pdfExporter } = await import("../../../templates/shared/typeset/store.js" as string);
const { isHeaderRow } = await import("../../../templates/shared/sheet/core.js" as string);

describe("PDF filename and page resolution edge cases", () => {
  test("sanitizePdfFilename strips leading dots, quotes, separators, and falls back cleanly", () => {
    expect(sanitizePdfFilename("Thesis.PDF")).toBe("Thesis.pdf");
    expect(sanitizePdfFilename("...", "My Notes")).toBe("My Notes.pdf");
    expect(sanitizePdfFilename("", "///")).toBe("document.pdf");
  });

  test("resolveExportPage handles directory index, rejects traversals and prototype keys, and pdfFilename deduplicates slug", () => {
    const files = { "index.html": "<h1>Home</h1>", "sub/index.html": "<h1>Sub</h1>" };
    expect(resolveExportPage(files, "sub/", "index.html")).toBe("sub/index.html");
    expect(resolveExportPage(files, "../index.html", "index.html")).toBeNull();
    expect(resolveExportPage(files, "toString", "index.html")).toBeNull();
    expect(resolveExportPage(files, "constructor", "index.html")).toBeNull();
    expect(pdfFilename("my-project", "sub/index.html", "index.html")).toBe("my-project-sub.pdf");
    expect(pdfFilename("sub", "sub/index.html", "index.html")).toBe("sub.pdf");
  });
});

describe("print CSS and reader/template print hooks", () => {
  const saved = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
    consoleError: console.error,
  };

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = saved.window;
    (globalThis as Record<string, unknown>).document = saved.document;
    URL.createObjectURL = saved.createObjectURL;
    URL.revokeObjectURL = saved.revokeObjectURL;
    console.error = saved.consoleError;
  });

  function installDownloadDom() {
    const events: { href: string; download: string; attached: boolean; removed: boolean }[] = [];
    let onDone: (() => void) | null = null;
    const waitNext = () => new Promise<void>((r) => (onDone = r));
    const appended: unknown[] = [];
    (globalThis as Record<string, unknown>).document = {
      title: "Fallback Title",
      body: {
        append(el: unknown) {
          appended.push(el);
        },
      },
      createElement: () => {
        const el = {
          href: "",
          download: "",
          style: { display: "" },
          removed: false,
          click() {
            events.push({ href: el.href, download: el.download, attached: appended.includes(el), removed: false });
          },
          remove() {
            el.removed = true;
            if (events.length) events[events.length - 1].removed = true;
            onDone?.();
            onDone = null;
          },
        };
        return el;
      },
    };
    URL.createObjectURL = () => "blob:pdf-test";
    URL.revokeObjectURL = () => {};
    return { events, waitNext };
  }

  test("PAGE_PRINT_CSS hides editor overlays and highlights, and viewer.css resets #frame transform in print", () => {
    for (const token of [
      "erga-controls",
      "erga-comments",
      "erga-label",
      "erga-slash",
      "erga-draft",
      "::highlight(erga-comment)",
      "::highlight(erga-find)",
    ]) {
      expect(PAGE_PRINT_CSS).toContain(token);
    }
    const viewerCss = readFileSync(join(import.meta.dir, "../../../client/inline/viewer.css"), "utf8");
    const printBlock = viewerCss.slice(viewerCss.indexOf("@media print"));
    expect(printBlock).toContain("#frame");
    expect(printBlock).toContain("transform: none");
  });

  test("printDocumentPage handles re-entrancy, bare Uint8Array, empty bytes, and resets busy after rejection", async () => {
    const { events, waitNext } = installDownloadDom();
    let prints = 0;
    let calls = 0;
    let mode: "obj" | "bare" | "empty" | "fail" = "obj";
    let resolvePending!: (v: unknown) => void;
    console.error = () => {};
    (globalThis as Record<string, unknown>).window = {
      print: () => prints++,
      ergaPdf: () => {
        calls++;
        if (mode == "obj") return new Promise((r) => (resolvePending = r));
        if (mode == "bare") return new Uint8Array([0x25, 0x50, 0x44, 0x46]);
        if (mode == "empty") return new Uint8Array(0);
        return Promise.reject(new Error("boom"));
      },
    };

    const flush = () => new Promise<void>((r) => setImmediate(r));

    // Re-entrant call while in flight is ignored; attaches <a> to body, clicks, removes.
    const first = waitNext();
    printDocumentPage();
    printDocumentPage();
    await flush();
    expect(calls).toBe(1);
    resolvePending({ bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), filename: "My:Paper" });
    await first;
    expect(events).toEqual([{ href: "blob:pdf-test", download: "My Paper.pdf", attached: true, removed: true }]);
    await flush();

    // Bare Uint8Array uses document.title as filename.
    mode = "bare";
    const second = waitNext();
    printDocumentPage();
    await second;
    expect(events[1]?.download).toBe("Fallback Title.pdf");
    await flush();

    // Empty Uint8Array triggers no download; rejection resets busy so a subsequent call runs.
    mode = "empty";
    printDocumentPage();
    await flush();
    expect(events.length).toBe(2);

    mode = "fail";
    printDocumentPage();
    await flush();
    mode = "bare";
    const afterFail = waitNext();
    printDocumentPage();
    await afterFail;
    await flush();
    expect(events.length).toBe(3);
    expect(prints).toBe(0);
  });

  test("Typst pdfExporter wires window.ergaPdf, standalone download button guard, and error notice", async () => {
    const { events } = installDownloadDom();
    const win: Record<string, unknown> = {};
    (globalThis as Record<string, unknown>).window = win;
    let ready!: () => void;
    let compiled = 0;
    let shouldFail = false;
    const notices: [string, boolean][] = [];
    const button = { disabled: false };
    const out = { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), filename: "Quantum Notes.pdf" };

    const clickHandler = pdfExporter({
      ready: new Promise<void>((r) => (ready = r)),
      compile: async () => {
        compiled++;
        if (shouldFail) throw Object.assign(new Error("bad syntax"), { line: 4 });
        return out;
      },
      say: (msg: string, bad = false) => notices.push([msg, bad]),
      button,
    });

    // window.ergaPdf awaits readiness and does not trigger browser download directly.
    const pending = (win.ergaPdf as () => Promise<typeof out>)();
    await Promise.resolve();
    expect(compiled).toBe(0);
    ready();
    expect(await pending).toEqual(out);
    expect(compiled).toBe(1);
    expect(events.length).toBe(0);

    // Standalone button downloads, disables while running (re-entrancy ignored), and re-enables.
    const run1 = clickHandler();
    expect(button.disabled).toBe(true);
    await clickHandler(); // ignored while disabled
    await run1;
    expect(button.disabled).toBe(false);
    expect(compiled).toBe(2);
    expect(events.length).toBe(1);

    // Compile error reports line number via say() on both hook and button paths.
    shouldFail = true;
    await expect((win.ergaPdf as () => Promise<unknown>)()).rejects.toThrow("bad syntax");
    await clickHandler();
    expect(notices.slice(-2)).toEqual([
      ["No PDF: line 4: bad syntax.", true],
      ["No PDF: line 4: bad syntax.", true],
    ]);
    expect(button.disabled).toBe(false);
  });

  test("spreadsheet isHeaderRow promotes a row of texts over numbers or an explicit header row, never mixed text+number rows or names over texts alone", () => {
    const none = new Map<number, { h?: boolean }>();
    const explicit = new Map<number, { h?: boolean }>([[1, { h: true }]]);
    // Pure text header row ["Item", "Qty"] over a column of numbers -> true; over texts alone -> false
    expect(
      isHeaderRow(
        3,
        2,
        none,
        (c: number) => ["Item", "Qty"][c],
        (c: number, r: number) => (r && c == 1 ? "num" : "")
      )
    ).toBe(true);
    expect(
      isHeaderRow(
        3,
        2,
        none,
        (c: number) => ["Item", "Qty"][c],
        () => ""
      )
    ).toBe(false);
    // Mixed data row ["Alice", 42] -> false (don't repeat row 0 as header)
    expect(
      isHeaderRow(
        3,
        2,
        none,
        (c: number) => ["Alice", "42"][c],
        (c: number) => (c == 1 ? "num" : "")
      )
    ).toBe(false);
    // Explicit h flag on col 1 wins even if col 0 is numeric -> true
    expect(
      isHeaderRow(
        3,
        2,
        explicit,
        (c: number) => ["2026", "Total"][c],
        (c: number) => (c == 0 ? "num" : "")
      )
    ).toBe(true);
    // Single row -> false
    expect(
      isHeaderRow(
        1,
        2,
        none,
        (c: number) => ["Item", "Qty"][c],
        (c: number, r: number) => (r && c == 1 ? "num" : "")
      )
    ).toBe(false);
  });
});
