// Events timed (worker/timing.ts: timedEvent, timedCalls, timedBindings, counted, timedWork): an object's event or a
// Worker's request that was slow, or waited on a slow outside call, is logged with the calls; a quick one isn't; a
// call's answer is its own.

import { expect, setSystemTime, test } from "bun:test";
import { counted, REQUEST_SLOW, timedBindings, timedCalls, timedEvent, timedWork } from "../../../worker/timing.ts";

test("an event that took 2 s or waited 500 ms on an outside call is logged with those calls, and a call answers as it would", async () => {
  let clock = 0;
  const now = () => clock;
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  // A binding whose answers take the time the test gives them (or come when it lets them).
  let letGo = () => {};
  const bucket = {
    get: async (key: string, ms: number) => ((clock += ms), `body of ${key}`),
    later: () => new Promise<void>((r) => (letGo = r)),
    name: "files",
  };
  const env = timedBindings({ FILES: bucket, DB: { sql: true }, NAME: "x" }, log, ["FILES"]);
  const timed = timedCalls(bucket, "FILES", log, now);

  // Quick, and no slow call: nothing.
  expect(
    await timedEvent(
      () => "GET /api/undo",
      async () => ((clock += 300), 1),
      log,
      now
    )
  ).toBe(1);
  // Over 2 s of its own: logged.
  await timedEvent(
    () => "socket message, in line 0 ms",
    async () => void (clock += 2000),
    log,
    now
  );
  // Quick, but waited on slow calls: logged with them; a quick call isn't named.
  const answer = await timedEvent(
    () => "POST /api/turn-done",
    async () => {
      const body = await timed.get("a.png", 700);
      await timed.get("c.png", 600);
      await timed.get("b.png", 10);
      clock += 200;
      return body;
    },
    log,
    now
  );
  expect(answer).toBe("body of a.png");
  // A call that outlives its event, and one no event made (the object's own background work): logged by themselves.
  let outlived: Promise<void> | null = null;
  await timedEvent(
    () => "view",
    async () => void (outlived = timed.later()),
    log,
    now
  );
  clock += 900;
  letGo();
  await outlived;
  await timed.get("d.png", 600);
  await timed.get("e.png", 10);
  expect(lines).toEqual([
    "  event socket message, in line 0 ms: took 2000 ms",
    "  event POST /api/turn-done: took 1510 ms; waited on FILES.get 700 ms, FILES.get 600 ms",
    "  call FILES.later 900 ms (after its event)",
    "  call FILES.get 600 ms",
  ]);

  // Bindings: those named are timed; the others, and plain values, pass through as they are.
  expect(env.DB).toEqual({ sql: true });
  expect(env.NAME).toBe("x");
  expect(env.FILES.name).toBe("files");
  expect(env.FILES).not.toBe(bucket);
});

test("a Worker request over 1 s names each step of 250 ms or more that it waited on (D1 query, object call), and work after its answer; a stub is timed without a call it didn't make", async () => {
  let clock = 1_000_000;
  setSystemTime(new Date(clock));
  const tick = (ms: number) => setSystemTime(new Date((clock += ms)));
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  // A person's agent's stub: every name is a method, its methods' names too (`apply`, `then`), and each is sent to the object.
  const sent: string[] = [];
  const method = (name: string): unknown =>
    new Proxy(() => {}, {
      get: (_, k) => method(`${name}.${String(k)}`),
      apply: () => (sent.push(name), name == "takeProblems" ? Promise.resolve().then(() => (tick(1_200), [])) : undefined),
    });
  const stub = new Proxy({}, { get: (_, k) => method(String(k)) });
  const agent = timedCalls(stub as { takeProblems: (login: string) => Promise<unknown[]> }, "PersonAgent", log);
  let finish = () => {};
  try {
    await timedEvent(
      () => "POST /api/tools/delete_document",
      async () => {
        await counted("db", async () => tick(1_500), "SELECT *   FROM server_config");
        await counted("doc", async () => tick(300), "delete");
        await counted("db", async () => tick(200), "SELECT 1");
        expect(await agent.takeProblems("someone")).toEqual([]);
        timedWork("waitUntil", new Promise<void>((r) => (finish = r)), log);
      },
      log,
      Date.now,
      REQUEST_SLOW
    );
    tick(2_000);
    finish();
    await Promise.resolve();
    await Promise.resolve();
  } finally {
    setSystemTime();
  }
  expect(sent).toEqual(["takeProblems"]);
  expect(lines).toEqual([
    "  event POST /api/tools/delete_document: took 3200 ms; waited on db SELECT * FROM server_config 1500 ms, doc delete 300 ms, PersonAgent.takeProblems 1200 ms",
    "  call waitUntil 2000 ms (after its event)",
  ]);
});
