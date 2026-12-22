// celld retires the HTML rewriter with the browser event unless the handler holds that event open.
import { afterAll, afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { rendering } from "../../../worker/render";
import { server } from "../../helpers/app";
import { binding } from "../../helpers/browser-binding";

const log = spyOn(console, "log").mockImplementation(() => {});
afterAll(() => log.mockRestore());
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function navigating(erga: (request: Request) => Promise<Response>, pause = "Page.navigate") {
  const { b, made, calls, release } = binding([pause], pause);
  const origin = "https://app.example.com";
  let holds = 0;
  const run = rendering(b, {
    platform: server().platform,
    allow: [],
    erga,
    waitUntil(work: Promise<unknown>) {
      holds++;
      void work.finally(() => holds--);
    },
  });
  const result = run({ origin, id: "abcdefgh", owner: "ada", by: "ada", path: "index.html", html: "", req: {} });
  await turn();
  expect(calls).toContain("Page.navigate");
  const event = made[0].event;
  const request = (path: string, resourceType = "Document") =>
    event("Fetch.requestPaused", {
      frameId: "f1",
      resourceType,
      requestId: path,
      request: { url: origin + path, method: "GET", headers: {} },
    });
  return { event, result, calls, release, request, holds: () => holds };
}

test("the viewer holds each redirect and response only until delivery or timeout, cancelling a stalled read", async () => {
  let cancelled = false;
  const nav = await navigating(async (r) =>
    r.url.endsWith("abcdefgh")
      ? new Response(null, { status: 302, headers: { Location: "/ada/notes" } })
      : new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          })
        )
  );
  nav.request("/d/abcdefgh");
  expect(nav.holds()).toBe(1);
  await turn();
  expect(nav.calls).toContain("Fetch.fulfillRequest");
  expect(nav.holds()).toBe(0);
  nav.request("/ada/notes");
  await turn();
  expect(nav.holds()).toBe(1);
  nav.event("Runtime.exceptionThrown", { exceptionDetails: { text: "script failed" } });
  jest.advanceTimersByTime(10_000);
  expect(await nav.result).toEqual({ errors: ["script failed"], error: expect.stringContaining("10 s") });
  expect(nav.holds()).toBe(0);
  expect(cancelled).toBe(true);
  expect(nav.calls).toContain("Target.closeTarget");
  expect(JSON.parse(log.mock.calls.at(-1)![0]).render.failure).toBe("timeout");
  nav.release();
  await turn();
  expect(nav.calls.filter((m) => m.startsWith("Fetch.") && m != "Fetch.enable")).toEqual(["Fetch.fulfillRequest"]);
});

test("a failed viewer response survives Chrome's navigation failure without exposing the exception", async () => {
  const nav = await navigating(async (r) => {
    throw new Error(r.url);
  });
  nav.request("/d/abcdefgh");
  await turn();
  expect(nav.calls).toContain("Fetch.failRequest");
  nav.release();
  expect(await nav.result).toEqual({ errors: [], error: "Erga couldn't prepare the viewer page, so nothing ran in it." });
  expect(JSON.parse(log.mock.calls.at(-1)![0]).render).toEqual({
    failure: "response",
    browser: "launched",
    start_ms: expect.any(Number),
    browser_ms: expect.any(Number),
    total_ms: expect.any(Number),
  });
});

test("a browser refusal is distinct from a timeout and releases even a request that hasn't answered", async () => {
  let answer!: (response: Response) => void;
  let cancelled = false;
  const nav = await navigating(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      })
  );
  nav.request("/d/abcdefgh");
  expect(nav.holds()).toBe(1);
  nav.release();
  expect(await nav.result).toEqual({ errors: [], error: "The server's browser couldn't open the viewer page, so nothing ran in it." });
  expect(nav.holds()).toBe(0);
  expect(JSON.parse(log.mock.calls.at(-1)![0]).render.failure).toBe("navigation");
  answer(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      })
    )
  );
  await turn();
  expect(cancelled).toBe(true);
  expect(nav.calls).not.toContain("Fetch.fulfillRequest");
});

test("celld starts the queued viewer script inside Chrome's reply event, before that event retires", async () => {
  let started = 0;
  const nav = await navigating(async () => {
    started++;
    return new Response("");
  }, "Fetch.fulfillRequest");
  nav.event("Page.frameNavigated", { frame: { securityOrigin: "https://app.example.com" } });
  for (let i = 0; i < 5; i++) nav.request(`/script-${i}.js`, "Script");
  await turn();
  expect(started).toBe(4);
  expect(nav.holds()).toBe(0);
  nav.release();
  expect(started).toBe(5);
  jest.advanceTimersByTime(10_000);
  await nav.result;
});

test("a viewer reload in progress still gets its answer when the first load completes", async () => {
  let answer!: (response: Response) => void;
  const nav = await navigating(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
    "Runtime.evaluate"
  );
  nav.request("/ada/notes");
  nav.event("Page.lifecycleEvent", { name: "load", loaderId: "l1" });
  await turn();
  expect(nav.calls).toContain("Runtime.evaluate");
  answer(new Response("reloaded"));
  await turn();
  expect(nav.calls).toContain("Fetch.fulfillRequest");
  expect(nav.holds()).toBe(0);
  nav.release();
  await nav.result;
});
