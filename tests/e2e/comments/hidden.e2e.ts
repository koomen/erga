// Comments on elements that a page hides and shows (hidden, display, visibility, :has(:checked), details, tabs): a
// thread's card and highlight follow what the page shows now, and the comments' data never changes with it.
//
// C2, budget 1.8 s (tests/e2e/budget.ts). The risk it covers: A comment on an element that the page hides stays on the
// screen, or one on an element that it shows again does not come back; hiding changes the comments' data.
import { readFileSync } from "node:fs";
import { onDisk } from "../helpers/drops";
import { hold } from "../helpers/hold";
import { agentClosed, expect, goto, journey, servers, settle, test } from "../helpers/fixtures";
import { editor } from "../helpers/editor";
import { runTool } from "../helpers/tools";
import { boxFocused, onScreen, theBox, threadsOf, unique } from "./comments";

const s = await servers.main();

const HIDDEN_MOCK = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { max-width: 40rem; margin: 24px auto; font: 16px/1.6 system-ui, sans-serif; }
  [hidden] { display: none !important; }
  .off { display: none; }
  .vh { visibility: hidden; }
  .sw .st-on { display: none; }
  .sw:has(input:checked) .st-on { display: inline; }
  .sw:has(input:checked) .st-off { display: none; }
  .tabs, .acts { display: flex; gap: 8px; margin-bottom: 12px; }
</style>
</head>
<body>
  <div class="tabs">
    <button type="button" id="tab-share" data-tab="share">Share</button>
    <button type="button" id="tab-admin" data-tab="admin">Admin</button>
  </div>
  <div class="mock-panel" data-panel="share">
    <div class="acts">
      <button type="button" id="toggle-mode">Switch mode</button>
      <button type="button" id="toggle-inline">Toggle inline</button>
      <button type="button" id="toggle-css">Toggle class</button>
      <button type="button" id="toggle-vis">Toggle visibility</button>
    </div>
    <p><span data-mode="org">Org link copy</span><span data-mode="open" hidden>Open link copy</span></p>
    <p id="inline-dn">Inline styled note</p>
    <p id="css-dn">Class hidden note</p>
    <p id="vis-hid">Visibility hidden note</p>
    <label class="sw"><input type="checkbox" id="sw"><span class="st-on">Switch enabled</span><span class="st-off">Switch disabled</span></label>
    <details id="det" open><summary id="det-sum">Details heading</summary><p id="det-body">Details body note</p></details>
  </div>
  <div class="mock-panel" data-panel="admin" hidden>
    <p id="tab2-text">Admin setting note</p>
    <p><br></p>
  </div>
  <script>
    (() => {
      const q = (s) => document.querySelector(s);
      const qa = (s) => [...document.querySelectorAll(s)];
      for (const b of qa("[data-tab]")) {
        b.addEventListener("click", () => {
          for (const p of qa(".mock-panel")) p.hidden = p.dataset.panel !== b.dataset.tab;
        });
      }
      let org = true;
      q("#toggle-mode").addEventListener("click", () => {
        org = !org;
        q('[data-mode="org"]').hidden = !org;
        q('[data-mode="open"]').hidden = org;
      });
      q("#toggle-inline").addEventListener("click", () => {
        const el = q("#inline-dn");
        el.style.display = el.style.display === "none" ? "" : "none";
      });
      q("#toggle-css").addEventListener("click", () => q("#css-dn").classList.toggle("off"));
      q("#toggle-vis").addEventListener("click", () => q("#vis-hid").classList.toggle("vh"));
    })();
  </script>
</body>
</html>
`;

journey("comments on hidden elements", () => {
  test("comments follow live element visibility across hidden, display:none, visibility:hidden, :has(:checked), details, and tabs without altering comment data", async ({
    tab,
  }) => {
    const made = await runTool<{ id: string; address: string }>(s.root, "create_document", {
      title: unique("Hidden "),
      files: { "index.html": HIDDEN_MOCK },
    });
    expect(made.error).toBeUndefined();
    const id = made.result!.id;
    const address = s.root + made.result!.address;
    const seed: [string, string][] = [
      ["Org link copy", "org-note"],
      ["Open link copy", "open-note"],
      ["Inline styled note", "inline-note"],
      ["Class hidden note", "css-note"],
      ["Visibility hidden note", "vis-note"],
      ["Switch enabled", "switch-note"],
      ["Details heading", "summary-note"],
      ["Details body note", "details-note"],
      ["Admin setting note", "admin-note"],
    ];
    const added = await Promise.all(
      seed.map(([quote, text]) => runTool(s.root, "comment", { document: id, action: "add", page: "index.html", quote, text }))
    );
    for (const r of added) expect(r.error).toBeUndefined();
    const threadByNote = new Map((await threadsOf(s.root, id)).map((t) => [t.comments[0].text, t.id]));

    await tab.page.setViewportSize({ width: 1440, height: 900 });
    await agentClosed(tab.page);
    await goto(tab.page, `${address}?edit`);
    const ed = editor(tab.page, { address, dir: "", file: "" });
    await ed.loaded();
    await settle(tab.page);

    const visibleNotes = async () =>
      (await ed.comments<string[]>(`[...C.querySelectorAll(".card.th .msg")].map((m) => m.textContent.trim())`))?.sort() ?? [];
    const highlightCount = () =>
      ed.frame<number>(`[...(CSS.highlights.get("erga-comment") ?? []), ...(CSS.highlights.get("erga-comment-on") ?? [])].length`);
    const frame = tab.page.frameLocator("#frame");
    const clickEl = (sel: string) => frame.locator(sel).click();

    // Initial render: only the 6 visible anchors show cards & highlights; hidden span, :has(:checked) span, and inactive tab stay hidden.
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "org-note", "summary-note", "vis-note"]);
    expect(await highlightCount()).toBe(6);

    // Script toggles [hidden] between [data-mode="org"] and [data-mode="open"].
    await clickEl("#toggle-mode");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);
    expect(await highlightCount()).toBe(6);

    // Switching tabs hides Tab 1 ancestor and reveals Tab 2's comment aligned beside its text.
    await clickEl("#tab-admin");
    await expect.poll(visibleNotes).toEqual(["admin-note"]);
    expect(await highlightCount()).toBe(1);
    const adminAt = await onScreen(ed, threadByNote.get("admin-note")!);
    expect(Math.abs(adminAt.card!.top - adminAt.text.top)).toBeLessThanOrEqual(2);

    // Switching back to Share tab hides Admin's comment and restores Share's 6 visible comments.
    await clickEl("#tab-share");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);
    expect(await highlightCount()).toBe(6);

    // Inline display:none, CSS class display:none, and CSS visibility:hidden hide and restore live.
    await clickEl("#toggle-inline");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "open-note", "summary-note", "vis-note"]);
    await clickEl("#toggle-inline");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    await clickEl("#toggle-css");
    await expect.poll(visibleNotes).toEqual(["details-note", "inline-note", "open-note", "summary-note", "vis-note"]);
    await clickEl("#toggle-css");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    await clickEl("#toggle-vis");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note"]);
    expect(await highlightCount()).toBe(5);
    await clickEl("#toggle-vis");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    // CSS :has(input:checked) toggle (no attribute mutation on DOM) shows and hides the switch comment.
    await clickEl("#sw");
    await expect
      .poll(visibleNotes)
      .toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "switch-note", "vis-note"]);
    await clickEl("#sw");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    // Collapsing <details> hides body comment while keeping <summary> comment visible; expanding restores it.
    await clickEl("#det-sum");
    await expect.poll(visibleNotes).toEqual(["css-note", "inline-note", "open-note", "summary-note", "vis-note"]);
    expect(await highlightCount()).toBe(5);
    await clickEl("#det-sum");
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    // Active thread with open Reply box: script-hiding its anchor closes both card and shell box; reshowing restores it.
    await ed.clickIn("erga-comments", `.card.th[data-thread="${threadByNote.get("open-note")}"] .who .nm`);
    await boxFocused(ed, "Reply");
    await ed.frame(`document.querySelector('[data-mode="open"]').hidden = true`);
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "summary-note", "vis-note"]);
    await expect.poll(() => theBox(ed)).toBeNull();
    await ed.frame(`document.querySelector('[data-mode="open"]').hidden = false`);
    await expect.poll(visibleNotes).toEqual(["css-note", "details-note", "inline-note", "open-note", "summary-note", "vis-note"]);

    // Comment data on the server is untouched: all 9 open threads still exist.
    expect((await threadsOf(s.root, id)).length).toBe(9);

    // A picture-only reply on an empty line in the hidden tab. Its pin pulses until the picture itself appears.
    const user = unique("cy");
    expect((await runTool(s.root, "share_document", { document: id, login: user, role: "commenter" })).ok).toBe(true);
    const addedLine = await runTool(s.root, "comment", {
      document: id,
      action: "add",
      page: "index.html",
      quote: "<p><br></p>",
      text: "Map?",
    });
    const thread = addedLine.result!.thread.id;
    const picture = await hold(tab.page, { url: /\/api\/comment-images\// });
    const images = [{ base64: readFileSync(onDisk("map.png"), "base64") }];
    expect((await runTool(s.root, "comment", { document: id, action: "reply", thread, images }, { user })).ok).toBe(true);
    await clickEl("#tab-admin");
    const pin = () => ed.comments<string>('C.querySelector(".pin")?.className');
    await expect.poll(pin).toBe("pin unread");
    await ed.clickIn("erga-comments", ".pin");
    await expect.poll(() => picture.waiting()).toBe(1);
    await expect.poll(pin).toBe("pin unread on");
    await picture.end();
    await expect.poll(pin).toBe("pin on");

    // A reply behind the full-size map is still unread. Esc uncovers the card.
    await ed.clickIn("erga-comments", ".th:not(.dim) .pic");
    const whole = () => ed.comments<boolean>('!!C.querySelector("#whole")');
    await expect.poll(whole).toBe(true);
    expect((await runTool(s.root, "comment", { document: id, action: "reply", thread, text: "North entrance" }, { user })).ok).toBe(true);
    await expect.poll(pin).toBe("pin unread on");
    expect(await whole()).toBe(true);
    await ed.press("Escape");
    await expect.poll(pin).toBe("pin on");
  });
});
