// The agent service's pane (client/agent/service-panel.ts) inside tests/e2e/agent/turn.e2e.ts: a service that can't
// be reached, and Try again. No service runs: the page's requests to it are answered here.
import { openEditor } from "../helpers/editor";
import { expect, type Server, type Tab } from "../helpers/fixtures";
import { owner, resetSetting } from "../page-model/model";

const SERVICE = "http://127.0.0.1:9";

export async function runServicePaneChecks(tab: Tab, s: Server): Promise<void> {
  let up = false;
  await tab.page.route(`${SERVICE}/**`, (route) => {
    if (!up) return route.abort("connectionrefused");
    const path = new URL(route.request().url()).pathname;
    const body =
      path == "/me" ? { user: "ada" } : path == "/api/sessions" ? { sessions: [] } : path == "/api/runs/active" ? { runId: null } : null;
    return route.fulfill({
      status: body ? 200 : 404,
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
    // (A service that is down, and a thread with no session yet, are the browser's errors: nothing else may be one.)
    tab.strict = false;
    await ed.openAgent();
    const pane = () =>
      ed.eval<{ hint: string; box: string }>(
        `(() => { const h = document.getElementById("agent-hint"); return { hint: h.hidden ? "" : h.innerText, box: document.getElementById("agent-input").placeholder }; })()`
      );
    await expect.poll(pane, { message: "a service that can't be reached: the pane says so, with a way to try again" }).toEqual({
      hint: "Couldn't reach Team Agent. Try again.",
      box: "Team Agent is unavailable",
    });
    // Still down: Try again asks, and the pane says the same.
    await tab.page.click("#agent-hint button");
    await ed.settle();
    expect((await pane()).hint).toBe("Couldn't reach Team Agent. Try again.");
    up = true;
    await tab.page.click("#agent-hint button");
    await expect
      .poll(pane, { message: "the service is back: Try again connects, with no reload" })
      .toEqual({ hint: "", box: "Ask Team Agent…" });
    expect(tab.errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
  } finally {
    for (const key of ["embedded_agent", "agent_service_name", "agent_service_url"]) await resetSetting(s, key);
  }
}
