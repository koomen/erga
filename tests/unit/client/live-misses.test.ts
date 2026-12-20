// The files of Erga's that didn't load, in live.ts (oracle-layout, 2026-12-11): a page can say any address, again and
// again (a document's own script, through pageMissed). One address said again is no new miss, the list stays small,
// and a page that says a new address every few seconds keeps no other file from being asked for again.

import { expect, test } from "bun:test";
import { addMiss, askAgain, MAX_MISSES, MISS_MS } from "../../../client/live/release-state";
import { withLiveEnv } from "../../../dev/oracles/client/live-dom-harness";

let loads = 0;
/** live.ts as a page loads it: a copy of its own, which mounts itself (never at this file's import: a window then). */
const loadLive = () => import(`../../../client/live/live.ts?misses=${++loads}`);

const FILE = (n: number | string) => `https://pages.example.com/_erga/chunk-${n}.js`;
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

test("a miss by address: one said again is no new one, the list keeps MAX_MISSES, each is asked a while after its own", () => {
  let m = addMiss(new Map(), FILE("a"), 0);
  expect(addMiss(m, FILE("a"), 5000)).toBe(m);
  for (let i = 0; i < 40; i++) m = addMiss(m, FILE(i), 1000 * i);
  expect(m.size).toBe(MAX_MISSES);
  expect(m.get(FILE("a"))).toBe(0);
  expect(askAgain(m, 10_000, 10_000)).toEqual([FILE("a"), FILE(0)]);
  expect(askAgain(m, 11_000, 10_000)).toEqual([FILE("a"), FILE(0), FILE(1)]);
  expect(askAgain(m, 9_999, 10_000)).toEqual([]);
});

/** What the tab asks, and when, while a page says misses: `say(t)` each second from 0 to 30 s. */
async function asks(say: (t: number, missed: (url: string) => void) => void) {
  const asked = new Map<string, number[]>();
  const checks: number[] = [];
  let start = 0;
  let reloadAt: number | null = null;
  return await withLiveEnv(
    {
      url: "https://app.example.com/doc/a",
      pollMs: 600_000,
      withIdle: false,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const at = Date.now() - start;
        // (Whether the server answers at all, just before a reload: no check.)
        if (new Headers(init?.headers).get("X-Erga-Check") == "reach") return new Response("");
        if (url == "/api/release") {
          checks.push(at);
          return json({ version: "v1", files: {} });
        }
        if (url.startsWith("https://pages.example.com/")) {
          asked.set(url, [...(asked.get(url) ?? []), at]);
          // (The file that truly didn't load comes when asked again; the page's others are none of Erga's.)
          return new Response("", { status: url.includes("true") ? 200 : 404 });
        }
        return new Response("");
      },
    },
    async (env) => {
      start = env.nowMs();
      await loadLive();
      await env.flushMicrotasks();
      const api = env.api();
      for (let t = 0; t <= 60_000; t += 1000) {
        say(t, (url) => api.missed("a file didn't load", url));
        await env.advance(1000);
        if (env.reloaded && reloadAt == null) reloadAt = t + 1000;
      }
      return { asked, checks, reloadAt };
    }
  );
}

test("a page that says one address again and again: the tab asks for it once at each check, as for one miss", async () => {
  const { asked, checks } = await asks((_, missed) => missed(FILE("true")));
  expect(asked.get(FILE("true"))).toEqual(checks.filter((t) => t >= MISS_MS));
});

test("a page that says a new address every 3 s: the file that truly didn't load is asked for again a while after its own miss", async () => {
  const { asked } = await asks((t, missed) => {
    if (t == 0) missed(FILE("true"));
    if (t % 3000 == 0) missed(FILE(`forged-${t}`));
  });
  expect((asked.get(FILE("true")) ?? []).some((at) => at >= MISS_MS && at < MISS_MS + 3000)).toBe(true);
  // (Never more files than the list keeps.)
  expect(asked.size).toBeLessThanOrEqual(MAX_MISSES);
});

test("two files that didn't load, 5 s apart, that both come: the tab loads again only once the later one was asked for", async () => {
  const { reloadAt } = await asks((t, missed) => {
    if (t == 0) missed(FILE("true"));
    if (t == 5000) missed(FILE("true-too"));
  });
  // (Seen at the end of the second it came in.)
  expect(reloadAt).toBe(5000 + MISS_MS);
});

test("a page that says one address six times as it loads, then nothing: the tab asks the server again as for one miss", async () => {
  const { checks } = await asks((t, missed) => t < 6000 && missed(FILE("gone")));
  expect(checks.filter((t) => t > 6000)).toEqual([MISS_MS, 60_000]);
});

test("a release 401 warns once without signing out or retrying; a new release waits for unsent pane rows even hidden", async () => {
  let calls = 0;
  await withLiveEnv(
    {
      url: "https://app.example.com/doc/a",
      withIdle: false,
      fetchImpl: async (url) => {
        if (String(url) != "/api/release") return new Response("");
        if (++calls == 1) return new Response("", { status: 401 });
        return json({ version: "next", wire: -1, files: { "frame.js": "/_erga/frame-bbbb2222.js" } });
      },
    },
    async (env) => {
      const account = env.doc.createElement("div");
      account.setAttribute("data-erga-account", "in");
      env.doc.body.append(account);
      env.win.ergaBuilt = { "frame.js": "/_erga/frame-aaaa1111.js" };
      await loadLive();
      let out = false;
      env.api().signedOut(() => {
        out = true;
      });
      await env.advance(30_000);
      expect(calls).toBe(1);
      const note = () => env.doc.body.children.find((c) => c.className == "erga-live-note");
      expect(note()?.querySelector("a")?.textContent).toBe("Sign in");
      expect(out).toBe(false);
      const panel = { unsent: true };
      env.win.ergaAgentPanel = panel;
      env.doc.visibilityState = "hidden";
      env.win.dispatchEvent({ type: "focus" });
      await env.advance(5000);
      expect(note()).toBeUndefined();
      expect(env.reloaded).toBe(0);
      panel.unsent = false;
      await env.advance(5000);
      expect(env.reloaded).toBe(1);
    }
  );
});
