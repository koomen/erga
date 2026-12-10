// The share link's page (client/inline/open-link.ts) with a page of plain objects: the token leaves the address as
// soon as it is read, so the address bar and the tab's history keep none while the person signs in. (The journey
// tests/e2e/access/share.e2e.ts opens a link in a real browser.)

import { expect, test } from "bun:test";

test("signed out, the token waits in the tab's storage, and the address has it no more", async () => {
  const kept = new Map<string, string>();
  const location = { hash: "#the-token-of-43-characters", search: "?user=cy", pathname: "/s/" };
  const el = () => ({ textContent: "", hidden: true, dataset: { none: "none", signIn: "sign in" } });
  const els: Record<string, ReturnType<typeof el>> = { "open-link": el(), "open-link-sign-in": el() };
  const g = globalThis as Record<string, unknown>;
  const had = { location: g.location, sessionStorage: g.sessionStorage, document: g.document, history: g.history, fetch: g.fetch };
  let sent = "";
  Object.assign(g, {
    location,
    sessionStorage: {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k),
    },
    document: { getElementById: (id: string) => els[id] ?? null },
    history: {
      replaceState: (_s: unknown, _t: string, url: string) => {
        expect(url).toBe("/s/?user=cy");
        location.hash = "";
      },
    },
    fetch: async (_url: string, init: { body: string }) => {
      sent = init.body;
      return Response.json({ ok: false, error: "Sign in first" }, { status: 401 });
    },
  });
  try {
    const { default: openLink } = await import("../../../client/inline/open-link.ts");
    openLink();
    // (Before any answer: the address has lost it already.)
    expect(location.hash).toBe("");
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.parse(sent)).toEqual({ document: "/s/#the-token-of-43-characters" });
    expect(els["open-link-sign-in"].hidden).toBe(false);
    expect(kept.get("erga-share-link")).toBe("the-token-of-43-characters");
  } finally {
    Object.assign(g, had);
  }
});
