// The service pane's first Connect and the admin's test of the connection (client/agent/service-connect.ts,
// shared/agent-service.ts): the connect address, the card that says what Connect gives, Reconnect, and the test's words.
// (The pane's other tests: ./agent-service.test.ts.)

import { afterEach, describe, expect, test } from "bun:test";
import type { LogItem } from "../../../contracts/http/agent-log.ts";
import { agentServiceConnect, validAgentServiceConnect } from "../../../shared/agent-service.ts";
import type { AgentServiceAdapter } from "../../../client/agent/service-adapter.ts";
import { servicePanel } from "../../../client/agent/service-panel.ts";
import { CONNECT_CARD, connectCard, connectionCard, serviceTestLine, viaConnect } from "../../../client/agent/service-connect.ts";

describe("first Connect gives access", () => {
  const BASE = "https://agents.example.com";
  const CONNECT = `${BASE}/keychain/erga`;

  test("the connect address is a page of the service, or none", () => {
    expect(validAgentServiceConnect(` ${CONNECT} `)).toEqual({ value: CONNECT });
    expect(validAgentServiceConnect("")).toEqual({ value: "" });
    expect(validAgentServiceConnect("http://localhost:4792/connect/erga?x=1")).toEqual({ value: "http://localhost:4792/connect/erga?x=1" });
    for (const bad of [
      "javascript:alert(1)",
      "http://agents.example.com/c",
      "/keychain/erga",
      "https://u:p@agents.example.com/c",
      `https://a.example/${"x".repeat(300)}`,
    ])
      expect(validAgentServiceConnect(bad)).toHaveProperty("problem");
    // The pane gets it only when it is on the service's own site.
    expect(agentServiceConnect(BASE, CONNECT)).toBe(CONNECT);
    expect(agentServiceConnect(BASE, "https://elsewhere.example.com/keychain/erga")).toBe("");
    expect(agentServiceConnect(BASE, "")).toBe("");
  });

  test("a person who is not signed in goes to the connect address; every other answer stays", () => {
    const out = { ok: false as const, reason: "Not signed in", signInUrl: `${BASE}/auth/login` };
    expect(viaConnect(out, CONNECT)).toEqual({ ...out, signInUrl: CONNECT });
    expect(viaConnect(out, "")).toBe(out);
    const down = { ok: false as const, reason: "Couldn't reach Team Agent", unreachable: true as const };
    expect(viaConnect(down, CONNECT)).toBe(down);
    const me = { ok: true as const, user: "ada@example.com" };
    expect(viaConnect(me, CONNECT)).toBe(me);
  });

  test("the Connect card says what the press gives; the card for the same address in a run is Reconnect", () => {
    expect(connectCard("Team Agent", false)).toMatchObject({
      detail:
        "To use Team Agent here, connect it once.\nA window opens for you to sign in. Then Team Agent works in your documents as you.",
    });
    expect(connectCard("Team Agent", true)).toMatchObject({
      id: CONNECT_CARD,
      detail:
        "To use Team Agent here, connect it once.\nA window opens for you to sign in. This also lets Team Agent read and edit your documents as you, until you end it in Settings.",
      choices: [{ label: "Connect Team Agent" }],
    });
    expect(connectionCard("Team Agent", { url: CONNECT, what: "Erga" }, CONNECT)).toMatchObject({
      id: `connect:${CONNECT}`,
      detail: "Team Agent has no access to your documents now.",
      choices: [{ label: "Not now" }, { label: "Reconnect" }],
    });
    expect(connectionCard("Team Agent", { url: `${BASE}/keychain/google`, what: "Google" }, CONNECT)).toMatchObject({
      detail: "Team Agent asks to connect:\nGoogle",
      choices: [{ label: "Not now" }, { label: "Connect" }],
    });
  });

  afterEach(() => void delete (globalThis as { __ergaTimescale?: number }).__ergaTimescale);

  test("the panel's Connect opens the connect address, and a run that lost its access shows Reconnect", async () => {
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
        pendingApprovals: [],
        connections: [{ url: CONNECT, what: "Erga" }],
      }),
      startRun: async () => ({ ok: false, reason: "no" }),
      streamRun: () => ({ close() {} }),
      sendReply: async () => ({ ok: false, reason: "no" }),
      cancelRun: async () => {},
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
      { emails: [], connect: CONNECT }
    );
    await panel.load();
    expect(items).toEqual([connectCard("Team Agent", true)]);
    signsInAt = asked + 3;
    expect(await panel.answer(CONNECT_CARD, true)).toBeNull();
    expect(opened).toEqual([CONNECT]);
    expect(items.at(-1)).toMatchObject({ id: `connect:${CONNECT}`, choices: [{ label: "Not now" }, { label: "Reconnect" }] });
  });
});

describe("the admin's test of the connection", () => {
  const svc = { name: "Team Agent", url: "https://agents.example.com", connect: "https://agents.example.com/connect" };
  const all = { site: "https://erga.example.com", connectSet: true, trusted: true };
  const me = { ok: true as const, user: "ada@example.com" };

  test("it says what answered the admin's browser", () => {
    expect(serviceTestLine(svc, me, all)).toBe("Team Agent answers, allows this Erga, and knows you as ada@example.com.");
    expect(serviceTestLine(svc, { ok: false, reason: "You are not signed in", signInUrl: `${svc.url}/auth/login` }, all)).toBe(
      "Team Agent answers, allows this Erga, and signs people in."
    );
    expect(serviceTestLine(svc, { ok: false, reason: "Team Agent failed (500)" }, all)).toBe(
      "Team Agent answers and allows this Erga, but it has a problem: Team Agent failed (500)."
    );
    // No answer: the browser cannot tell a service that is down from one that refuses this site, so it names both.
    expect(serviceTestLine(svc, { ok: false, reason: "Couldn't reach Team Agent", unreachable: true }, { ...all, connectSet: false })).toBe(
      "No answer from https://agents.example.com. Either nothing answers there, or it does not allow https://erga.example.com to call it with a person's sign-in."
    );
  });

  test("and names the one thing that is missing for the first Connect to give access", () => {
    const answers = "Team Agent answers, allows this Erga, and knows you as ada@example.com.";
    expect(serviceTestLine({ ...svc, connect: "" }, me, { ...all, connectSet: false })).toBe(
      `${answers} No connect address is set: a person signs in first, and gives Team Agent its access when a run asks.`
    );
    expect(serviceTestLine({ ...svc, connect: "" }, me, all)).toBe(
      `${answers} The connect address is not a page of the service, so the pane does not use it.`
    );
    expect(serviceTestLine(svc, me, { ...all, trusted: false })).toBe(
      `${answers} This Erga's deploy trusts no app, so Erga asks each person to approve Team Agent.`
    );
  });
});
