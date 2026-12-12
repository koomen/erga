// A timed-out render must stop using the caller's browser context. Releasing a delayed CDP answer
// must neither start work as that person nor leave their page open on the shared connection.
import { jest } from "bun:test";
import { server } from "../../../tests/helpers/app.ts";
import { binding } from "../../../tests/helpers/browser-binding.ts";
import { connect } from "../../../worker/cdp.ts";
import { rendering } from "../../../worker/render.ts";
import { defineOracle, differs, pass } from "../index.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const deadline = { errors: [], error: "The render took more than 60 s: the page's script may never yield." };
const refused = { errors: [], error: "The server's browser couldn't render the page: no Target.setAutoAttach" };
const navigation = "Navigation timeout of 300 ms exceeded";
const cases = [
  { name: "navigation-load", pause: "", ms: 300, result: navigation },
  { name: "navigation-late-answer", pause: "Page.navigate", ms: 300, result: navigation },
  { name: "late-connection", pause: "connect", ms: 60_000, result: deadline },
  { name: "late-context", pause: "Target.createBrowserContext", ms: 60_000, result: deadline },
  { name: "late-page", pause: "Target.createTarget", ms: 60_000, result: deadline },
  { name: "stalled-close", pause: "Target.closeTarget", ms: 5_000, result: refused },
  { name: "browser-failure", pause: "", ms: 0, result: refused },
];
type Case = (typeof cases)[number];

async function drive({ name, pause, ms }: Case, observe: (point: string, value: unknown) => void) {
  const nav = name.startsWith("navigation");
  const { b, calls, release } = binding(["Target.setAutoAttach"], pause);
  jest.useFakeTimers();
  try {
    const page = nav ? await (await connect(b, "s1")).newPage() : null;
    const run = page
      ? page.goto("https://example.com", ms)
      : rendering(b, {
          platform: server().platform,
          allow: null,
          erga: async () => {
            throw new Error("unexpected request");
          },
        })({
          origin: "https://example.com",
          owner: "ada",
          id: "doc1",
          path: "index.html",
          html: "",
          by: "ada",
          req: {},
        });
    let answer: unknown = "pending";
    void run.then(
      (v) => {
        answer = v;
      },
      (e) => {
        answer = e.message;
      }
    );
    await turn();
    if (ms) {
      jest.advanceTimersByTime(ms - 1);
      await turn();
      observe("before", answer);
      jest.advanceTimersByTime(1);
      await turn();
    }
    observe("answer", answer);
    if (pause) observe("paused", calls.includes(pause));
    release();
    await turn();
    // The caller has already timed out, so its promise cannot tell us whether the page kept its waiter.
    if (page) observe("waiting", Reflect.get(page, "waiting") !== null);
    else {
      observe("context", calls.includes("Target.createBrowserContext"));
      observe("opened", calls.includes("Target.createTarget"));
      observe("closed", calls.filter((m) => m === "Target.closeTarget").length);
      observe("rendered", calls.includes("Target.setAutoAttach"));
    }
  } finally {
    jest.useRealTimers();
  }
}

defineOracle({
  id: "worker.render-deadlines",
  owns: ["worker/cdp.ts", "worker/render.ts"],
  law: {
    id: "render-lifetime",
    statement:
      "Navigation, render and close finish at their deadlines. Late answers cannot revive a wait or render. A browser failure reaches the caller as an error answer.",
    authority: "worker/cdp.ts, worker/render.ts",
  },
  histories: { fixed: cases.map((history) => ({ name: history.name, history })) },
  model: ({ name, pause, ms, result }: Case) => ({
    ...(ms ? { before: "pending" } : {}),
    answer: result,
    ...(pause ? { paused: true } : {}),
    ...(name.startsWith("navigation")
      ? { waiting: false }
      : {
          context: name !== "late-connection",
          opened: name !== "late-connection" && name !== "late-context",
          closed: name === "late-connection" || name === "late-context" ? 0 : 1,
          rendered: name === "stalled-close" || name === "browser-failure",
        }),
  }),
  targets: [{ name: "real", kind: "real", drive }],
  check: (_, trace, expected) =>
    differs("render-lifetime", "browser", Object.fromEntries(trace.map((o) => [o.checkpoint, o.value])), expected) ?? pass,
});
