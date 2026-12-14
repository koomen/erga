// The agent on the documents' list and from one document to the next: its question before a delete, the day's limit,
// a thread for each document and one for the list, and the pane as the person left it, from the first frame. (In the
// editor: turn.e2e.ts.)
//
// G3, budget 8 s (tests/e2e/budget.ts). The risks it covers are listed in tests/e2e/agent/panel.ts, its helpers' file.
import type { Request } from "playwright-core";
import { agentClosed, expect, goto, journey, servers, settle, test, until, type Page } from "../helpers/fixtures";
import { hold } from "../helpers/hold";
import { runTool } from "../helpers/tools";
import { agentOn, answered, answers, halfInSecondTab, PANEL_STATES, say, script, turnEnded, typed, FIRST_PAINT } from "./panel";

const s = await servers.main();

/** Logins of this file's own: each has their own agent and conversation. */
const LISA = "TurnLisa",
  OTHER = "TurnOther";

journey("the agent on the documents' list", () => {
  let page: Page;
  /** (Not read where the runner only lists the steps: there is no server there.) */
  const docs = () => `${s.root}/documents?user=${LISA}`;
  let address = "";
  /** Whether Lisa still has the document. */
  const has = async () => (await runTool(s.root, "ls", { document: address }, { user: LISA })).ok;
  const question = () => page.locator("#agent-log .msg-tool.asking");
  const erase = (after: string, more: object = {}) =>
    script("Delete it", [{ tool: "documents", args: { op: "delete_document", document: address, ...more } }, { text: after }]);
  /** The call on the card: its lines, as the person reads them. */
  const call = () => question().locator(".call").innerText();
  const reads: Request[] = [];
  const finished = new WeakSet<Request>();

  test("with the panel closed, the page reads the conversation one time", async ({ tab }) => {
    page = tab.page;
    tab.strict = true;
    let socket = false;
    page.on("websocket", (ws) => {
      if (/\/api\/agent\/events/.test(ws.url())) socket = true;
    });
    page.on("request", (r) => {
      if (r.url().includes("/api/agent/conversation")) reads.push(r);
    });
    page.on("requestfinished", (r) => {
      finished.add(r);
    });
    await agentClosed(page);
    await page.addInitScript(FIRST_PAINT);
    // The window's error events of this kind (Chromium keeps them from the page's errors; WebKit reports them).
    await page.addInitScript(() =>
      addEventListener("error", (e) => {
        const w = window as unknown as { loops?: number };
        if (String((e as ErrorEvent).message).startsWith("ResizeObserver loop")) w.loops = (w.loops ?? 0) + 1;
      })
    );
    await page.goto(docs());
    await until(
      () => page.evaluate(() => document.getElementById("agent-model")!.textContent == "Erga Agent (script (test model))"),
      10_000,
      "the agent is on"
    );
    // Its socket is open, and nothing more is on its way.
    await until(() => socket, 10_000, "the agent's socket");
    await page.waitForLoadState("networkidle");
    expect(reads).toHaveLength(1);
  });

  test("the agent's delete waits for Approve: Deny leaves the document, Approve deletes it, after a reload too", async ({ tab }) => {
    address = (await runTool<{ address: string }>(s.root, "create_document", { title: "Keep me" }, { user: LISA })).result!.address;
    await page.click("#agent-fab");
    await agentOn(page);
    await settle(page);
    expect(await page.evaluate(() => (window as unknown as { loops?: number }).loops ?? 0)).toBe(0);

    // Long arguments expand as text, never markup.
    const why = `${address}?<b>${"x".repeat(200)}</b> end`;
    await say(page, erase("Left alone.", { document: why }));
    await expect.poll(() => question().count(), { timeout: 10_000 }).toBe(1);
    expect(await question().locator(".detail").textContent()).toBe(`Delete Keep me (${address}) for good`);
    expect(await call()).toBe(`documents delete_document\ndocument: ${why.slice(0, 160)}… Show all ${why.length} characters`);
    await question().getByText(`Show all ${why.length} characters`).click();
    expect(await call()).toBe(`documents delete_document\ndocument: Show less\n${why}`);
    await expect.poll(() => page.locator("#agent-fab.busy").count()).toBe(0);
    expect(await has()).toBe(true);
    await page.route(
      "**/api/agent/deny**",
      (route) => route.fulfill({ status: 409, json: { ok: false, reason: "Approval unavailable" } }),
      { times: 1 }
    );
    await question().getByRole("button", { name: "Deny" }).click();
    await expect.poll(() => question().innerText()).toContain("Approval unavailable");
    // Chromium reports the intercepted refusal in its console.
    const conflict = tab.errors.findIndex((e) => e.includes("status of 409 (Conflict)"));
    if (conflict >= 0) tab.errors.splice(conflict, 1);
    await question().getByRole("button", { name: "Deny" }).click();
    await answered(page, "Left alone.");
    expect(await page.locator("#agent-log .msg-tool.error .detail").textContent()).toBe("Not approved.");
    expect(await has()).toBe(true);

    await say(page, erase("Deleted."));
    await expect.poll(() => question().count(), { timeout: 10_000 }).toBe(1);
    // The question is there after a reload too, and its button still works.
    await page.goto(`${docs()}&again`);
    await expect.poll(() => question().count(), { timeout: 10_000 }).toBe(1);
    await question().getByRole("button", { name: "Approve" }).click();
    await answered(page, "Deleted.");
    expect(await question().count()).toBe(0);
    expect(await has()).toBe(false);
  });

  test("a message longer than the server keeps shows one time, not dimmed, when the agent has it", async () => {
    const [sent, got] = [await page.locator("#agent-log .msg-user").count(), (await answers(page)).length];
    await say(page, "x".repeat(20_001));
    await turnEnded(page, got);
    await expect.poll(() => page.locator("#agent-log .msg-user").count()).toBe(sent + 1);
    expect(await page.locator("#agent-log .msg-user.pending").count()).toBe(0);
  });

  test("at the day's token limit the agent stops and says why; under it, it answers", async () => {
    expect((await runTool(s.root, "set_setting", { key: "agent_daily_tokens", value: 4000 })).ok).toBe(true);
    try {
      await say(page, script("One", [{ text: "First.", tokens: 5000 }]));
      await answered(page, "First.");
      const got = (await answers(page)).length;
      await say(page, script("Two", [{ text: "Second." }]));
      await expect
        .poll(
          () =>
            page
              .locator("#agent-log .msg-error")
              .last()
              .textContent()
              .catch(() => ""),
          { timeout: 10_000 }
        )
        .toBe(
          "Your agent used 5,000 tokens on the server's keys today, and the limit for one day is 4,000. It works again after midnight UTC, or now with your own API key (Settings, Agent)."
        );
      expect((await answers(page)).length).toBe(got);
      await expect.poll(() => page.locator("#agent-fab.busy").count()).toBe(0);
    } finally {
      await runTool(s.root, "set_setting", { key: "agent_daily_tokens", reset: true });
    }
  });

  // Was: one conversation on every page ("when i'm in one document and talking to the assistant, and then I open
  // another document, ... I get a new agent thread, not a continuation of the previous one").
  test("each document has a thread of its own, and the list has one: a turn that runs as the person leaves answers in its own thread", async () => {
    const [a, b] = await Promise.all([s.fixture("empty"), s.fixture("empty")]);
    const listed = await page.locator("#agent-log > *").count();
    const shown = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("#agent-log .msg-user, #agent-log .msg-assistant")].map((e) => e.textContent ?? "")
      );
    /** The page is open, and its panel has read its thread (opened with ⌘J, where the last document's was closed). */
    const open = async (address: string) => {
      await page.goto(address);
      if (!(await page.evaluate(() => document.body.classList.contains("agent-open")))) await page.keyboard.press("ControlOrMeta+j");
      await agentOn(page);
    };
    const [inA, slow] = [script("In A", [{ text: "Answer in A." }]), script("Slow, in A", [{ text: "Late answer in A.", delay: 700 }])];

    // Document A: nothing of the list's conversation.
    await open(`${a.address}?user=${LISA}`);
    expect(await shown()).toEqual([]);
    await say(page, inA);
    await answered(page, "Answer in A.");
    // A turn that is slow; the server has its message, and the person opens document B.
    await say(page, slow);
    await until(
      () => page.evaluate(() => document.querySelectorAll("#agent-log .msg-user:not(.pending)").length == 2),
      5000,
      "the server has the message"
    );
    const kept = `${s.root}/api/agent/conversation?doc=${await page.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="erga-doc"]')!.content)}&user=${LISA}`;
    // A message half typed in A is A's: B's box is empty, and has its own (panel.ts).
    await page.keyboard.type("half for A");
    await open(`${b.address}?user=${LISA}`);
    expect(await shown()).toEqual([]);
    await halfInSecondTab(page);
    // The turn ends in A's thread. B's panel shows nothing of it, and does not say that the agent works.
    await until(
      async () => ((await (await fetch(kept)).json()) as { log: { busy: boolean } }).log.busy == false,
      10_000,
      "the turn in A's thread ends"
    );
    await settle(page);
    expect(await shown()).toEqual([]);
    expect(await page.locator("#agent-fab.busy").count()).toBe(0);

    // Back in A: its thread, with the answer that came while the person was away. The list: its own.
    await open(`${a.address}?user=${LISA}`);
    expect(await shown()).toEqual([inA, "Answer in A.", slow, "Late answer in A."]);
    // A's half message waited; the list's box has nothing of it.
    expect(await typed(page)).toBe("half for A");
    await open(docs());
    expect(await page.locator("#agent-log > *").count()).toBe(listed);
    expect(await typed(page)).toBe("");
  });

  // Was: one value for every page ("whether the agent is expanded or collapsed should be remembered on a document by
  // document basis and also for the whole of the UI that is not a document e.g. the admin pages").
  // Then, of a document with no value: "use the value of the last document you were on; if there is none, open".
  // Then the panel came back closed after a reload, on a document whose value was only the last one's: it keeps it.
  test("the panel is open or closed as the person left it on each document, and as one on the pages outside a document, from the first frame; a new document takes the last document's, and keeps it", async () => {
    const [a, b, c, d, e] = await Promise.all(Array.from({ length: 5 }, () => s.fixture("empty")));
    /** The page is open: the panel as it showed since it first did (one value: it never changed in view). */
    const at = async (address: string) => {
      await goto(page, address);
      await until(
        () => page.evaluate(() => (window as any).__panelStates.length > 0),
        5000,
        "the page shows the panel",
        // What the page is, when it has no panel to show.
        () =>
          page.evaluate(() => ({
            url: location.href,
            title: document.title,
            state: document.readyState,
            agent: document.getElementById("agent")?.hidden ?? "none",
            states: (window as any).__panelStates ?? "no probe",
            text: document.body?.innerText.slice(0, 300),
          }))
      );
      await settle(page);
      return page.evaluate(() => (window as any).__panelStates as boolean[]);
    };
    const toggle = async (key: string, to: boolean) => {
      await page.keyboard.press(key);
      await until(
        () => page.evaluate((to) => document.body.classList.contains("agent-open") == to, to),
        5000,
        `${key} ${to ? "opens" : "closes"} the panel`
      );
    };
    await page.addInitScript(PANEL_STATES);

    // Closed on the list: no document takes that. Document A, new, is as the last document (the step before: open).
    await toggle("ControlOrMeta+j", false);
    expect(await at(`${a.address}?user=${LISA}`), "a new document, as the last one: open").toEqual([true]);
    // Closed on document B.
    expect(await at(`${b.address}?user=${LISA}`)).toEqual([true]);
    await toggle("ControlOrMeta+j", false);
    // Opened on an admin page (the admin's: this browser keeps it, not the person).
    expect(await at(`${s.root}/admin/changes`), "an admin page, as the list").toEqual([false]);
    await toggle("ControlOrMeta+j", true);
    // Document C, new: as B, the last document, not as the admin page. Opened there.
    expect(await at(`${c.address}?user=${LISA}`), "a new document, as the last one: closed").toEqual([false]);
    await toggle("ControlOrMeta+j", true);

    // Each as it was left: B closed, and a new document after it; C open; another admin page and the list open.
    expect(await at(`${b.address}?user=${LISA}`), "document B").toEqual([false]);
    expect(await at(`${d.address}?user=${LISA}`), "a new document after B").toEqual([false]);
    expect(await at(`${c.address}?user=${LISA}`), "document C").toEqual([true]);
    expect(await at(`${s.root}/admin/deploy`), "another admin page").toEqual([true]);
    expect(await at(docs()), "the list").toEqual([true]);
    // A document keeps what it showed, after the first time too: E, new, opens as C did, and B (closed) leaves it so.
    expect(await at(`${e.address}?user=${LISA}`), "document E, new after C").toEqual([true]);
    expect(await at(`${b.address}?user=${LISA}`), "document B, again").toEqual([false]);
    expect(await at(`${e.address}?user=${LISA}`), "document E, after B").toEqual([true]);
    await page.goto(docs());
    await agentOn(page);
  });

  // The bug: the panel loaded its conversation again, in view, at each page ("the agent shouldn't refresh its contents
  // visible every time i navigate from one page to the next").
  test("the panel shows the same conversation and scroll place from the next page of its thread's first paint; another person's panel starts empty", async () => {
    const log = () =>
      page.evaluate(() => {
        const l = document.getElementById("agent-log")!;
        return {
          n: l.children.length,
          top: l.scrollTop,
          max: l.scrollHeight - l.clientHeight,
          same: l.firstElementChild == (window as any).__firstItem,
        };
      });
    await settle(page);
    const box = (await page.locator("#agent-log").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -300);
    await until(
      async () => {
        const l = await log();
        return l.max - l.top > 200;
      },
      2000,
      "the wheel scrolls the log up",
      log
    );
    await settle(page);
    const before = await log();
    expect(before.n).toBeGreaterThan(6);

    for (const to of [`${s.root}/documents/archived?user=${LISA}`, docs()]) {
      const asks = await hold(page, { url: /\/api\/agent\/conversation\?/ }, { loads: true });
      reads.length = 0;
      // The copy names another model: only the agent's state from the server, as its conversation lands, puts it right.
      const copy = await page.addInitScript(() => {
        const v = sessionStorage.getItem("erga:agent-panel");
        if (v) sessionStorage.setItem("erga:agent-panel", v.replace("(test model)", "(copy model)"));
      });
      await page.goto(to);
      await copy.dispose();
      await until(() => page.evaluate(() => !!(window as any).__firstPaint), 5000, "the next page paints");
      const first = await page.evaluate(() => (window as any).__firstPaint);
      expect(
        first,
        `${to}: the panel at the first paint ${JSON.stringify(await page.evaluate(() => (window as any).__firstPaintFacts))}`
      ).toEqual({
        n: before.n,
        top: before.top,
        model: "Erga Agent (script (copy model))",
      });
      await until(async () => (await asks.seen()) >= 2, 5000, "the page and its socket ask");
      await asks.end();
      // A read that a newer one superseded may abort (agent-sync.ts).
      await until(
        () => reads.every((r) => finished.has(r) || r.failure()?.errorText == "net::ERR_ABORTED"),
        5000,
        "the reads end",
        () => reads.map((r) => [finished.has(r), r.failure()?.errorText])
      );
      await settle(page);
      // (The panel's height may differ by a few pixels from page to page: only its place counts.)
      const { max: _, ...now } = await log();
      expect(now, `${to}: the panel once loaded`).toEqual({ n: before.n, top: before.top, same: true });
      expect(await page.innerText("#agent-model"), `${to}: the server's`).toBe("Erga Agent (script (test model))");
    }

    // Another person in this tab (local development's ?user=) never sees the copy: their panel starts empty.
    expect(await page.evaluate(() => sessionStorage.getItem("erga:agent-panel")), "Lisa's copy").toContain("Left alone.");
    await page.goto(`${s.root}/documents?user=${OTHER}`);
    await until(() => page.evaluate(() => !!(window as any).__firstPaint), 5000, "the other person's page paints");
    expect(await page.evaluate(() => (window as any).__firstPaint.n), "the other person's panel at the first paint").toBe(0);

    // Sign-out deletes the tab's copy (the other person's now, kept as that page went).
    // (The mark goes with the page that the tab leaves: until then, that page is the one that answers.)
    await page.evaluate(() => {
      (window as any).__signedIn = true;
      location.assign("/auth/logout");
    });
    await until(
      () =>
        page
          .evaluate(() => !(window as any).__signedIn && !document.title.startsWith("Signing out") && document.readyState == "complete")
          .catch(() => false),
      10_000,
      "signed out"
    );
    expect(await page.evaluate(() => sessionStorage.getItem("erga:agent-panel")), "the panel's copy after sign-out").toBeNull();
  });
});
