// The agent service's pane (client/agent/service-panel.ts) inside tests/e2e/agent/turn.e2e.ts: a service that can't
// be reached and Try again, then the Connect card and its sign-in window. No service runs: the browser's requests to
// it are answered here.
import { openEditor } from "../helpers/editor";
import { expect, type Server, type Tab } from "../helpers/fixtures";
import { owner, resetSetting } from "../page-model/model";

const SERVICE = "http://127.0.0.1:9";

export async function runServicePaneChecks(tab: Tab, s: Server): Promise<void> {
  let at: "down" | "signed-out" | "signed-in" = "down";
  await tab.page.context().route(`${SERVICE}/**`, (route) => {
    if (at == "down") return route.abort("connectionrefused");
    const path = new URL(route.request().url()).pathname;
    if (path == "/auth/login") return route.fulfill({ status: 200, contentType: "text/html", body: "<title>Sign in</title>Sign in here" });
    const body =
      path == "/me"
        ? at == "signed-in"
          ? { user: "ada" }
          : { loginUrl: "/auth/login" }
        : path == "/api/sessions"
          ? { sessions: [] }
          : path == "/api/runs/active"
            ? { runId: null }
            : null;
    return route.fulfill({
      status: path == "/me" && at != "signed-in" ? 401 : body ? 200 : 404,
      contentType: "application/json",
      headers: { "access-control-allow-origin": s.root, "access-control-allow-credentials": "true" },
      body: JSON.stringify(body ?? {}),
    });
  });
  await owner(s, "set_setting", { key: "agent_service_url", value: SERVICE });
  await owner(s, "set_setting", { key: "agent_service_name", value: "Team Agent" });
  await owner(s, "set_setting", { key: "embedded_agent", value: "service" });
  try {
    const ed = await openEditor(tab, s, "page");
    // (A service that is down or that knows nobody, and a thread with no session yet, are the browser's errors:
    // nothing else may be one.)
    tab.strict = false;
    await ed.openAgent();
    const pane = () =>
      ed.eval<{ hint: string; box: string; card: string; button: string | null }>(
        `(() => { const h = document.getElementById("agent-hint"), c = document.querySelector("#agent-log .msg-tool.asking"), b = c && c.querySelector("button"); return { hint: h.hidden ? "" : h.innerText, box: document.getElementById("agent-input").placeholder, card: c ? c.firstElementChild.innerText.split("\\n")[0] : "", button: b ? b.innerText + (b.disabled ? " (off)" : "") : null }; })()`
      );
    const DOWN = { hint: "Couldn't reach Team Agent. Try again.", box: "Team Agent is unavailable", card: "", button: null };
    await expect.poll(pane, { message: "a service that can't be reached: the pane says so, with a way to try again" }).toEqual(DOWN);
    // Still down: Try again asks, and the pane says the same.
    await tab.page.click("#agent-hint button");
    await ed.settle();
    expect(await pane()).toEqual(DOWN);

    // The service is back, and does not know this browser: Try again shows the Connect card, with no reload.
    at = "signed-out";
    await tab.page.click("#agent-hint button");
    const CARD = { hint: "", box: "Connect to start", card: "To use Team Agent here, connect it once.", button: "Connect Team Agent" };
    await expect.poll(pane, { message: "not signed in at the service: one card, one button" }).toEqual(CARD);

    // Connect opens the service's sign-in page in a window of its own. Closed without a sign-in: the card's button works again.
    let opened = tab.page.waitForEvent("popup");
    await tab.page.click("#agent-log .msg-tool.asking button");
    let win = await opened;
    expect(win.url()).toBe(`${SERVICE}/auth/login`);
    expect((await pane()).button).toBe("Connect Team Agent (off)");
    await win.close();
    await expect.poll(pane, { message: "the window closed with nobody signed in: the card is as it was" }).toEqual(CARD);

    // Signed in, in the window: the pane closes it and is ready, with nothing for the person to do.
    opened = tab.page.waitForEvent("popup");
    await tab.page.click("#agent-log .msg-tool.asking button");
    win = await opened;
    at = "signed-in";
    await expect.poll(() => win.isClosed(), { message: "the pane closes the window once the service knows the person" }).toBe(true);
    await expect
      .poll(pane, { message: "connected: the message box is ready" })
      .toEqual({ hint: "", box: "Ask Team Agent…", card: "", button: null });
    expect(tab.errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
  } finally {
    for (const key of ["embedded_agent", "agent_service_name", "agent_service_url"]) await resetSetting(s, key);
  }
}
