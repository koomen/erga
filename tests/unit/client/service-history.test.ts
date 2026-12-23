import { expect, test } from "bun:test";
import { emptyLog, reduce, type LogItem } from "../../../contracts/http/agent-log";
import { joinHistory } from "../../../client/agent/service-history";
import { servicePanel } from "../../../client/agent/service-panel";
import type { AgentServiceAdapter, AgentServiceEvent, AgentServiceThreadState } from "../../../client/agent/service-adapter";

const user = (id: string, text = "Again"): LogItem => ({ kind: "user", id, text });
const reply = (text: string): LogItem => ({ kind: "assistant", text });

test("a moving history window keeps the earlier prefix, two identical sends and the longer reply", () => {
  const a = user("history:1", "First"),
    b = user("history:3"),
    c = user("history:5");
  const shown = [a, b, user("local"), reply("Done")];
  expect(joinHistory(shown, [b])).toEqual(shown);
  expect(joinHistory(shown, [b, c, reply("Do")])).toEqual(shown);
  const full = [a, b, c, reply("Done")];
  expect(joinHistory(shown, [b, c, reply("Done")])).toEqual(full);
  expect(joinHistory(full, [b])).toEqual(full);
  expect(joinHistory(full, [])).toEqual(full);
  const sent = [user("one"), reply("Done"), user("two"), reply("Next")];
  const both = [b, reply("Done"), user("history:4", "Other tab"), c, reply("Next")];
  expect(joinHistory(sent, both)).toEqual(both);
});

test("the texts between a run's calls are one in the stream and several in the history: the turn is the same", () => {
  const call: LogItem = { kind: "tool", id: "c1", name: "shell", path: null, status: "done" };
  const asked = user("history:1");
  const streamed = [user("local"), reply("Page one."), call, reply("Page two.\n\nBoth are tidy.")];
  const whole = [asked, reply("Page one."), call, reply("Page two."), reply("Both are tidy.")];
  expect(joinHistory(streamed, whole)).toEqual(whole);
  // The history has the turn's first text only: what the stream gave stays.
  expect(joinHistory(streamed, [asked, reply("Page one.")])).toEqual(streamed);
});

test("a queued send owns its run even when a late history knows another one, and detached streams stay detached", async () => {
  (globalThis as Record<string, unknown>).location = { origin: "https://erga.example.com" };
  const log = emptyLog();
  const history = Promise.withResolvers<AgentServiceThreadState>();
  const start = Promise.withResolvers<void>();
  const runs: string[] = [];
  let ref = "";
  let who = "ada",
    posts = 0;
  const streams: ((ev: AgentServiceEvent) => void)[] = [];
  const empty = { items: [], connections: [], said: [], heard: [], activeRunId: null };
  const adapter: AgentServiceAdapter = {
    kind: "quartermaster",
    baseUrl: "https://agent.example.com",
    name: "Test",
    identify: async () => ({ ok: true, user: who }),
    listRuns: async () => [],
    loadThread: async () => {
      start.resolve();
      return history.promise;
    },
    startRun: async (input) => {
      ref = input.threadRef;
      posts++;
      return { ok: true, runId: "live" };
    },
    streamRun: (id, emit) => {
      runs.push(id);
      streams.push(emit);
      return { close() {} };
    },
    cancelRun: async () => true,
    sendReply: async () => ({ ok: false, reason: "refused" }),
  };
  const panel = servicePanel(
    adapter,
    "doc",
    {
      items(items, busy) {
        log.items = items;
        log.busy = busy;
      },
      apply: (ev) => reduce(log, ev),
      off() {},
      runs() {},
      activeRun() {},
      open: () => null,
    },
    { emails: [], connector: "erga" }
  );
  const opened = panel.load();
  await start.promise;
  await panel.send("Again", null, "local");
  history.resolve({ ...empty, items: [user("history:1", "First")], activeRunId: "older" });
  await opened;
  expect([runs, log.items, log.busy]).toEqual([["live"], [user("history:1", "First"), user("local")], true]);
  streams[0]({ type: "TEXT_MESSAGE_CONTENT", delta: "Hel", offset: 0 });
  adapter.loadThread = async (target) => (target === ref ? { ...empty, activeRunId: "live" } : empty);
  await panel.selectThread("other");
  streams[0]({ type: "TEXT_MESSAGE_CONTENT", delta: "late" });
  expect(log.items).toEqual([]);
  await panel.selectThread(ref);
  streams[1]({ type: "TEXT_MESSAGE_CONTENT", delta: "Hello", offset: 0 });
  expect(log.items.at(-1)).toEqual(reply("Hello"));
  await panel.selectThread("other");
  adapter.loadThread = async () => ({ ...empty, items: [user("history:1", "First"), user("history:2"), reply("Hello")] });
  await panel.selectThread(ref);
  expect([runs, log.busy]).toEqual([["live", "live"], false]);
  // A read that returns during the POST cannot start the old run when the POST settles.
  const posting = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const wait = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  adapter.loadThread = async () => {
    read.resolve();
    await wait.promise;
    return { ...empty, activeRunId: "obsolete", items: [user("history:1", "First"), user("history:2"), reply("Hello")] };
  };
  adapter.startRun = async () => {
    posting.resolve();
    await finish.promise;
    return {
      ok: true,
      events: [
        { type: "TEXT_MESSAGE_CONTENT", delta: "Next" },
        { type: "RUN_FINISHED", runId: "new" },
      ],
    };
  };
  const loading = panel.load();
  await read.promise;
  const post = panel.send("Again", null, "second");
  await posting.promise;
  wait.resolve();
  await loading;
  finish.resolve();
  await post;
  expect(runs).toEqual(["live", "live"]);
  expect(log.items).toEqual([user("history:1", "First"), user("history:2"), reply("Hello"), user("second"), reply("Next")]);
  adapter.loadThread = async () => empty;
  adapter.startRun = async () => {
    posts++;
    return { ok: true, runId: "wrong" };
  };
  who = "bea";
  expect(await panel.send("Private", null, "private")).toBe("The account changed");
  expect(posts).toBe(1);
  expect(log.items).toEqual([]);
});
