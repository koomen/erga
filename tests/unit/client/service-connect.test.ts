// The service pane's first Connect and the admin's test of the connection (client/agent/service-connect.ts,
// shared/agent-service.ts): the page that starts the access, the card that says what Connect gives, Connect Erga, and the test's words.
// (The pane's other tests: ./agent-service.test.ts.)

import { afterEach, describe, expect, test } from "bun:test";
import type { LogItem } from "../../../contracts/http/agent-log.ts";
import { quartermasterCallback, quartermasterConnect } from "../../../shared/agent-service.ts";
import type { AgentServiceAdapter } from "../../../client/agent/service-adapter.ts";
import { servicePanel } from "../../../client/agent/service-panel.ts";
import { CONNECT_CARD, connectCard, connectionCard, direct, serviceTestLine, viaConnect } from "../../../client/agent/service-connect.ts";

describe("first Connect gives access", () => {
  const BASE = "https://agents.example.com";
  const CONNECT = quartermasterConnect(BASE, "erga");
  const ROW = { url: `${BASE}/keychain/erga`, what: "Erga" };

  test("the ID gives the page that starts the access and the redirect that it ends at", () => {
    expect(CONNECT).toBe("https://agents.example.com/connect/erga/self-connect");
    expect(quartermasterCallback(BASE, "erga")).toBe("https://agents.example.com/v1/connectors/oauth/erga/callback");
    // Another product's row stays as the service gave it.
    const google = { url: `${BASE}/keychain/google`, what: "Google" };
    expect(direct(google, "erga", CONNECT)).toBe(google);
  });

  test("a person who is not signed in goes to the page that starts the access; every other answer stays", () => {
    const out = { ok: false as const, reason: "Not signed in", signInUrl: `${BASE}/auth/login` };
    expect(viaConnect(out, CONNECT)).toEqual({ ...out, signInUrl: CONNECT });
    const down = { ok: false as const, reason: "Couldn't reach Team Agent", unreachable: true as const };
    expect(viaConnect(down, CONNECT)).toBe(down);
    // Its answer to "who is this?" failed: signing in would not help.
    const failed = { ok: false as const, reason: "Team Agent answered 500" };
    expect(viaConnect(failed, CONNECT)).toBe(failed);
    const me = { ok: true as const, user: "ada@example.com" };
    expect(viaConnect(me, CONNECT)).toBe(me);
  });

  test("each Connect card explains the access it requests", () => {
    expect(connectCard("Team Agent")).toMatchObject({
      id: CONNECT_CARD,
      detail:
        "To use Team Agent here, connect it once.\nA window opens for you to sign in. This also lets Team Agent read and edit your documents as you, until you end it in Settings.",
      choices: [{ label: "Connect Team Agent" }],
    });
    expect(connectionCard("Team Agent", direct(ROW, "erga", CONNECT), CONNECT)).toMatchObject({
      id: `connect:${CONNECT}`,
      detail: "Connect your Erga account so Team Agent can read and edit documents as you.",
    });
    expect(connectionCard("Team Agent", { url: `${BASE}/keychain/google`, what: "Google" }, CONNECT)).toMatchObject({
      detail: "Team Agent asks to connect:\nGoogle",
      choices: [{ label: "Not now" }, { label: "Connect" }],
    });
  });

  afterEach(() => void delete (globalThis as { __ergaTimescale?: number }).__ergaTimescale);

  test("the panel opens the page that starts the access and restores the connection card requested by the last turn", async () => {
    // (The panel asks once a second: 1 ms at this test's timescale.)
    (globalThis as { __ergaTimescale?: number }).__ergaTimescale = 0.001;
    const map = new Map<string, string>();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    };
    let asked = 0;
    let signsInAt = -1;
    const adapter: AgentServiceAdapter = {
      kind: "quartermaster",
      baseUrl: BASE,
      name: "Team Agent",
      identify: async () =>
        ++asked >= signsInAt && signsInAt > 0
          ? { ok: true, user: "ada" }
          : { ok: false, reason: "Not signed in to Team Agent", signInUrl: `${BASE}/auth/login` },
      listRuns: async () => [],
      loadThread: async () => ({
        items: [{ kind: "assistant", text: "I can't open your documents." }],
        activeRunId: null,
        said: [],
        heard: [],
        connections: [ROW],
      }),
      startRun: async () => ({ ok: false, reason: "no" }),
      streamRun: () => ({ close() {} }),
      sendReply: async () => ({ ok: false, reason: "no" }),
      cancelRun: async () => true,
    };
    const opened: string[] = [];
    let items: LogItem[] = [];
    const panel = servicePanel(
      adapter,
      "doc123",
      {
        items: (list) => (items = list),
        apply: () => {},
        off: () => {},
        runs: () => {},
        activeRun: () => {},
        open: (url) => {
          opened.push(url);
          return { closed: false, close() {} };
        },
      },
      { emails: [], connector: "erga" }
    );
    await panel.load();
    expect(items).toEqual([connectCard("Team Agent")]);
    signsInAt = asked + 3;
    expect(await panel.answer(CONNECT_CARD, true)).toBeNull();
    expect(opened).toEqual([CONNECT]);
    expect(items.at(-1)).toMatchObject({ id: `connect:${CONNECT}` });
  });
});

describe("the admin's test of the connection", () => {
  const svc = { name: "Team Agent", url: "https://agents.example.com" };
  const site = "https://erga.example.com";
  const me = { ok: true as const, user: "ada@example.com" };

  test("it says what answered the admin's browser", () => {
    expect(serviceTestLine(svc, me, site)).toBe("Team Agent answers, allows this Erga, and knows you as ada@example.com.");
    expect(serviceTestLine(svc, { ok: false, reason: "You are not signed in", signInUrl: `${svc.url}/auth/login` }, site)).toBe(
      "Team Agent answers, allows this Erga, and signs people in."
    );
    expect(serviceTestLine(svc, { ok: false, reason: "Team Agent failed (500)" }, site)).toBe(
      "Team Agent answers and allows this Erga, but it has a problem: Team Agent failed (500)."
    );
    // No answer: the browser cannot tell a service that is down from one that refuses this site, so it names both.
    expect(serviceTestLine(svc, { ok: false, reason: "Couldn't reach Team Agent", unreachable: true }, site)).toBe(
      "No answer from https://agents.example.com. Either nothing answers there, or it does not allow https://erga.example.com to call it with a person's sign-in."
    );
  });
});
