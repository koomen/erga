// A message sent to Quartermaster while it works, from the pane's controller (client/agent/service-panel.ts) through
// its adapter (client/agent/quartermaster.ts) to a stand-in of its web API, and back to the log. The stand-in answers as
// Quartermaster does.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { emptyLog, reduce, type LogItem } from "../../../contracts/http/agent-log.ts";
import { quartermasterAdapter } from "../../../client/agent/quartermaster.ts";
import { servicePanel } from "../../../client/agent/service-panel.ts";
import { until } from "../../helpers/until.ts";

const g = globalThis as Record<string, unknown>;
const real = { fetch: g.fetch, EventSource: g.EventSource, sessionStorage: g.sessionStorage, localStorage: g.localStorage };
const storage = () => {
  const kept = new Map<string, string>();
  return {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
};
beforeEach(() => {
  Object.assign(g, { __ergaTimescale: 0.001, location: { origin: "https://erga.example.com" } });
  Object.assign(g, { sessionStorage: storage(), localStorage: storage() });
});
afterEach(() => {
  delete g.__ergaTimescale;
  Object.assign(g, real);
});

interface Item {
  seq: number;
  kind: string;
  createdAt: number;
  turnId: string;
  text?: string;
  tool?: string;
  callId?: string;
  body?: Record<string, unknown>;
}
interface Run {
  id: string;
  at: number;
  by: "person" | "itself";
  text: string;
  partial: string;
  activity: Item[];
  waiting: { text: string; ts: string }[];
  result: { status: string; reply: string } | null;
}

/** Quartermaster, with one conversation. The test does what its agent does. */
function quartermaster() {
  const items: Item[] = [];
  const runs = new Map<string, Run>();
  const queue: Run[] = [];
  const posts: Record<string, unknown>[] = [];
  const streams = new Set<{ run: string; stream: Stream }>();
  let live: Run | null = null;
  let n = 0;
  const qm = {
    posts,
    asks: false,
    /** Whether a pane has the run's stream. */
    get watched() {
      return streams.size > 0;
    },
    /** How long the next "who am I" takes; what the next request on a path answers instead. */
    slow: [] as Promise<void>[],
    fails: {} as Record<string, number | "lost">,
    add(run: Run, item: Partial<Item>) {
      const it = { seq: ++n, createdAt: Date.now(), turnId: run.id, body: {}, ...item } as Item;
      items.push(it);
      return it;
    },
    begin(text: string, by: Run["by"] = "itself") {
      const run: Run = { id: `run-${++n}`, at: Date.now(), by, text, partial: "", activity: [], waiting: [], result: null };
      runs.set(run.id, run);
      if (live) queue.push(run);
      else qm.start(run);
      return run;
    },
    start(run: Run) {
      live = run;
      if (run.by == "person") qm.add(run, { kind: "UserMessage", text: run.text });
    },
    /** The agent writes a line, and calls a tool: a step. */
    step(text: string) {
      const run = live!;
      qm.say(run.partial ? `\n\n${text}` : text);
      qm.add(run, { kind: "AgentMessage", text });
      const call = { tool: "shell", callId: `call-${++n}` };
      run.activity.push(qm.add(run, { kind: "ToolCall", ...call }));
      qm.tell(run);
      return () => {
        run.activity.push(qm.add(run, { kind: "ToolResult", ...call, text: "ok" }));
        for (const { text, ts } of run.waiting.splice(0)) run.activity.push(qm.add(run, { kind: "SteeringMessage", text, body: { ts } }));
        qm.tell(run);
      };
    },
    /** It forgets the messages that wait. */
    lose() {
      live!.waiting = [];
    },
    say(delta: string) {
      const run = live!;
      const offset = run.partial.length;
      run.partial += delta;
      qm.send(run, { type: "CUSTOM", name: "delta", value: { offset, delta } });
    },
    end(reply: string) {
      const run = live!;
      if (reply) qm.add(run, { kind: "AgentMessage", text: reply });
      run.result = { status: "ok", reply };
      live = null;
      qm.tell(run);
      // app-helpers.ts, replayOrphanedRunSignals: a message that the run never read gets a run of its own.
      for (const { text } of run.waiting.splice(0)) qm.begin(text, "person");
      if (!live && queue.length) qm.start(queue.shift()!);
      return run;
    },
    snapshot: (run: Run) => ({
      status: run.result ? "done" : "running",
      result: run.result,
      ...(run.partial ? { partial: run.partial, partialStartOffset: 0 } : {}),
      ...(run.by == "person" ? { input: { runId: run.id, text: run.text, createdAt: run.at } } : {}),
      activity: run.activity.map((item) => ({ item })),
    }),
    send(run: Run, ev: unknown) {
      for (const s of streams) if (s.run == run.id) s.stream.onmessage?.({ data: JSON.stringify(ev) });
    },
    tell(run: Run) {
      for (const { kind, tool, callId, text } of run.activity)
        if (kind == "ToolCall") qm.send(run, { type: "TOOL_CALL_START", toolCallId: callId, toolCallName: tool });
        else if (kind == "ToolResult") qm.send(run, { type: "TOOL_CALL_RESULT", toolCallId: callId, content: text });
      qm.send(run, { type: "CUSTOM", name: "run", value: qm.snapshot(run) });
    },
    /** The service answers the stream with an error: the browser gives it up. */
    cut() {
      for (const { stream } of streams) {
        stream.readyState = 2;
        stream.onerror?.();
      }
      streams.clear();
    },
    turn(b: { text: string; midTurn?: string; declinePendingApprovals?: boolean }): object {
      if (live && (live.by == "person" || b.midTurn == "steer")) {
        const ts = `${Date.now()}.${++n}`;
        live.waiting.push({ text: b.text, ts });
        return { status: "queued", runId: live.id, steered: true, steerTs: ts };
      }
      if (qm.asks && !b.declinePendingApprovals) return { status: "pending_approval", reason: "Approve or decline first." };
      qm.asks = false;
      return { status: "queued", runId: qm.begin(b.text, "person").id };
    },
  };
  class Stream {
    static CLOSED = 2;
    readyState = 1;
    onmessage?: (e: { data: string }) => void;
    onerror?: () => void;
    constructor(url: string) {
      const run = runs.get(url.split("/").at(-2)!)!;
      streams.add({ run: run.id, stream: this });
      queueMicrotask(() => {
        this.onmessage?.({ data: JSON.stringify({ type: "RUN_STARTED", runId: run.id }) });
        qm.tell(run);
      });
    }
    close() {
      for (const s of streams) if (s.stream == this) streams.delete(s);
    }
  }
  g.EventSource = Stream;
  g.fetch = async (url: string, init: RequestInit) => {
    const { pathname: path } = new URL(url);
    if (path == "/me") {
      await qm.slow.shift();
      return Response.json({ user: "ada" });
    }
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const answer =
      path == "/api/sessions"
        ? { sessions: [] }
        : path == "/api/sessions/row"
          ? { session: { id: "s1" } }
          : path == "/api/sessions/s1"
            ? { items }
            : path == "/api/sessions/s1/approvals"
              ? { approvals: qm.asks ? [{ requestId: "a1", summary: "Push the branch" }] : [] }
              : path == "/api/runs/active"
                ? { runId: live?.id ?? null }
                : path == "/api/turn"
                  ? qm.turn((posts.push(body), body))
                  : path.endsWith("/signal")
                    ? { accepted: true }
                    : qm.snapshot(runs.get(path.split("/").at(-1)!)!);
    const kind = path.split("/").at(-1)!;
    const fail = qm.fails[kind];
    delete qm.fails[kind];
    if (fail == "lost") throw new TypeError("Failed to fetch");
    return Response.json(answer, { status: fail ?? 200 });
  };
  return qm;
}

/** The pane, on a new page of the same tab. */
async function pane() {
  const log = emptyLog();
  const seen = { status: null as string | null, busy: [] as boolean[] };
  const panel = servicePanel(
    quartermasterAdapter("https://qm.example.com", "Quartermaster"),
    "doc",
    {
      items(items, busy) {
        log.items = items;
        log.busy = busy;
      },
      apply(ev) {
        reduce(log, ev);
        if (ev.t == "busy") seen.busy.push(ev.busy);
      },
      off() {},
      runs() {},
      activeRun: (_, status) => void (seen.status = status),
      open: () => null,
    },
    { emails: [], connector: "erga" }
  );
  await panel.load();
  let n = 0;
  return {
    log,
    seen,
    panel,
    send: (text: string) => panel.send(text, "The page", `mine-${++n}-${text}`),
    /** The log in short: `?` marks a message that waits. */
    shows: () =>
      log.items.map((m: LogItem) =>
        m.kind == "user"
          ? `you: ${m.text}${m.waiting ? "?" : ""}`
          : m.kind == "tool"
            ? `${m.name} ${m.status}`
            : `${m.kind == "error" ? "error: " : ""}${m.text.trim()}`
      ),
  };
}

test("in work that Quartermaster began by itself, a message is read at the next step, above the work that follows", async () => {
  const qm = quartermaster();
  qm.begin("A job ended");
  const p = await pane();
  const first = qm.step("Page one.");
  expect(await p.send("No tables")).toBeNull();
  expect(p.shows()).toEqual(["Page one.", "shell running", "you: No tables?"]);
  // Text that comes before the agent has read it goes above it.
  qm.say(" Still page one.");
  expect(p.shows().at(-1)).toBe("you: No tables?");
  first();
  qm.step("Page two, without tables.");
  expect(p.shows()).toEqual(["Page one.", "shell done", "Still page one.", "you: No tables", "Page two, without tables.", "shell running"]);
  expect(qm.posts.length).toBe(1);
});

test("messages arrive in the order they were sent, though the first one's sign-in check is slow", async () => {
  const qm = quartermaster();
  const p = await pane();
  const slow = Promise.withResolvers<void>();
  qm.slow.push(slow.promise);
  const sends = ["A", "B", "C"].map((text) => p.send(text));
  await Bun.sleep(0);
  slow.resolve();
  await Promise.all(sends);
  expect(qm.posts.map((b) => b.text)).toEqual(["A", "B", "C"]);
});

test("a run that ends before it reads a message: the pane follows the run that does, and says it works all along", async () => {
  const qm = quartermaster();
  const p = await pane();
  await p.send("Fix the typos");
  await until(() => qm.watched);
  await p.send("Also the title");
  qm.end("Three typos fixed.");
  await until(() => !p.shows().includes("you: Also the title?"));
  qm.end("The title too.");
  await until(() => !p.log.busy);
  expect(p.shows()).toEqual(["you: Fix the typos", "Three typos fixed.", "you: Also the title", "The title too."]);
  expect(p.seen.busy.indexOf(false)).toBe(p.seen.busy.length - 1);
});

test("a run that ends before it reads a message, which gets no run: the pane says that it may be unread, and works no more", async () => {
  const qm = quartermaster();
  const p = await pane();
  await p.send("Fix the typos");
  await until(() => qm.watched);
  await p.send("Also the title");
  qm.lose();
  qm.end("Three typos fixed.");
  await until(() => !p.log.busy);
  expect(p.shows()).toEqual([
    "you: Fix the typos",
    "Three typos fixed.",
    "you: Also the title",
    "error: Quartermaster may not have read your last message. Check before you send it again.",
  ]);
});

test("a reload during the work shows its text once, and the message that waits", async () => {
  const qm = quartermaster();
  const before = await pane();
  await before.send("Tidy the pages");
  await until(() => qm.watched);
  qm.step("Page one.")();
  const second = qm.step("Page two.");
  await before.send("No tables");
  before.panel.destroy();
  const p = await pane();
  await until(() => qm.watched);
  const now = ["you: Tidy the pages", "Page one.", "shell done", "Page two.", "shell running"];
  expect(p.shows()).toEqual([...now, "you: No tables?"]);
  second();
  qm.end("Done.");
  expect(p.shows()).toEqual([...now.slice(0, 4), "shell done", "you: No tables", "Done."]);
});

test("a stream cut off comes back: the pane says so, and shows the rest once, and the whole answer", async () => {
  const qm = quartermaster();
  const p = await pane();
  await p.send("Tidy the pages");
  await until(() => qm.watched);
  qm.step("Page one.")();
  qm.fails["run-1"] = 502;
  qm.cut();
  expect(p.seen.status).toBe("Reconnecting…");
  qm.step("Page two.")();
  await until(() => p.seen.status == null);
  // (Quartermaster gives a new stream the calls first.)
  expect(p.shows()).toEqual(["you: Tidy the pages", "Page one.", "shell done", "shell done", "Page two."]);
  // The run ends while the stream is gone, and its text with it: its answer is all that's left.
  qm.cut();
  qm.end("All the pages are tidy now.").partial = "";
  await until(() => !p.log.busy);
  expect(p.shows().at(-1)).toBe("Page two.\n\nAll the pages are tidy now.");
});

test("Stop says that it stops, and when it can't", async () => {
  const qm = quartermaster();
  const p = await pane();
  await p.send("Tidy the pages");
  qm.fails.signal = 503;
  const stop = p.panel.cancel();
  expect(p.seen.status).toBe("Stopping…");
  await stop;
  expect(p.seen.status).toBeNull();
  expect(p.shows().at(-1)).toBe("error: Couldn't stop Quartermaster. It's still working.");
  expect(p.log.busy).toBe(true);
});

test("a message while a call waits for the person's answer is a no, and goes on with the message", async () => {
  const qm = quartermaster();
  qm.asks = true;
  const p = await pane();
  expect(p.shows()).toEqual(["approval asking"]);
  expect(await p.send("Use the staging branch")).toBeNull();
  await until(() => qm.watched);
  qm.end("On staging.");
  expect(p.shows()).toEqual(["approval error", "you: Use the staging branch", "On staging."]);
  // Quartermaster may keep the call all the same (an administrator who acts as another person can't decline it).
  qm.turn = () => ({ status: "pending_approval", reason: "Approve or decline first." });
  expect(await p.send("And the title")).toBe("Approve or decline first.");
});

test("a message with no receipt is unsure until the agent has read it, and goes once", async () => {
  const qm = quartermaster();
  const p = await pane();
  await p.send("Tidy the pages");
  await until(() => qm.watched);
  const first = qm.step("Page one.");
  qm.fails.turn = "lost";
  // (Its time tells it from an earlier message.)
  const sent = Date.now();
  await until(() => Date.now() > sent);
  expect(await p.send("No tables")).toBeUndefined();
  expect(p.shows()).not.toContain("you: No tables");
  first();
  expect(p.log.items.at(-1)).toEqual({ kind: "user", text: "No tables", id: "mine-2-No tables" });
  expect(qm.posts.length).toBe(2);
});

test("a run that the pane lost, found again when the person comes back to it: the message that waits shows once", async () => {
  const qm = quartermaster();
  const p = await pane();
  qm.begin("A job ended");
  const first = qm.step("Page one.");
  await p.panel.look();
  await until(() => qm.watched);
  await p.send("No tables");
  qm.fails["run-1"] = 404;
  qm.cut();
  await until(() => !p.log.busy);
  expect(p.shows().slice(-2)).toEqual(["error: Lost Quartermaster's run. Its answer is in Quartermaster.", "you: No tables"]);
  await p.panel.look();
  await until(() => qm.watched);
  expect(p.shows().filter((m) => m.startsWith("you"))).toEqual(["you: No tables?"]);
  first();
  expect(p.shows().at(-1)).toBe("you: No tables");
});

test("the same words sent twice, both unread at the run's end: each one gets its run and its answer", async () => {
  const qm = quartermaster();
  const p = await pane();
  await p.send("Fix the typos");
  await until(() => qm.watched);
  await p.send("Go on");
  await p.send("Go on");
  qm.end("Page one.");
  await until(() => p.shows().includes("you: Go on"));
  expect(p.shows().at(-1)).toBe("you: Go on?");
  qm.end("Page two.");
  await until(() => !p.shows().includes("you: Go on?"));
  qm.end("Page three.");
  await until(() => !p.log.busy);
  expect(p.shows()).toEqual(["you: Fix the typos", "Page one.", "you: Go on", "Page two.", "you: Go on", "Page three."]);
});
