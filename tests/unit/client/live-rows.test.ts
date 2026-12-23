// A live list's ask for its rows (client/common/live-rows.ts): the server answers a hundred keys to a request
// (server/news/routes.ts, MAX_KEYS), and a folder that goes changes every row in it, so more are asked in turn.

import { expect, test } from "bun:test";
import { El, mountEnv } from "../../../dev/oracles/client/admin-dom-harness.ts";

test("more than a hundred rows that changed are asked for a hundred at a time, and none is left out", async () => {
  const asked: string[][] = [];
  const env = mountEnv({
    fetch: async (url) => {
      const keys = new URL(url, "https://example.com").searchParams.get("keys")!.split(",");
      asked.push(keys);
      return new Response(JSON.stringify({ rows: Object.fromEntries(keys.map((k) => [k, null])) }));
    },
  });
  try {
    const { liveList, refresh } = await import("../../../client/common/live-rows.ts");
    const list = new El("ul");
    list.dataset.liveKind = "doc";
    list.dataset.liveView = "documents";
    const gone = new AbortController();
    liveList(list as unknown as HTMLElement, { wire() {} }, gone.signal);
    const keys = Array.from({ length: 101 }, (_, i) => `doc:${i}`);
    await refresh(...keys);
    gone.abort();
    expect([asked.map((a) => a.length), asked.flat()]).toEqual([[100, 1], keys]);
  } finally {
    env.restore();
  }
});
