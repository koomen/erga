// The agent service's pane (client/agent/service-panel.ts) inside tests/e2e/agent/turn.e2e.ts: a service that can't
// be reached and Try again, the Connect card and its window (at the service's page that starts its access, with no opener), a run
// that needs a connection (its card, its window, and the run that goes on), a message in the middle of a run, then the
// admin's test of the connection on /admin/agents. No service runs: the browser's requests to it are answered here.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { boxFocused, noteOf, theBox, threadsOf } from "../comments/comments";
import { openEditor } from "../helpers/editor";
import { expect, type Server, type Tab, until } from "../helpers/fixtures";
import { owner, resetSetting } from "../page-model/model";
import { pressOn } from "../helpers/press";
import type { Request } from "playwright-core";

const SERVICE = "http://127.0.0.1:9";

export async function runServicePaneChecks(tab: Tab, s: Server): Promise<void> {
  let at: "down" | "signed-out" | "signed-in" = "down";
  // The service's thread: empty until the person asks; and its run after they connected their account: none yet.
  let asked = false;
  let doc = "";
  const requests: string[] = [];
  let goesOn = false;
  // The thread as the pane names it, in the service's list once its run is over.
  let ref: string | null = null;
  let listed = false;
  const history = Promise.withResolvers<void>();
  let loading = false;
  const followups: string[] = [];
  const attempts: { threadRef: string; idempotencyKey: string }[] = [];
  // A run's events, as the test sends them. (A page's route can answer only with a whole body.)
  const steers: string[] = [];
  let events: ServerResponse | null = null;
  const stream = createServer((_, res) => {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "access-control-allow-origin": s.root,
      "access-control-allow-credentials": "true",
    });
    res.flushHeaders();
    events = res;
  });
  await new Promise<void>((ready) => stream.listen(0, "127.0.0.1", ready));
  const CONNECT = `${SERVICE}/connect/redeem/4f1c9a7e2b?p=google`;
  // The service's page that signs the person in and starts its access here, at the ID that this Erga has there.
  const FIRST = `${SERVICE}/connect/team-docs/self-connect`;
  let briefing = "";
  const REPLY = `I need your calendar. Open this link, tap Allow, then come back and tell me: ${CONNECT}`;
  // The asks out now: the service's, and Erga's answer to the pane's own look when the tab comes back (focus, online:
  // person-agent.ts, serviceAgain), which asks the service next.
  const out = new Set<Request>();
  tab.page.on("request", (r) => {
    if (r.url().startsWith(SERVICE) || r.url().includes("/api/agent?fresh")) out.add(r);
  });
  tab.page.on("requestfinished", (r) => out.delete(r));
  tab.page.on("requestfailed", (r) => out.delete(r));
  await tab.page.context().route(`${SERVICE}/**`, async (route) => {
    if (at == "down") return route.abort("connectionrefused");
    const path = new URL(route.request().url()).pathname;
    const cors = {
      "access-control-allow-origin": s.root,
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type",
    };
    if (path == "/auth/login" || path.startsWith("/connect/"))
      return route.fulfill({ status: 200, contentType: "text/html", body: "<title>The service</title>The service's own page" });
    if (path == "/api/runs/run-2/events") {
      // The run is over once its events are out: until then the thread has it (the pane asks once more as it goes on).
      goesOn = false;
      listed = true;
      return route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        headers: cors,
        body: `data: ${JSON.stringify({ type: "CUSTOM", name: "run", value: { status: "done", result: { status: "done", reply: "Added three meetings." } } })}\n\n`,
      });
    }
    if (path == "/api/runs/run-3/events") return route.continue({ url: `http://127.0.0.1:${(stream.address() as AddressInfo).port}/` });
    if (path == "/api/sessions/s1" && loading) await history.promise;
    if (path == "/api/turn") {
      if (route.request().method() === "OPTIONS") return route.fulfill({ headers: cors, status: 204 });
      const turn = route.request().postDataJSON();
      if (turn.text.startsWith("In a comment")) {
        requests.push(turn.text);
        return route.fulfill({ headers: cors, json: { status: "done", reply: "Answered." } });
      }
      asked = true;
      if (turn.text == "Refuse this") {
        attempts.push({ threadRef: turn.threadRef, idempotencyKey: turn.idempotencyKey });
        return attempts.length === 1
          ? route.fulfill({ status: 403, headers: cors, json: { reason: "Refused" } })
          : route.fulfill({ headers: cors, json: { status: "done", reply: "Retry received." } });
      }
      if (turn.text == "Tidy the pages") return route.fulfill({ headers: cors, json: { status: "queued", runId: "run-3" } });
      if (turn.text == "No tables") {
        steers.push(turn.midTurn);
        return route.fulfill({ headers: cors, json: { status: "queued", runId: "run-3", steered: true, steerTs: "1.a" } });
      }
      if (turn.text == "No receipt") return route.abort();
      if (turn.text == "Which day?") {
        followups.push(turn.threadRef);
        return route.fulfill({ headers: cors, json: { status: "done", reply: "Friday." } });
      }
      if (turn.text == "draft a poem") {
        briefing = turn.surfaceBriefing.instructions;
        return route.fulfill({
          status: 200,
          headers: cors,
          json: { status: "done", reply: `[Connect Team Docs](${SERVICE}/keychain/team-docs)` },
        });
      }
    }
    if (path == "/api/sessions/row") ref = new URL(route.request().url()).searchParams.get("threadRef");
    const body =
      path == "/me"
        ? at == "signed-in"
          ? { user: "ada" }
          : { loginUrl: "/auth/login" }
        : path == "/api/sessions"
          ? { sessions: listed ? [{ id: "s1", threadRef: ref, title: "Add my meetings" }] : [] }
          : path == "/api/runs/active"
            ? { runId: goesOn ? "run-2" : null }
            : path == "/api/turn"
              ? { status: "done", reply: REPLY }
              : path == "/api/sessions/row" && asked
                ? { session: { id: "s1" } }
                : path == "/api/sessions/s1"
                  ? {
                      items: [
                        { seq: 1, kind: "UserMessage", text: "Add my meetings" },
                        { seq: 2, kind: "AgentMessage", text: REPLY },
                      ],
                    }
                  : path == "/api/sessions/s1/approvals"
                    ? { approvals: [] }
                    : null;
    return route.fulfill({
      status: path == "/me" && at != "signed-in" ? 401 : body ? 200 : 404,
      contentType: "application/json",
      headers: cors,
      body: JSON.stringify(body ?? {}),
    });
  });
  await owner(s, "set_setting", { key: "agent_service_url", value: SERVICE });
  await owner(s, "set_setting", { key: "agent_service_connector", value: "team-docs" });
  await owner(s, "set_setting", { key: "agent_service_name", value: "Team Agent" });
  await owner(s, "set_setting", {
    key: "agent_service_logo",
    value: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"/>',
  });
  await owner(s, "set_setting", { key: "agent_service_handle", value: "@qm" });
  await owner(s, "set_setting", { key: "embedded_agent", value: "quartermaster" });
  try {
    const ed = await openEditor(tab, s, "page");
    // (A service that is down or that knows nobody, and a thread with no session yet, are the browser's errors:
    // nothing else may be one.)
    tab.strict = false;
    // The custom logo fills the round button before the panel opens.
    const logo = await tab.page.locator("#agent-fab img.agent-logo").evaluate((img) => {
      const button = img.parentElement!;
      return {
        image: [img.clientWidth, img.clientHeight],
        button: [button.clientWidth, button.clientHeight],
        radius: getComputedStyle(img).borderRadius,
        shadow: getComputedStyle(img.closest(".agent-glass")!).boxShadow,
      };
    });
    expect(logo.image).toEqual(logo.button);
    expect(logo.radius).toBe("50%");
    expect(logo.shadow).toContain("0px 5px 20px");
    await ed.openAgent();
    const pane = () =>
      ed.eval<{ hint: string; box: string; card: string; button: string | null }>(
        `(() => { const h = document.getElementById("agent-hint"), c = document.querySelector("#agent-log .msg-tool.asking"), b = c && c.querySelector("button"); return { hint: h.hidden ? "" : h.innerText, box: document.getElementById("agent-input").placeholder, card: c ? c.firstElementChild.innerText.split("\\n")[0] : "", button: b ? b.innerText + (b.disabled ? " (off)" : "") : null }; })()`
      );
    const DOWN = { hint: "Couldn't reach Team Agent. Try again.", box: "Team Agent is unavailable", card: "", button: null };
    await expect.poll(pane, { message: "a service that can't be reached: the pane says so, with a way to try again" }).toEqual(DOWN);
    // Still down: Try again asks, and the pane says the same.
    await tab.page.click("#agent-hint button");
    // Until its ask ends, the button is off (and the pane said DOWN all along): an ask still out when the service
    // comes back below gets the Connect card, and the second Try again was gone (gates, 12-13 and 12-14).
    await until(() => ed.eval<boolean>(`document.querySelector("#agent-hint button")?.disabled === false`), 5000, "Try again's ask ends");
    expect(await pane()).toEqual(DOWN);

    // The service is back, and does not know this browser: Try again shows the Connect card, with no reload.
    // Only once no ask is out: on a busy machine Erga answered the pane's own look seconds late, its ask to the service
    // came after the service was back, the card showed, and Try again was gone (gates of 12-13, 12-14 and 12-15).
    // (Twice, a frame apart: Erga's answer has ended before the pane asks the service.)
    const asked = () => [...out].map((r) => r.url());
    await until(() => !out.size, 10_000, "the pane's asks end", asked);
    await ed.settle();
    await until(() => !out.size, 10_000, "the pane's asks end", asked);
    at = "signed-out";
    await pressOn(tab.page, "#agent-hint button");
    const CARD = { hint: "", box: "Connect to start", card: "To use Team Agent here, connect it once.", button: "Connect Team Agent" };
    await expect.poll(pane, { message: "not signed in at the service: one card, one button" }).toEqual(CARD);

    // The card says what the press gives. Connect opens the page that starts the access (not the service's plain sign-in page)
    // in a window of its own. Closed without a sign-in: the card's button works again.
    expect(
      await ed.eval<string>(`document.querySelector("#agent-log .msg-tool.asking").innerText`),
      "the card names the access that Connect gives"
    ).toContain("This also lets Team Agent read and edit your documents as you, until you end it in Settings.");
    let opened = tab.page.waitForEvent("popup");
    await tab.page.click("#agent-log .msg-tool.asking button");
    let win = await opened;
    await win.waitForURL(FIRST);
    // The service's page (and any page it goes on to) has no hold on the Erga tab that opened it: no opener, so no
    // way to send the tab, or a frame of it, to an address of its choice.
    expect(await win.evaluate(() => window.opener === null), "the window has no opener").toBe(true);
    const here = tab.page.url();
    const sent = await win.evaluate(() =>
      [
        (o: Window) => (o.location.href = "/taken"),
        (o: Window) => o.location.replace("/taken"),
        (o: Window) => (o.top!.location.href = "/taken"),
        (o: Window) => (o.parent.location.href = "/taken"),
        (o: Window) => (o.top!.frames[0].location.href = "/taken"),
      ].map((go) => {
        try {
          go(window.opener as Window);
          return "went";
        } catch (e) {
          return (e as Error).name;
        }
      })
    );
    expect(sent, "the opened page tries to send the Erga tab away").toEqual(Array(5).fill("TypeError"));
    await ed.settle();
    expect(tab.page.url(), "the Erga tab is where it was").toBe(here);
    expect(
      tab.page.frames().filter((f) => f.url().startsWith(SERVICE)),
      "and so is each frame of it"
    ).toEqual([]);
    expect((await pane()).button).toBe("Connect Team Agent (off)");
    await win.close();
    await expect.poll(pane, { message: "the window closed with nobody signed in: the card is as it was" }).toEqual(CARD);

    // Signed in, in the window: the pane is ready, with nothing for the person to do in Erga. (The window has no
    // opener, so this browser lets only the person or the service's own page close it.)
    opened = tab.page.waitForEvent("popup");
    await tab.page.click("#agent-log .msg-tool.asking button");
    win = await opened;
    at = "signed-in";
    await expect
      .poll(pane, { message: "connected: the message box is ready" })
      .toEqual({ hint: "", box: "Ask Team Agent…", card: "", button: null });
    if (!win.isClosed()) await win.close();

    // A run that needs the person's account at another product: its answer names the service's connect address, and
    // the pane shows a card for it.
    await tab.page.fill("#agent-input", "Add my meetings");
    await tab.page.press("#agent-input", "Enter");
    const ASKS = { hint: "", box: "Ask Team Agent…", card: "Team Agent asks to connect:", button: "Not now" };
    await expect.poll(pane, { message: "the run needs a connection: a card with what, Not now and Connect" }).toEqual(ASKS);
    const card = () =>
      ed.eval<string[]>(
        `[...document.querySelectorAll("#agent-log .msg-tool")].map((el) => el.innerText.replace(/\\s+/g, " ").trim()).filter((t) => /onnect/.test(t))`
      );
    expect(await card()).toEqual(["Team Agent asks to connect: Google Not now Connect"]);

    // Connect opens the address in the window. Closed with nothing done: the card is as it was.
    opened = tab.page.waitForEvent("popup");
    await tab.page.click("#agent-log .msg-tool.asking button.run");
    win = await opened;
    await win.waitForURL(CONNECT);
    expect(await win.evaluate(() => window.opener === null), "a connection's window has no opener").toBe(true);
    await win.close();
    await expect
      .poll(() => ed.eval<boolean>(`!document.querySelector("#agent-log .msg-tool.asking button.run")?.disabled`), {
        message: "the window closed with nothing connected: Connect works again",
      })
      .toBe(true);
    expect(await pane()).toEqual(ASKS);

    // Connected, in the window: the service runs on by itself, and the pane shows the run.
    opened = tab.page.waitForEvent("popup");
    await tab.page.click("#agent-log .msg-tool.asking button.run");
    win = await opened;
    goesOn = true;
    await expect
      .poll(
        () =>
          ed.eval<string>(
            `document.querySelector("#agent-log .msg-assistant:last-of-type, #agent-log .msg-assistant:last-child")?.innerText ?? ""`
          ),
        {
          message: "the run that went on shows its answer",
        }
      )
      .toContain("Added three meetings.");
    if (!win.isClosed()) await win.close();
    // (The line is folded behind its turn's "worked" line: its words, as the page holds them.)
    expect(await card(), "the card is a line now").toEqual(["ConnectedGoogle"]);
    expect(tab.errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);

    // A message in the middle of a run: the agent reads it when its step ends, and the pane says so until then.
    const send = (ev: object) => events!.write(`data: ${JSON.stringify(ev)}\n\n`);
    const run = (value: object) => send({ type: "CUSTOM", name: "run", value });
    const last = (n: number) => ed.eval<string[]>(`[...document.querySelectorAll("#agent-log > *")].slice(${-n}).map((e) => e.innerText)`);
    await tab.page.fill("#agent-input", "Tidy the pages");
    await tab.page.press("#agent-input", "Enter");
    await until(() => !!events, 5000, "the pane follows the run");
    send({ type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "shell" });
    await expect.poll(async () => (await pane()).box).toBe("Steer Team Agent…");
    await tab.page.fill("#agent-input", "No tables");
    await tab.page.press("#agent-input", "Enter");
    const WAITS = "No tables\nWaiting. The agent reads it when this step ends.";
    await expect.poll(() => last(1)).toEqual([WAITS]);
    expect(steers).toEqual(["steer"]);
    send({ type: "TOOL_CALL_RESULT", toolCallId: "c1", content: "ok" });
    run({ status: "running", activity: [{ item: { seq: 9, kind: "SteeringMessage", text: "No tables", body: { ts: "1.a" } } }] });
    run({ status: "done", result: { status: "done", reply: "Tidy, with no tables." } });
    events!.end();
    await expect.poll(() => last(2)).toEqual(["No tables", "Tidy, with no tables."]);

    // The menu's New conversation asks first too. The service lists this conversation: the question says that it stays.
    await pressOn(tab.page, "#agent-model button");
    await pressOn(tab.page, "#agent-menu .more .pick");
    await expect.poll(() => tab.page.locator("#agent-menu .row[data-run]").allInnerTexts()).toEqual(["Add my meetings"]);
    await pressOn(tab.page, "#agent-menu .row.add .pick");
    expect(await tab.page.locator("#agent-ask-q").innerText()).toBe(
      "Start a new conversation? You can reopen this one in Recent conversations."
    );
    await pressOn(tab.page, "#agent-ask .cancel");
    expect([await tab.page.locator("#agent-ask").isVisible(), await tab.page.locator("#agent-log .msg-assistant").count()]).toEqual([
      false,
      3,
    ]);

    // Already signed in to the service, with a separate connection for documents.
    await tab.page.fill("#agent-input", "draft a poem");
    await tab.page.press("#agent-input", "Enter");
    const link = tab.page.locator("#agent-log .msg-tool.asking button.run");
    await expect.poll(() => link.innerText()).toBe("Connect Erga");
    expect(briefing).toContain('server "team-docs"');
    expect(briefing).toContain("sign_in");
    expect(briefing).not.toContain("/mcp");

    // The same document in a second tab. A slow history read finishes after the new answer.
    const original = ref!;
    loading = true;
    const other = await tab.page.context().newPage();
    try {
      const read = other.waitForRequest(`${SERVICE}/api/sessions/s1?tailTurns=30`);
      await other.goto(tab.page.url().split("?")[0]);
      await read;
      await other.fill("#agent-input", "Which day?");
      await other.click("#agent-send");
      const log = other.locator("#agent-log");
      await log.getByText("Friday.", { exact: true }).waitFor();
      await other.fill("#agent-input", "Next question");
      history.resolve();
      await log.getByText("Add my meetings", { exact: true }).waitFor();
      expect(await log.locator(".msg-user").allInnerTexts()).toEqual(["Add my meetings", "Which day?"]);
      expect(await log.getByText("Friday.", { exact: true }).isVisible()).toBe(true);
      expect(await other.inputValue("#agent-input")).toBe("Next question");
      expect(followups).toEqual([original]);

      // Refusal and missing confirmation have different actions. Neither follows a switch.
      await other.fill("#agent-input", "Refuse this");
      await other.press("#agent-input", "Enter");
      await log.locator(".send-failed button").waitFor();
      await other.fill("#agent-input", "No receipt");
      await other.press("#agent-input", "Enter");
      await log.locator(".send-unconfirmed").waitFor();
      expect(await log.locator(".send-unconfirmed button").innerText()).toBe("Check status");
      await other.fill("#agent-input", "Still drafting");
      await pressOn(other, "#agent-reset");
      await pressOn(other, "#agent-ask .go");
      expect(await log.locator(".msg-user").count()).toBe(0);
      expect(await other.inputValue("#agent-input")).toBe("");
      await pressOn(other, "#agent-model button");
      await pressOn(other, "#agent-menu .more .pick");
      await pressOn(other, "#agent-menu .row[data-run] .pick");
      await log.locator(".send-failed button").waitFor();
      expect(await log.locator(".send-unconfirmed").count()).toBe(1);
      expect(await other.inputValue("#agent-input")).toBe("");
      expect(attempts.length).toBe(1);
      await pressOn(other, "#agent-log .send-failed button");
      await log.getByText("Retry received.", { exact: true }).waitFor();
      expect(attempts[0].threadRef).toBe(original);
      expect(attempts[0].idempotencyKey).toBeTruthy();
      expect(attempts).toEqual([attempts[0], attempts[0]]);
    } finally {
      history.resolve();
      await other.close();
    }

    // Connect while already using the service. Each choice keeps its own transcript and draft.
    const page = tab.page;
    doc = await ed.eval<string>(`document.querySelector('meta[name="erga-doc"]').content`);
    await page.fill("#agent-input", "Service draft");
    const title = () => page.locator("#agent-model-btn").innerText();
    const state = /\/api\/agent(?:\?|$)/,
      model = /\/api\/agent\/model/;
    let local = true;
    const option = { id: "local:test", group: "local", label: "Agent pane", agent: "codex", attached: true };
    await page.route(state, async (route) => {
      if (route.request().headers()["x-erga-check"]) return route.continue();
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          models: [option],
          ...(local
            ? { choice: option.id, model: option.label, thread: "local:test:t", log: { items: [], busy: false, undoable: 0 } }
            : {}),
        },
      });
    });
    await page.route(model, (route) => {
      local = route.request().postDataJSON().model === option.id;
      return route.fulfill({ json: { ok: true } });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(title).toBe("Agent pane (Codex)");
    expect(await page.inputValue("#agent-input")).toBe("");
    await page.fill("#agent-input", "Terminal draft");
    for (let n = 0; n < 2; n++) {
      await pressOn(page, "#agent-model-btn");
      await pressOn(page, "#agent-menu .embedded .pick");
      await expect.poll(title).toBe("Team Agent");
      await expect.poll(() => page.inputValue("#agent-input")).toBe("Service draft");
      await page.locator("#agent-log").getByText("Add my meetings", { exact: true }).waitFor();
      if (n === 0) {
        await pressOn(page, "#agent-model-btn");
        await pressOn(page, "#agent-menu .row[data-id] .pick");
        await expect.poll(title).toBe("Agent pane (Codex)");
        expect(await page.inputValue("#agent-input")).toBe("Terminal draft");
        await ed.clickEnd("p.lede");
        await ed.idle();
        await ed.type(" @qm");
        await boxFocused(ed, "Comment");
        expect((await theBox(ed))!.value).toBe("@qm ");
        expect((await noteOf(ed))?.says).toContain("Tag @qm ");
        await ed.type("check the budget");
        await ed.press("Enter");
        await expect.poll(() => requests.length).toBe(1);
        const [saved] = await threadsOf(s.root, doc);
        expect(requests[0]).toContain(`thread ${saved.id}, comment ${saved.comments[0].id}`);
        expect(requests[0]).toContain("@qm check the budget");
      }
    }
    // Page context is gathered only in the editor. A failure here must leave the box intact.
    await tab.page.evaluate(() => {
      Object.assign(window.ergaPage!, {
        agentContext() {
          throw Error("Page unavailable");
        },
      });
    });
    await tab.page.fill("#agent-input", "Keep my draft");
    await tab.page.click("#agent-send");
    expect(await tab.page.inputValue("#agent-input")).toBe("Keep my draft");
    expect(await tab.page.locator("#agent-hint").innerText()).toContain("Couldn’t prepare");
    // An admin's change to the service's settings shows on this open page when the person comes back to it.
    await owner(s, "set_setting", { key: "agent_service_name", value: "Helper" });
    await tab.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect
      .poll(async () => (await pane()).box, { message: "the open pane takes the service's new name, with no reload" })
      .toBe("Ask Helper…");

    // The service's Connect asks Erga for access: no page asks again, and Settings lists it with no end and no admin.
    // (A fetch: the answer goes to the service, where nothing listens.)
    await tab.page.evaluate(async (redirect_uri) => {
      const ask = { response_type: "code", client_id: "Helper.abc123", redirect_uri, code_challenge: "c".repeat(43) };
      await fetch(`/oauth/authorize?${new URLSearchParams({ ...ask, code_challenge_method: "S256" })}`, { redirect: "manual" });
    }, `${SERVICE}/v1/connectors/oauth/team-docs/callback`);
    await tab.page.goto(`${s.root}/documents`);
    await tab.page.click(".erga-account-btn");
    await tab.page.click("#erga-account-menu >> text=Settings");
    const access = tab.page.locator('#erga-settings .tokens li[data-id]:has-text("Helper")');
    await expect
      .poll(() => access.innerText().catch(() => ""), { message: "Settings: the service's access lasts until it is revoked" })
      .toMatch(/documents · connected until you revoke it · last used never\s+Revoke$/i);

    // The admin's page tests the connection from this browser, in plain words.
    await tab.page.goto(`${s.root}/admin/agents`);
    const tested = () => tab.page.locator(".service-test .hint").innerText();
    await tab.page.click("#service-test");
    await expect
      .poll(tested, { message: "the service answers: the test says so" })
      .toBe("Helper answers, allows this Erga, and knows you as ada.");
  } finally {
    stream.close();
    for (const key of [
      "embedded_agent",
      "agent_service_handle",
      "agent_service_logo",
      "agent_service_name",
      "agent_service_connector",
      "agent_service_url",
    ])
      await resetSetting(s, key);
  }
}
