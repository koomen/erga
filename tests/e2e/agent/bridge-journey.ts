// Local ACP bridge checks inside tests/e2e/agent/turn.e2e.ts: no-key panel off, bridge connect, permission cards,
// Yjs disk sync, a double-click on Send (no Stop), messages sent during a turn steer it at once (a refusal shows Not
// sent; nothing goes at the turn's end; an idle send, and one sent while it is on its way steers, or shows Not sent if
// it overtakes it; an unconfirmed steer, then the agent's late ok), blocked auto-expand, per-session thread isolation, disconnect notice without auto-switch, and reconnect.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync";
import type { ToBridge } from "../../../contracts/bridge/protocol";
import { openEditor } from "../helpers/editor";
import { expect, settle, until, type Server, type Tab } from "../helpers/fixtures";
import { hold } from "../helpers/hold";
import { onDisk } from "../helpers/drops";
import { newToken } from "../helpers/new-token";
import { answered, answers, atPlace, logPlace, newConversation, paneOpen, say } from "./panel";
import { clickOn, pressOn } from "../helpers/press";
import { inWay } from "../viewer/viewer";

/**
 * With them, the panel's menu from its first state to its last: Connected agents with no agent, Connect an agent (which
 * closes when the agent connects), an agent's Disconnect and a dropped agent's Remove, and a bridge that comes back.
 */
export async function runLocalBridgeChecks(tab: Tab, off: Server): Promise<void> {
  const ed = await openEditor(tab, off, "page");
  await ed.openAgent();
  const state = () =>
    ed.eval<{ hint: string; hidden: boolean; disabled: string | null; title: string }>(
      `(() => { const h = document.getElementById("agent-hint"), b = document.getElementById("agent-send"); return { hint: h.innerText, hidden: h.hidden, disabled: b.getAttribute("aria-disabled"), title: b.title }; })()`
    );
  const offHint = "To enable the agent, add an LLM provider key. Or connect your own agent.";
  await expect.poll(async () => (await state()).hidden).toBe(false);
  let st = await state();
  expect(st.hint).toBe(offHint);
  expect(st.disabled).toBe("true");
  expect(st.title).toMatch(/agent is off.*ANTHROPIC_API_KEY/);
  await ed.type("hello");
  await ed.press("Enter");
  await ed.settle();
  st = await state();
  expect(st.hidden).toBe(false);
  expect(st.hint).toBe(offHint);
  const typed = () => ed.eval<string>(`document.getElementById("agent-input").value`);
  expect(await typed()).toBe("hello");

  // The panel's menu, with no agent and no key: Connected agents, with Connect your agent… alone. It opens Connect an
  // agent, in the middle of the page; the bridge's row has the installer's line and this document's address.
  const page = tab.page;
  /** The menu as it shows: its head's text, then each section's title and each row ("✓": in use; then its button's tooltip). */
  const menu = () =>
    ed.eval<string[]>(
      `[document.getElementById("agent-model").textContent, ...[...document.querySelectorAll("#agent-menu:not([hidden]) > *")].map((x) => x.classList.contains("grp") ? "# " + x.textContent : (x.querySelector('[aria-checked="true"]') ? "✓ " : "") + x.querySelector(".name").textContent + (x.querySelector(".dc") ? " [" + (x.querySelector(".dc").dataset.tip ?? x.querySelector(".dc").textContent) + "]" : ""))]`
    );
  await pressOn(page, "#agent-model-btn");
  expect(await menu()).toEqual(["Erga Agent (off)", "# Connected agents", "Connect your agent…"]);
  await pressOn(page, "#agent-menu .row.add .pick");
  const dialog = page.locator("erga-connect dialog");
  await expect.poll(() => dialog.evaluate((d: HTMLDialogElement) => d.open)).toBe(true);
  expect(await dialog.locator(".head b").allTextContents()).toEqual([
    "Use the Erga Bridge (Recommended)",
    "Connect via MCP",
    "Connect via token",
  ]);
  expect(await dialog.locator(".detail:not([hidden])").count()).toBe(0);
  const centre = await dialog.evaluate((d) => {
    const r = d.getBoundingClientRect();
    return [Math.round(r.left + r.width / 2 - innerWidth / 2), Math.round(r.top + r.height / 2 - innerHeight / 2)];
  });
  expect(centre.every((n) => Math.abs(n) <= 1)).toBe(true);
  await pressOn(page, inWay("bridge", ".head"));
  const address = await ed.eval<string>(`document.querySelector('meta[name="erga-address"]').content`);
  expect(await dialog.locator('[data-way="bridge"] pre').textContent()).toBe(
    `Connect to this Erga document with the Erga Bridge:\ncurl -fsSL ${off.root}/bridge/install.sh | sh\nerga-bridge connect ${off.root}${address}`
  );
  expect(await dialog.locator('[data-way="bridge"] .label').textContent()).toBe("Paste this into your agent");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: off.root });
  await pressOn(page, inWay("bridge", ".copy"));
  await expect.poll(() => dialog.locator('[data-way="bridge"] .wait').isVisible()).toBe(true);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("erga-bridge connect");

  const docId = await ed.eval<string>(`document.querySelector('meta[name="erga-doc"]').content`);
  const { token, error } = await newToken(off.root, { label: "Erga Bridge" });
  expect(error, "agent token for local bridge").toBe("");
  const syncRoot = mkdtempSync(join(tmpdir(), "erga-bridge-e2e-"));
  const syncDir = join(syncRoot, "doc");
  const sync = new YjsDiskSync({
    origin: off.root,
    docId,
    dir: syncDir,
    base: join(syncRoot, "synced"),
    token: async () => token,
    watch: (() => ({ close() {} })) as unknown as typeof watch,
    pollEveryMs: 40,
  });
  const received: ToBridge[] = [];
  /** The fake agent asks before it edits; while `plain`, it only works, and the test ends its turn. */
  let plain = false;
  /** Why the fake agent refuses a steer now; "": it takes it. */
  let refuseSteer = "";
  /** The fake agent says nothing of a steer yet (as an ACP agent, until its turn's end); the test answers for it. */
  let quietSteer = false;
  const ask = { t: "tool" as const, id: "bridge-call-1", name: "edit_file", path: "index.html" };
  const bridge = new ErgaBridgeClient({
    origin: off.root,
    id: "e2e-antigravity",
    agent: "antigravity",
    label: 'Antigravity ("repo")',
    version: "dev",
    token: async () => token,
    // (It takes a steer into the turn that runs, and says so: as bridge/drivers/codex-app.ts does.)
    steer: true,
    onMessage(msg) {
      received.push(msg);
      if (msg.type == "prompt" && msg.steer) {
        if (!quietSteer)
          bridge.send({
            type: "steered",
            doc: msg.doc,
            id: msg.id ?? "",
            ok: !refuseSteer,
            ...(refuseSteer ? { reason: refuseSteer } : {}),
          });
      } else if (msg.type == "prompt" && !plain) {
        bridge.sendEvent(msg.doc, {
          ...ask,
          status: "asking",
          detail: "Edit index.html",
          choices: [
            { id: "deny", label: "Deny", kind: "deny" },
            { id: "allow_once", label: "Allow once", kind: "allow" },
            { id: "__erga_allow_session__", label: "Allow all (session)", kind: "always" },
          ],
        });
      } else if (msg.type == "answer" && msg.id == ask.id) {
        bridge.sendEvent(msg.doc, { ...ask, status: msg.approve ? "done" : "error" });
        if (msg.approve) {
          const f = join(syncDir, "index.html");
          writeFileSync(f, readFileSync(f, "utf8").replace("<h1>Launch notes</h1>", "<h1>Edited by local bridge</h1>"));
          void sync.flush().then(() => {
            bridge.sendEvent(msg.doc, { t: "text", delta: "Updated from local Antigravity." });
            bridge.sendEvent(msg.doc, { t: "busy", busy: false });
            bridge.turnDone(msg.doc);
          });
        }
      }
    },
  });
  try {
    await Promise.all([sync.start(), bridge.start()]);
    bridge.bind(docId, { label: 'Antigravity ("repo")', sessionId: "e2e-s1" });

    // The agent connects: Connect an agent closes by itself, and the panel is on the agent.
    await until(
      () =>
        ed.eval<boolean>(
          `document.getElementById("agent-model").textContent == 'Antigravity ("repo")' && document.getElementById("agent-hint").hidden && document.querySelector(".agent-head")?.classList.contains("is-local")`
        ),
      5_000,
      "chat-native bridge enables panel"
    );
    await expect.poll(() => dialog.evaluate((d: HTMLDialogElement) => d.open)).toBe(false);
    await pressOn(page, "#agent-model-btn");
    expect(await menu()).toEqual([
      'Antigravity ("repo")',
      "# Connected agents",
      '✓ Antigravity ("repo") [Disconnect]',
      "Connect your agent…",
    ]);
    expect(await page.getAttribute("#agent-menu .dc", "aria-label")).toBe('Disconnect Antigravity ("repo")');
    // The arrow keys go from button to button, from the row in use; Escape closes the menu, not the panel.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    expect(await ed.eval<string>(`document.activeElement.closest(".row").className + " " + document.activeElement.className`)).toBe(
      "row add pick"
    );
    await page.keyboard.press("Escape");
    expect(await ed.eval<boolean>(`document.getElementById("agent-menu").hidden && document.body.classList.contains("agent-open")`)).toBe(
      true
    );
    // "hello" was typed for Erga's own agent: the connected agent's box is empty.
    expect(await typed()).toBe("");
    await say(tab.page, "Update the heading");
    const card = tab.page.locator("#agent-log .msg-tool.asking");
    const allow = card.getByRole("button", { name: "Allow all (session)" });
    await until(() => allow.isVisible(), 5_000, "permission choices");
    expect(await card.locator(".ask-acts button").allTextContents()).toEqual(["Deny", "Allow once", "Allow all (session)"]);
    await allow.click();
    await answered(tab.page, "Updated from local Antigravity.", 5_000);
    await expect.poll(() => ed.textOf("h1")).toBe("Edited by local bridge");
    expect(received.map((m) => m.type)).toEqual(["prompt", "answer"]);
    expect(received[1]).toMatchObject({ type: "answer", id: "bridge-call-1", approve: true, choice: "__erga_allow_session__" });

    // Pete double-clicked Send: its second click landed on Stop, which had taken Send's place, and his message waited
    // 22 minutes for an answer. The button is always Send now: a double-click sends the message one time.
    const box = () =>
      ed.eval<{ button: string; off: string | null; hint: string | null; placeholder: string; working: boolean }>(
        `(() => { const b = document.getElementById("agent-send"), h = document.getElementById("agent-hint"); return { button: b.textContent, off: b.getAttribute("aria-disabled"), hint: h.hidden ? null : h.innerText, placeholder: document.getElementById("agent-input").placeholder, working: document.getElementById("agent-fab").classList.contains("busy") }; })()`
      );
    plain = true;
    received.length = 0;
    await tab.page.focus("#agent-input");
    await tab.page.keyboard.insertText("Use the Erga Bridge (Recommended)");
    await tab.page.dblclick("#agent-send");
    await until(() => received.length > 0, 5_000, "the message reaches the bridge");
    await settle(tab.page);
    expect(received.map((m) => m.type)).toEqual(["prompt"]);
    expect(await box()).toEqual({
      button: "Send",
      off: "true",
      hint: null,
      placeholder: "Steer the agent's turn…",
      working: true,
    });
    // A message typed while the agent works was shown as sent, though the agent had it only at the turn's end. Pete
    // (17 December): "We should just _always_ steer the current agent". Enter sends it into the turn that runs, at once,
    // and it shows as sent only once the agent has confirmed it (this bridge says it can steer).
    const userLines = () =>
      ed.eval<string[]>(`[...document.querySelectorAll("#agent-log .msg-user:not(.pending):not(.failed)")].map((e) => e.textContent)`);
    const unsent = () =>
      ed.eval<string[]>(`[...document.querySelectorAll("#agent-log .msg-user.failed .send-failed")].map((e) => e.textContent)`);
    await say(tab.page, "And in bold");
    await until(() => received.length == 2, 5_000, "the steer reaches the bridge with no other press");
    expect(received[1]).toMatchObject({ type: "prompt", text: "And in bold", steer: true });
    await expect.poll(userLines).toEqual(["Update the heading", "Use the Erga Bridge (Recommended)", "And in bold"]);
    // The agent refuses one (its turn moved on): it shows Not sent, with Try again, and goes to no next turn.
    refuseSteer = "the turn has ended";
    const beforeRefusal = tab.errors.length;
    const [refusal] = await Promise.all([
      page.waitForResponse((r) => r.request().method() == "POST" && r.url() == `${off.root}/api/agent?doc=${docId}`),
      say(tab.page, "And in italics"),
    ]);
    expect(refusal.request().postDataJSON()).toMatchObject({ text: "And in italics", steer: true });
    expect(refusal.status()).toBe(409);
    await until(() => received.length == 3, 5_000, "the second steer reaches the bridge");
    expect(received[2]).toMatchObject({ type: "prompt", text: "And in italics", steer: true });
    await expect.poll(unsent).toEqual(["Not sent: the turn has ended. Try again"]);
    // Chromium may log the refused POST. Take out just its one resource error, as in documents.e2e.ts.
    const resourceError = "console.error: Failed to load resource: the server responded with a status of 409 (Conflict)";
    const conflict = tab.errors.indexOf(resourceError, beforeRefusal);
    if (conflict >= 0) tab.errors.splice(conflict, 1);
    expect(await userLines()).toEqual(["Update the heading", "Use the Erga Bridge (Recommended)", "And in bold"]);
    refuseSteer = "";
    // The turn ends: nothing goes by itself, neither the steered message again nor the refused one.
    bridge.sendEvent(docId, { t: "text", delta: "Both done." });
    bridge.sendEvent(docId, { t: "busy", busy: false });
    bridge.turnDone(docId);
    await answered(tab.page, "Both done.", 5_000);
    await settle(tab.page);
    expect(received.length).toBe(3);
    expect(await box()).toEqual({ button: "Send", off: "true", hint: null, placeholder: "Ask the agent…", working: false });
    // Try again, the person's own press, with the agent idle: the message goes as a new one, once.
    await clickOn(tab.page, "#agent-log .msg-user.failed .send-failed button");
    await until(() => received.length == 4, 5_000, "Try again sends it");
    expect(received[3]).toMatchObject({ type: "prompt", text: "And in italics", id: (received[2] as { id?: string }).id });
    expect(received[3]).not.toHaveProperty("steer");
    await expect.poll(unsent).toEqual([]);
    bridge.sendEvent(docId, { t: "text", delta: "Italics too." });
    bridge.sendEvent(docId, { t: "busy", busy: false });
    bridge.turnDone(docId);
    await answered(tab.page, "Italics too.", 5_000);
    // Idle, a message is sent at once, as before. One typed while the server doesn't have it yet (held here) steers the
    // turn it starts: the pane already shows the agent at work.
    const post = new RegExp(`/api/agent\\?doc=${docId}$`);
    const posted = (text: string) =>
      page.waitForRequest((r) => r.method() == "POST" && r.url().endsWith(`/api/agent?doc=${docId}`) && !!r.postData()?.includes(text));
    const first = await hold(page, { url: post, method: "POST", body: '"One more thing"' });
    const second = await hold(page, { url: post, method: "POST", body: '"And one after it"' });
    await say(tab.page, "One more thing");
    await say(tab.page, "And one after it");
    await until(async () => (await first.waiting()) == 1 && (await second.waiting()) == 1, 5_000, "both messages are posted");
    const [firstPost] = await Promise.all([posted('"One more thing"'), first.pass()]);
    expect(firstPost.postDataJSON()).not.toHaveProperty("steer");
    await until(() => received.length == 5, 5_000, "the first message reaches the bridge");
    const [secondPost] = await Promise.all([posted('"And one after it"'), second.pass()]);
    expect(secondPost.postDataJSON()).toMatchObject({ text: "And one after it", steer: true });
    await until(() => received.length == 6, 5_000, "the second steers the first one's turn");
    expect(received[4]).not.toHaveProperty("steer");
    expect(received[5]).toMatchObject({ type: "prompt", text: "And one after it", steer: true });
    // The agent doesn't say in time that it has a steer (the server waits 20 s, steers.ts; here the tab gets at once
    // the answer the server gives then, routes.ts): Delivery unconfirmed, with no Try again, which could send it twice.
    // The agent's late ok puts it in the transcript, once.
    quietSteer = true;
    const late = await hold(page, { url: post, method: "POST", body: '"And underline it"' }, { answers: true });
    await say(tab.page, "And underline it");
    await until(() => received.length == 7, 5_000, "the steer reaches the bridge");
    expect(received[6]).toMatchObject({ type: "prompt", text: "And underline it", steer: true });
    await late.answer(200, { ok: true, unconfirmed: true });
    const unconfirmed = page.locator("#agent-log .msg-user.unconfirmed");
    await expect
      .poll(() => unconfirmed.locator(".send-unconfirmed").allTextContents())
      .toEqual([
        "Delivery unconfirmed: the agent hasn't said it has this message. It may have it, even after this turn ends; it shows here as sent once it does, or Not sent if it refuses it.",
      ]);
    expect(await unconfirmed.locator("button").count()).toBe(0);
    bridge.sendEvent(docId, { t: "busy", busy: false });
    bridge.turnDone(docId);
    bridge.send({ type: "steered", doc: docId, id: (received[6] as { id?: string }).id ?? "", ok: true });
    await expect.poll(async () => (await userLines()).slice(-3)).toEqual(["One more thing", "And one after it", "And underline it"]);
    expect(await unconfirmed.count()).toBe(0);
    quietSteer = false;
    await Promise.all([first.end(), second.end(), late.end()]);
    bridge.sendEvent(docId, { t: "text", delta: "Done." });
    await answered(tab.page, "Done.", 5_000);
    // The second overtakes the first on its way (a slow first request): no turn runs for it to go into, and it never
    // waits for one. It shows Not sent at once, for the person's Try again; the first goes as before.
    const slow = await hold(page, { url: post, method: "POST", body: '"Rename the page"' });
    const quick = await hold(page, { url: post, method: "POST", body: '"Keep the date"' });
    await say(tab.page, "Rename the page");
    await say(tab.page, "Keep the date");
    await until(async () => (await slow.waiting()) == 1 && (await quick.waiting()) == 1, 5_000, "both messages are posted");
    const beforeOvertake = tab.errors.length;
    await quick.pass();
    await expect.poll(unsent).toEqual(["Not sent: no turn is running. Try again"]);
    const overtaken = tab.errors.indexOf(resourceError, beforeOvertake);
    if (overtaken >= 0) tab.errors.splice(overtaken, 1);
    await slow.pass();
    await until(() => received.length == 8, 5_000, "the first message reaches the bridge");
    expect(received[7]).toMatchObject({ type: "prompt", text: "Rename the page" });
    expect(received[7]).not.toHaveProperty("steer");
    await Promise.all([slow.end(), quick.end()]);
    bridge.sendEvent(docId, { t: "text", delta: "Renamed." });
    bridge.sendEvent(docId, { t: "busy", busy: false });
    bridge.turnDone(docId);
    await answered(tab.page, "Renamed.", 5_000);

    // Sign-in refuses two ordinary browser sends while the bridge stays connected. A later GET must
    // leave the sign-in link opening elsewhere and the pane able to reconnect and hear both answers.
    received.length = 0;
    const attempts: { id: string; text: string; files: { data: string }[]; steer?: boolean }[] = [];
    const since = tab.errors.length;
    await page.route(
      (url) => url.pathname == "/api/agent",
      (route) => {
        if (route.request().method() == "POST") {
          attempts.push(route.request().postDataJSON());
          if (attempts.length <= 2 || attempts.length == 5) return route.fulfill({ status: 401 });
          if (attempts.length == 6) return route.fulfill({ status: 503 });
        }
        return route.continue();
      }
    );
    const failed = page.locator("#agent-log .msg-user.failed").filter({ hasText: "Trail" });
    await say(page, "Trail notes");
    await failed.getByText("Sign in").waitFor();
    await page.setInputFiles("#agent-form input[type=file]", onDisk("trail.png"));
    await page.waitForSelector(".agent-attachments .image:not(.reading)");
    await say(page, "Trail map");
    await failed.locator("img").waitFor();
    await page.focus("#agent-input");
    await page.keyboard.insertText("Still writing");
    await page.route("**/api/agent", (r) => r.fulfill({ status: 401 }), { times: 1 });
    expect(await ed.eval<number>('fetch("/api/agent").then(r => r.status)')).toBe(401);
    expect(await page.getAttribute(".erga-live-note a", "target")).toBe("_blank");
    expect(await failed.locator('a[target="_blank"][rel~="noopener"]').count()).toBe(2);
    // A return from sign-in. The browser in this test keeps every tab focused. A failed check
    // can't unlock anything. Only the third one, with the original account, restores the rows.
    const back = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const cover = page.locator(".agent-recovery");
    for (const status of [503, 403]) {
      await page.route("**/api/agent?fresh*", (r) => r.fulfill({ status }), { times: 1 });
      await back();
      await expect.poll(() => cover.textContent()).toContain(status == 503 ? "Couldn’t check sign-in" : "cannot access");
      expect(await failed.first().isVisible()).toBe(false);
      expect(await page.isVisible("#agent-input")).toBe(false);
      expect(await failed.locator("img").isVisible()).toBe(false);
    }
    await back();
    const again = failed.getByText("Try again");
    await expect.poll(() => again.count()).toBe(2);
    expect(attempts.length).toBe(2);
    expect(received).toEqual([]);
    for (const n of [1, 0]) {
      await again.nth(n).dblclick();
      await until(() => received.length == 2 - n, 5000, "only the chosen message reaches the bridge");
      const before = attempts[n];
      const after = attempts.at(-1)!;
      expect([after.id, after.text, after.files, after.steer]).toEqual([before.id, before.text, before.files, undefined]);
      const last = received.at(-1);
      if (last?.type != "prompt") throw new Error("Expected a prompt");
      expect([last.id, last.text, last.steer, last.files?.[0]?.data]).toEqual([before.id, before.text, undefined, before.files[0]?.data]);
      bridge.sendEvent(docId, { t: "text", delta: "Got " + before.text });
      bridge.sendEvent(docId, { t: "busy", busy: false });
      bridge.turnDone(docId);
      await answered(page, "Got " + before.text, 5000);
    }
    expect(attempts.length).toBe(4);
    expect(attempts[1].files[0].data.length).toBeGreaterThan(0);
    expect(await failed.count()).toBe(0);
    expect(await typed()).toBe("Still writing");
    await page.fill("#agent-input", "");
    // A retry with no receipt is ambiguous. Don't offer to send it again or hold every future reload.
    const canLeave = () => page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    await say(page, "Trail conditions");
    await failed.getByText("Check again").waitFor();
    expect(await canLeave()).toBe(false);
    await failed.getByText("Check again").click();
    await again.click();
    const unknown = page.locator(".msg-user.unconfirmed").filter({ hasText: "Trail conditions" });
    await unknown.getByText(/Delivery unconfirmed/).waitFor();
    expect(await unknown.getByText("Try again").count()).toBe(0);
    expect(await canLeave()).toBe(true);
    expect(attempts.length).toBe(6);
    tab.errors.splice(since, Infinity, ...tab.errors.slice(since).filter((s) => !/status of (401|403|503)/.test(s)));
    plain = false;

    await pressOn(tab.page, "#agent-close");
    await expect.poll(() => paneOpen(tab.page)).toBe(false);
    const ask2 = { t: "tool" as const, id: "bridge-call-2", name: "run_command", path: "check" };
    bridge.sendEvent(docId, { ...ask2, status: "asking", detail: "Run checks" });
    await expect.poll(() => paneOpen(tab.page)).toBe(true);
    expect(await ed.eval<string | null>(`localStorage.getItem("erga:agent:v1:" + ${JSON.stringify(docId)})`)).toBe("closed");

    await pressOn(tab.page, "#agent-close");
    await expect.poll(() => paneOpen(tab.page)).toBe(false);
    bridge.sendEvent(docId, { t: "busy", busy: false });
    await settle(tab.page);
    expect(await paneOpen(tab.page)).toBe(false);
    bridge.sendEvent(docId, { ...ask2, status: "done" });

    await pressOn(tab.page, "#agent-fab");
    // A message half typed for the agent's first thread is not in its second one.
    await tab.page.focus("#agent-input");
    await tab.page.keyboard.type("for the first thread");
    bridge.bind(docId, { label: 'Antigravity ("repo")', sessionId: "e2e-s2" });
    await until(
      () =>
        ed.eval<boolean>(
          `document.getElementById("agent").dataset.thread == "local:e2e-antigravity:e2e-s2" && !document.getElementById("agent-log").children.length`
        ),
      5_000,
      "2nd local thread"
    );
    bridge.sendEvent(docId, { t: "text", delta: "Fresh thread." });
    await answered(tab.page, "Fresh thread.", 5_000);
    expect(await answers(tab.page)).toEqual(["Fresh thread."]);
    expect(await typed()).toBe("");
    await tab.page.keyboard.type("for the second thread");

    // New thread (#agent-reset) rotates the server threadId and sends it to the bridge. Even if a mid-turn WS drop
    // happens and the bridge reconnects with a diverged sessionId, the reset thread and its in-flight reply survive.
    plain = true;
    received.length = 0;
    await newConversation(page);
    await until(() => received.some((m) => m.type == "reset"), 5_000, "reset frame reaches bridge");
    const resetFrame = received.find((m): m is Extract<ToBridge, { type: "reset" }> => m.type == "reset")!;
    expect(typeof resetFrame.threadId == "string" && resetFrame.threadId.length > 0).toBe(true);
    const resetThread = `local:e2e-antigravity:${resetFrame.threadId}`;
    await until(
      () => ed.eval<boolean>(`document.getElementById("agent").dataset.thread == ${JSON.stringify(resetThread)}`),
      5_000,
      "panel switches to reset thread"
    );
    received.length = 0;
    await say(tab.page, "Any reason we didn't use an alb?");
    await until(() => received.some((m) => m.type == "prompt"), 5_000, "question reaches bridge after reset");
    bridge.sendEvent(docId, { t: "busy", busy: true });
    bridge.sendEvent(docId, { t: "text", delta: "Checking the proxy config." });
    bridge.sendEvent(docId, { t: "tool", id: "alb-tool", name: "bash", path: "deploy/caddy", status: "running" });
    bridge.sendEvent(docId, { t: "tool", id: "alb-tool", name: "bash", path: "deploy/caddy", status: "done" });
    await expect.poll(() => answers(tab.page)).toEqual(["Checking the proxy config."]);
    await tab.page.focus("#agent-input");
    await tab.page.keyboard.type("for the reset thread");
    plain = false;

    // Disconnect mid-turn: must stay on the disconnected local agent (never auto-switch), keep its transcript,
    // show #agent-banner.disconnected directly above #agent-form, and disable Send.
    bridge.stop();
    await until(
      () =>
        ed.eval<boolean>(
          `(() => {
            const b = document.getElementById("agent-banner"), f = document.getElementById("agent-form");
            const opt = document.getElementById("agent-model").textContent;
            return !b.hidden && b.classList.contains("disconnected") && b.getBoundingClientRect().bottom <= f.getBoundingClientRect().top + 1
              && opt == 'Antigravity ("repo") (disconnected)'
              && document.querySelector(".agent-head")?.classList.contains("is-disconnected")
              && document.getElementById("agent-fab")?.classList.contains("disconnected")
              && document.getElementById("agent-hint").hidden
              && document.getElementById("agent-send").getAttribute("aria-disabled") == "true";
          })()`
        ),
      5_000,
      "disconnect notice directly above input without auto-switch"
    );
    expect(await answers(tab.page)).toEqual(["Checking the proxy config."]);
    expect(await ed.eval<string>(`document.getElementById("agent-banner").innerText`)).toContain('Disconnected from Antigravity ("repo")');
    expect(await ed.eval<string>(`document.getElementById("agent-input").placeholder`)).toBe('Antigravity ("repo") is disconnected');
    // In the menu, the agent that dropped has Remove where a connected one has Disconnect.
    await pressOn(page, "#agent-model-btn");
    expect(await menu()).toEqual([
      'Antigravity ("repo") (disconnected)',
      "# Connected agents",
      '✓ Antigravity ("repo") (disconnected) [Remove]',
      "Connect your agent…",
    ]);
    await pressOn(page, "#agent-model-btn");

    // Reconnect with a diverged sessionId and an older bridge version: same bridge resumes seamlessly, preserves the
    // reset thread, receives the server's auto-update offer from the PersonAgent DO's manifest, and delivers the rest
    // of the interrupted turn.
    const latest = (await (await fetch(`${off.root}/bridge/latest.json`)).json()) as { version: string; sha256: string };
    expect(latest.version).toBeTruthy();
    expect(latest.sha256).toBeTruthy();
    const told: string[] = [];
    const updates: { version: string; sha256: string }[] = [];
    const bridge2 = new ErgaBridgeClient({
      origin: off.root,
      id: "e2e-antigravity",
      agent: "antigravity",
      label: 'Antigravity ("repo")',
      version: "0000000old",
      initialReconnect: true,
      reconnectMs: 30,
      token: async () => token,
      onMessage: (msg) => {
        if (msg.type == "update") updates.push({ version: msg.version, sha256: msg.sha256 });
        else told.push(msg.type);
      },
    });
    try {
      bridge2.bind(docId, { label: 'Antigravity ("repo")', sessionId: "e2e-s-diverged" }, { reconnect: true });
      await bridge2.start();
      await until(() => updates.length > 0, 5_000, "PersonAgent DO pushes update offer to older bridge");
      expect(updates).toEqual([{ version: latest.version, sha256: latest.sha256 }]);
      await until(
        () =>
          ed.eval<boolean>(
            `(() => {
              const b = document.getElementById("agent-banner");
              return !b.hidden && b.classList.contains("reconnected")
                && !document.querySelector(".agent-head")?.classList.contains("is-disconnected")
                && !document.getElementById("agent-fab")?.classList.contains("disconnected");
            })()`
          ),
        5_000,
        "reconnect notice and cleared disconnect chrome"
      );
      expect(await ed.eval<string>(`document.getElementById("agent").dataset.thread`)).toBe(resetThread);
      expect(await answers(tab.page)).toEqual(["Checking the proxy config."]);
      bridge2.sendEvent(docId, { t: "busy", busy: true });
      bridge2.sendEvent(docId, { t: "text", delta: "We dropped the load balancer because it stayed simpler." });
      bridge2.sendEvent(docId, { t: "busy", busy: false });
      bridge2.turnDone(docId);
      await answered(tab.page, "We dropped the load balancer because it stayed simpler.", 5_000);
      expect(await answers(tab.page)).toEqual(["Checking the proxy config.", "We dropped the load balancer because it stayed simpler."]);

      // Disconnect, from the menu. The agent is at work: the first press asks ("Stop and disconnect"), the second one
      // disconnects. Its bridge is told; the agent leaves the list; with no other agent and no key, the panel is off,
      // with no notice of a dropped agent. The bridge comes back by itself: it is told again, and stays out.
      // (The press comes after the page shows the agent at work: before that, Disconnect asks nothing. On a slow
      // machine the press was first, about one run in twelve on GitHub's runner.)
      bridge2.sendEvent(docId, { t: "busy", busy: true });
      await expect.poll(async () => (await box()).working).toBe(true);
      // This bridge can't steer: the box says so, and promises no later delivery.
      await expect.poll(async () => (await box()).placeholder).toBe("This agent can't be steered during a turn");
      await pressOn(page, "#agent-model-btn");
      await pressOn(page, "#agent-menu .dc");
      expect(await menu()).toEqual([
        'Antigravity ("repo")',
        "# Connected agents",
        '✓ Antigravity ("repo") [Stop and disconnect]',
        "Connect your agent…",
      ]);
      expect(told).toEqual([]);
      await pressOn(page, "#agent-menu .dc.sure");
      await until(
        () => told.filter((t) => t == "disconnect").length >= 2,
        8_000,
        "the bridge is told to disconnect, and again when it comes back"
      );
      await expect.poll(async () => (await state()).hint).toBe(offHint);
      expect(await ed.eval<boolean>(`document.getElementById("agent-banner").hidden && document.getElementById("agent-menu").hidden`)).toBe(
        true
      );
      await pressOn(page, "#agent-model-btn");
      expect(await menu()).toEqual(["Erga Agent (off)", "# Connected agents", "Connect your agent…"]);
      await pressOn(page, "#agent-model-btn");
      // Back on Erga's own agent: its half message. The agent that left took what was typed for its threads.
      expect(await typed()).toBe("hello");
      expect(
        await ed.eval<string[]>(`Object.keys(localStorage).filter((k) => k.includes("draft")).map((k) => localStorage.getItem(k))`)
      ).toEqual(["hello"]);
    } finally {
      bridge2.stop();
    }

    // Attached live session: shows truthful name, offers Detach (never "Stop and disconnect") even while busy,
    // and mirrors terminal-typed turns (user bubble + tool + reply) straight into the document's pane.
    const attachedTold: string[] = [];
    /** The attached session's bridge, connected: `claude-code attach`. */
    const attach = async () => {
      const b = new ErgaBridgeClient({
        origin: off.root,
        id: "attach-e2e-cc",
        agent: "claude-code",
        label: "Claude Code (manager)",
        version: "dev",
        attached: true,
        token: async () => token,
        onMessage: (msg) => void attachedTold.push(msg.type),
      });
      await b.start();
      b.bind(docId, { label: "Claude Code (manager)", sessionId: "cc-live-e2e", attached: true });
      await until(
        () => ed.eval<boolean>(`document.getElementById("agent-model").textContent == "Claude Code (manager)"`),
        5_000,
        "attached session in header"
      );
      return b;
    };
    let attached = await attach();
    try {
      await pressOn(page, "#agent-model-btn");
      expect(await menu()).toEqual([
        "Claude Code (manager)",
        "# Connected agents",
        "✓ Claude Code (manager) [Detach]",
        "Connect your agent…",
      ]);
      expect(await page.getAttribute("#agent-menu .dc", "aria-label")).toBe("Detach Claude Code (manager)");
      await pressOn(page, "#agent-model-btn");

      // Mirror a turn typed directly in the terminal into Erga's pane.
      attached.sendEvent(docId, { t: "user", text: "Typed in terminal" });
      attached.sendEvent(docId, { t: "busy", busy: true });
      attached.sendEvent(docId, { t: "tool", id: "term-1", name: "edit", path: "index.html", status: "running" });
      attached.sendEvent(docId, { t: "tool", id: "term-1", name: "edit", path: "index.html", status: "done" });
      attached.sendEvent(docId, { t: "text", delta: "Answered from running terminal." });
      attached.sendEvent(docId, { t: "busy", busy: false });
      attached.turnDone(docId);
      await answered(tab.page, "Answered from running terminal.", 5_000);
      expect(await ed.eval<string[]>(`[...document.querySelectorAll("#agent-log .msg-user")].map((e) => e.textContent)`)).toEqual([
        "Typed in terminal",
      ]);

      // Pete's (11 December): the attached session's thread is long, read back. Its bridge goes (a restart), the page
      // loads again, the bridge comes back (showing a thread of its own first): the same row at the log's top each time.
      for (let k = 0; k < 50; k++) {
        attached.sendEvent(docId, { t: "user", text: `Turn ${k}` });
        attached.sendEvent(docId, { t: "text", delta: `Answer ${k}.\n\n${"More of it. ".repeat(1 + (k % 6))}` });
        attached.turnDone(docId);
      }
      await until(
        () => ed.eval<boolean>(`document.getElementById("agent-log").textContent.includes("Answer 49.")`),
        5_000,
        "the long thread"
      );
      await settle(page);
      const log = (await page.locator("#agent-log").boundingBox())!;
      await page.mouse.move(log.x + log.width / 2, log.y + log.height / 2);
      for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -400);
      await until(
        async () => (await logPlace(page)).below > 900,
        2_000,
        "the wheel scrolls the log up",
        () => logPlace(page)
      );
      await settle(page);
      // (The bridge's going shows its line under the log first: the log keeps its last line in view: agent-chat.ts.)
      attached.stop();
      await settle(page);
      const back = await logPlace(page);
      await page.reload({ waitUntil: "commit" });
      await ed.loaded();
      await until(() => ed.eval<boolean>(`!!document.querySelector("#agent-log .msg-spacer")`), 5_000, "the thread is loaded");
      await settle(page);
      await atPlace(page, back, "after a reload");
      attached = await attach();
      await settle(page);
      await atPlace(page, back, "after the bridge is back");

      // Detach while busy happens in ONE press (never turns into red "Stop and disconnect").
      attached.sendEvent(docId, { t: "busy", busy: true });
      await expect.poll(async () => (await box()).working).toBe(true);
      await pressOn(page, "#agent-model-btn");
      await pressOn(page, "#agent-menu .dc");
      await until(() => attachedTold.includes("disconnect"), 5_000, "attached bridge told to detach");
      expect(await ed.eval<boolean>(`document.getElementById("agent-menu").hidden`)).toBe(true);
    } finally {
      attached.stop();
    }
    await runConnectedAgentsChecks(tab, off, docId, token);
  } finally {
    bridge.stop();
    await sync.stop();
    rmSync(syncRoot, { recursive: true, force: true });
  }
}

/**
 * Connected agents, from the editor's own avatar menu: a dialog with the person's agents. With none, it says so and how
 * to connect one. With one: its name, its machine (its token's name), when it connected and its document, a link that
 * goes there and closes the dialog. Disconnect asks in its row, then cuts it: the row says so at once, the bridge is told,
 * and when it comes back by itself it is told again and stays off the list.
 */
async function runConnectedAgentsChecks(tab: Tab, off: Server, docId: string, token: string): Promise<void> {
  const page = tab.page;
  const dialog = page.locator("dialog#erga-agents");
  /** From the editor's own avatar menu (#account), or from the corner's of any other page (the viewer's). */
  const open = async (editor: boolean) => {
    await clickOn(page, editor ? "#me .avatar" : ".erga-account-btn");
    await clickOn(page, editor ? "#account-agents" : '.erga-account-menu a[href="#agents"]');
    await expect.poll(() => dialog.evaluate((d: HTMLDialogElement) => d.open)).toBe(true);
    expect(await page.locator(editor ? "#account" : ".erga-account-menu").isHidden(), "the menu closed").toBe(true);
  };
  /** The dialog as it shows: each row's name, its line, its documents and its buttons; or its empty state. */
  const rows = () =>
    dialog.evaluate((d) => {
      const empty = d.querySelector<HTMLElement>(".ca-empty")!;
      if (!empty.hidden) return [empty.innerText.replace(/\s+/g, " ").trim()];
      return [...d.querySelectorAll<HTMLElement>("li.ca-row")].map((li) =>
        [
          li.querySelector(".ca-name")!.textContent,
          li.querySelector(".ca-meta")!.textContent,
          ...[...li.querySelectorAll(".ca-docs > *")].map((x) => x.textContent),
          ...[...li.querySelectorAll(".ca-note")].map((x) => x.textContent),
          ...[...li.querySelectorAll("button")].map((b) => `[${b.textContent}]`),
        ].join(" | ")
      );
    });

  // Every agent of the journey's is gone: the dialog says so, and how to connect one.
  await open(true);
  await expect
    .poll(rows)
    .toEqual(["No agents connected To connect one, open a document, then the agent panel's menu: Connect your agent…"]);
  await page.keyboard.press("Escape");
  await expect.poll(() => dialog.evaluate((d: HTMLDialogElement) => d.open)).toBe(false);

  const told: string[] = [];
  const bridge = new ErgaBridgeClient({
    origin: off.root,
    id: "e2e-connected",
    agent: "claude-code",
    label: 'Claude Code ("site")',
    version: "dev",
    reconnectMs: 30,
    token: async () => token,
    onMessage: (msg) => void told.push(msg.type),
  });
  try {
    await bridge.start();
    bridge.bind(docId, { label: 'Claude Code ("site")', sessionId: "e2e-connected-s1" });
    // (Its title: its first heading, which the agent of the journey changed.)
    const title = "Edited by local bridge";
    const address = await page.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="erga-address"]')!.content);
    await open(true);
    await expect.poll(rows).toEqual([`Claude Code ("site") | Erga Bridge · Connected just now | ${title} | [Disconnect]`]);
    expect(await dialog.locator(".ca-docs a").getAttribute("href")).toBe(address);

    // Its document: the link goes there, and the dialog closes.
    await Promise.all([page.waitForURL((u) => u.pathname == address), pressOn(page, "dialog#erga-agents .ca-docs a")]);
    await page.waitForLoadState("load");
    await expect.poll(() => page.locator("dialog#erga-agents[open]").count()).toBe(0);

    // On the document's page (the viewer, with the corner's menu): Disconnect asks first, in its row; Cancel leaves it.
    await open(false);
    await expect.poll(rows).toEqual([`Claude Code ("site") | Erga Bridge · Connected just now | ${title} | [Disconnect]`]);
    await pressOn(page, "dialog#erga-agents button.dc");
    expect(await rows()).toEqual([
      `Claude Code ("site") | Erga Bridge · Connected just now | ${title} | It stops, and stays off until you connect it again from your terminal. | [Cancel] | [Disconnect]`,
    ]);
    await pressOn(page, "dialog#erga-agents button.cancel");
    expect(await rows()).toEqual([`Claude Code ("site") | Erga Bridge · Connected just now | ${title} | [Disconnect]`]);
    expect(told.filter((t) => t == "disconnect")).toEqual([]);
    await pressOn(page, "dialog#erga-agents button.dc");
    await pressOn(page, "dialog#erga-agents button.sure");
    await expect
      .poll(rows)
      .toEqual([
        `Claude Code ("site") | Erga Bridge · Disconnected | ${title} | It stays off until you connect it again from your terminal.`,
      ]);
    // The bridge is told; it comes back by itself, is told again, and stays off.
    await until(() => told.filter((t) => t == "disconnect").length >= 2, 8_000, "the bridge is told, and again when it comes back");
    await page.keyboard.press("Escape");
    await open(false);
    await expect
      .poll(rows)
      .toEqual(["No agents connected To connect one, open a document, then the agent panel's menu: Connect your agent…"]);
    await page.keyboard.press("Escape");
  } finally {
    bridge.stop();
  }
}
