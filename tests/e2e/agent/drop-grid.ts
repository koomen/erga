// Drops an image file at a grid of points across the agent pane (header, model picker, thread, messages, folded steps,
// tool lines, empty space, scrolled, composer and its buttons, and across widths), asserting each attaches to the
// composer with one unified drop indicator. Called as a step of tests/e2e/agent/turn.e2e.ts.

import type { Editor } from "../helpers/editor";
import { onDisk } from "../helpers/drops";
import { expect, type Page } from "../helpers/fixtures";
import { pressOn } from "../helpers/press";

/** Creates sample in-tab File fixtures (`window.__files`, `window.__dt`) for attachment checks in turn.e2e.ts. */
export const setupAttachFiles = (ed: Editor) =>
  ed.eval(`(async () => {
    const pic = async (w, h, colour) => {
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const g = c.getContext("2d");
      g.fillStyle = colour; g.fillRect(0, 0, w, h);
      g.fillStyle = "#fff";
      g.textAlign = "center";
      g.font = "bold " + (h / 8) + "px sans-serif";
      g.fillText("Build complete", w / 2, h * .35);
      g.fillRect(w / 2 - h / 4, h * .45, h / 2, h / 10);
      return new Promise((r) => c.toBlob(r, "image/png"));
    };
    window.__files = {
      shot: new File([await pic(1504, 376, "#3a6ff0")], "image.png", { type: "image/png" }),
      big: new File([await pic(3000, 2000, "#e0623a")], "wide.png", { type: "image/png" }),
      csv: new File(["city,people\\nOslo,709000\\nBergen,291000\\n"], "data.csv", { type: "text/csv" }),
      pdf: new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" }),
      huge: new File(["x".repeat(300 * 1024)], "huge.json", { type: "application/json" }),
    };
    window.__dt = (...names) => { const dt = new DataTransfer(); for (const n of names) dt.items.add(window.__files[n]); return dt; };
    return true;
  })()`);

type Point = { label: string; x: number; y: number; mask?: number };

const chipNames = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".agent-attachments .file-chip:not(.reading)")].map((c) => c.title));

const clearChips = (page: Page) =>
  page.evaluate(() => {
    for (const b of document.querySelectorAll<HTMLButtonElement>(".agent-attachments .file-chip button")) b.click();
  });

/** Center of the first visible element matching `selector` inside the viewport and `#agent`, or null. */
const centerOf = (page: Page, selector: string, label: string) =>
  page.evaluate(
    ([sel, lbl]) => {
      const pane = document.getElementById("agent")!.getBoundingClientRect();
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const x = Math.min(Math.max(r.left + r.width / 2, pane.left + 4), pane.right - 4);
        const y = Math.min(Math.max(r.top + r.height / 2, pane.top + 4), pane.bottom - 4);
        if (y >= r.top && y <= r.bottom && x >= r.left && x <= r.right) return { label: lbl, x, y };
      }
      return null;
    },
    [selector, label] as const
  );

/** Drops a real PNG file at `pt` via CDP and asserts the drop indicator lights up and the image attaches. */
async function assertDropAttaches(
  page: Page,
  cdp: Awaited<ReturnType<ReturnType<Page["context"]>["newCDPSession"]>>,
  file: string,
  pt: Point
) {
  await clearChips(page);
  const data = { items: [], files: [file], dragOperationsMask: pt.mask ?? 1 };
  await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", x: pt.x, y: pt.y, data });
  await cdp.send("Input.dispatchDragEvent", { type: "dragOver", x: pt.x, y: pt.y, data });
  const lit = await page.evaluate(() => document.getElementById("agent")!.classList.contains("agent-drop"));
  expect(lit, `drop indicator lit at ${pt.label} (${Math.round(pt.x)}, ${Math.round(pt.y)})`).toBe(true);
  await cdp.send("Input.dispatchDragEvent", { type: "drop", x: pt.x, y: pt.y, data });
  await page.waitForFunction(() => document.querySelectorAll(".agent-attachments .file-chip.image:not(.reading)").length == 1, null, {
    timeout: 2_000,
  });
  expect((await chipNames(page))[0], `image attaches at ${pt.label}`).toMatch(/^drop-check\.png/);
  expect(await page.evaluate(() => document.getElementById("agent")!.classList.contains("agent-drop"))).toBe(false);
}

/** Verifies dropping an image anywhere across the open agent pane attaches it to the composer. */
export async function checkAgentPaneDropGrid(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const file = onDisk("drop-check.png");
  const origViewport = page.viewportSize() ?? { width: 1100, height: 800 };
  try {
    // 1. Named UI regions: header, composer & its buttons, thread messages, folded stretch, empty space.
    const named: Point[] = [];
    for (const [sel, label] of [
      [".agent-head", "header"],
      ["#agent-model-btn", "model-picker-button"],
      ["#agent-undo", "header-undo"],
      ["#agent-reset", "header-reset"],
      ["#agent-close", "header-close"],
      ["#agent-log .msg-user", "user-message"],
      ["#agent-log .msg-assistant", "assistant-message"],
      ["#agent-log button.msg-worked", "folded-steps"],
      ["#agent-form", "composer"],
      [".agent-attach", "composer-attach-btn"],
      ["#agent-input", "composer-input"],
      ["#agent-send", "composer-send-btn"],
    ] as const) {
      const pt = await centerOf(page, sel, label);
      if (pt) named.push(pt);
    }
    expect(named.map((p) => p.label)).toContain("header");
    expect(named.map((p) => p.label)).toContain("model-picker-button");
    expect(named.map((p) => p.label)).toContain("user-message");
    expect(named.map((p) => p.label)).toContain("assistant-message");
    expect(named.map((p) => p.label)).toContain("folded-steps");
    expect(named.map((p) => p.label)).toContain("composer-input");
    expect(named.map((p) => p.label)).toContain("composer-send-btn");

    // Empty space in the thread (left margin of #agent-log beside a message or below messages).
    const emptyThread = await page.evaluate(() => {
      const log = document.getElementById("agent-log")!.getBoundingClientRect();
      return { label: "thread-empty-space", x: log.left + 8, y: log.top + log.height / 2 };
    });
    named.push(emptyThread);

    // 2. Open folded steps to drop directly onto a visible tool line.
    await pressOn(page, "#agent-log button.msg-worked");
    await expect.poll(() => page.locator("#agent-log .msg-tool:not([hidden])").count()).toBeGreaterThan(0);
    const toolPt = await centerOf(page, "#agent-log .msg-tool:not([hidden])", "tool-line");
    expect(toolPt).not.toBeNull();
    named.push(toolPt!);

    for (const pt of named) await assertDropAttaches(page, cdp, file, pt);

    // Collapse the stretch again.
    await pressOn(page, "#agent-log button.msg-worked");

    // 3. Open model picker: drop indicator sits above the menu, and dropping on the menu attaches.
    await pressOn(page, "#agent-model-btn");
    await expect.poll(() => page.evaluate(() => !document.getElementById("agent-menu")!.hidden)).toBe(true);
    const menuPt = await centerOf(page, "#agent-menu .pick", "model-picker-menu");
    expect(menuPt).not.toBeNull();
    const stacking = await page.evaluate(() => {
      const pane = document.getElementById("agent")!;
      pane.classList.add("agent-drop");
      const menuZ = Number(getComputedStyle(document.getElementById("agent-menu")!).zIndex) || 0;
      const indicatorZ = Number(getComputedStyle(pane.querySelector(".agent-card")!, "::after").zIndex) || 0;
      pane.classList.remove("agent-drop");
      return { menuZ, indicatorZ };
    });
    expect(stacking.indicatorZ, "drop indicator sits above the open model picker menu").toBeGreaterThan(stacking.menuZ);
    await assertDropAttaches(page, cdp, file, menuPt!);
    await expect.poll(() => page.evaluate(() => document.getElementById("agent-menu")!.hidden)).toBe(true);

    // 4. Scrolled thread (ensure overflow by scrolling up when tall, or scroll top -> bottom).
    const scrolled = await page.evaluate(() => {
      const log = document.getElementById("agent-log")!;
      const filler = document.createElement("div");
      filler.className = "msg-assistant __drop-scroll-filler";
      filler.style.minHeight = `${log.clientHeight + 200}px`;
      filler.textContent = "Scrollable thread content";
      log.append(filler);
      log.scrollTop = 120;
      const r = log.getBoundingClientRect();
      return { scrollTop: log.scrollTop, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    expect(scrolled.scrollTop).toBeGreaterThan(0);
    await assertDropAttaches(page, cdp, file, { label: "scrolled-thread", x: scrolled.x, y: scrolled.y });
    await page.evaluate(() => {
      document.querySelector("#agent-log .__drop-scroll-filler")?.remove();
      const log = document.getElementById("agent-log")!;
      log.scrollTop = log.scrollHeight;
    });

    // 5. A 3x4 grid across the whole pane (space around header, thread, and composer) + move/link drag masks.
    const gridPts = await page.evaluate(() => {
      const r = document.getElementById("agent")!.getBoundingClientRect();
      const pts: { label: string; x: number; y: number; mask?: number }[] = [];
      for (let gx = 0; gx < 3; gx++) {
        for (let gy = 0; gy < 4; gy++) {
          const x = r.left + 8 + ((r.width - 16) * gx) / 2;
          const y = r.top + 8 + ((r.height - 16) * gy) / 3;
          pts.push({ label: `grid-${gx}-${gy}`, x, y });
        }
      }
      // Also verify drag sources whose effectAllowed is move-only (16) or link-only (2) still attach.
      pts.push({ label: "move-mask", x: r.left + r.width / 2, y: r.top + r.height / 2, mask: 16 });
      pts.push({ label: "link-mask", x: r.left + r.width / 2, y: r.top + r.height / 2, mask: 2 });
      return pts;
    });
    for (const pt of gridPts) await assertDropAttaches(page, cdp, file, pt);

    // 6. A stray dragleave with relatedTarget=null while pointer is still inside the pane (WebKit / Shadow DOM)
    // must not extinguish the drop indicator.
    const stayLit = await page.evaluate(() => {
      const pane = document.getElementById("agent")!;
      const r = pane.getBoundingClientRect();
      const dt = new DataTransfer();
      dt.items.add(new File(["x"], "stay.txt", { type: "text/plain" }));
      const mid = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      document
        .getElementById("agent-input")!
        .dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true, cancelable: true, ...mid }));
      document
        .getElementById("agent-input")!
        .dispatchEvent(new DragEvent("dragleave", { dataTransfer: dt, bubbles: true, cancelable: true, ...mid }));
      const inside = pane.classList.contains("agent-drop");
      pane.dispatchEvent(
        new DragEvent("dragleave", { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.right + 40, clientY: r.top })
      );
      const outside = pane.classList.contains("agent-drop");
      return { inside, outside };
    });
    expect(stayLit, "dragleave inside pane keeps indicator lit; outside clears it").toEqual({ inside: true, outside: false });

    // 7. Narrow viewport (phone width): pane still accepts drops across header, thread, composer.
    await page.evaluate(() => document.body.classList.add("no-motion"));
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForFunction(() => Math.round(document.getElementById("agent")!.getBoundingClientRect().width) <= 360);
    const narrowPts = await page.evaluate(() => {
      const r = document.getElementById("agent")!.getBoundingClientRect();
      return [
        { label: "narrow-header", x: r.left + r.width / 2, y: r.top + 20 },
        { label: "narrow-thread", x: r.left + r.width / 2, y: r.top + r.height / 2 },
        { label: "narrow-composer", x: r.left + r.width / 2, y: r.bottom - 20 },
      ];
    });
    for (const pt of narrowPts) await assertDropAttaches(page, cdp, file, pt);
  } finally {
    await clearChips(page);
    await page.setViewportSize(origViewport);
    await page.waitForFunction(() => Math.round(document.getElementById("agent")!.getBoundingClientRect().width) >= 370);
    await page.evaluate(() => document.body.classList.remove("no-motion"));
    await cdp.detach();
  }
}
