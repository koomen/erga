// The share link's page (client/inline/open-link.ts) with a page of plain objects: the token leaves the address as
// soon as it is read, so the address bar and the tab's history keep none while the person signs in; signed out, the
// page sends it in the body of POST /s/ alone (never ls, which the server would refuse), and goes to the document
// where that opens it. (The journey tests/e2e/access/access-page.e2e.ts opens a link in a real browser.)

import { expect, test } from "bun:test";

/**
 * The page with a token in its address and nobody signed in; `opens`: whether a link opens with no sign-in here;
 * `saysSignedIn`: the page came for someone signed in; `ls`: what ls answers them (their sign-in ended since).
 */
async function page(opens: boolean, saysSignedIn = false, ls = { status: 401, error: "Sign in first" }) {
  const kept = new Map<string, string>();
  const location = {
    hash: "#the-token-of-43-characters",
    search: "?user=cy",
    pathname: "/s/",
    went: "",
    replace: (to: string) => void (location.went = to),
  };
  const el = () => ({ textContent: "", hidden: true, dataset: { none: "none", signIn: "sign in" } });
  const els: Record<string, ReturnType<typeof el>> = { "open-link": el(), "open-link-sign-in": el() };
  if (saysSignedIn) Object.assign(els["open-link"].dataset, { signedIn: "" });
  const g = globalThis as Record<string, unknown>;
  const had = { location: g.location, sessionStorage: g.sessionStorage, document: g.document, history: g.history, fetch: g.fetch };
  const sent: { url: string; method?: string; body: string }[] = [];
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
    fetch: async (url: string, init: { method?: string; body: string }) => {
      sent.push({ url: String(url), method: init.method, body: init.body });
      if (String(url) != "/s/") return Response.json({ ok: false, error: ls.error }, { status: ls.status });
      return opens
        ? Response.json({ ok: true, address: "/ada/doc" })
        : Response.json({ ok: false, error: "Sign in to open this document." }, { status: 401 });
    },
  });
  try {
    const { default: openLink } = await import("../../../client/inline/open-link.ts");
    openLink();
    // (Before any answer: the address has lost it already.)
    expect(location.hash).toBe("");
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
    return { sent, els, kept, location };
  } finally {
    Object.assign(g, had);
  }
}

test("signed out, the token waits in the tab's storage, and the address has it no more", async () => {
  const { sent, els, kept, location } = await page(false);
  // The one request is POST /s/: the server lets no link open with no sign-in, so the page offers the sign-in, and the
  // token waits.
  expect(sent).toEqual([{ url: "/s/", method: "POST", body: "the-token-of-43-characters" }]);
  expect([els["open-link"].textContent, els["open-link-sign-in"].hidden]).toEqual(["sign in", false]);
  expect(kept.get("erga-share-link")).toBe("the-token-of-43-characters");
  expect(location.went).toBe("");
});

test("signed out where a link opens with no sign-in: the page goes to the document, and keeps no token", async () => {
  const { sent, els, kept, location } = await page(true);
  expect(sent.map((x) => x.url)).toEqual(["/s/"]);
  expect(location.went).toBe("/ada/doc");
  expect([els["open-link-sign-in"].hidden, kept.size]).toEqual([true, 0]);
});

test("a page that came for someone signed in asks as them; their sign-in ended since, so it asks again with none", async () => {
  const { sent, location } = await page(true, true);
  expect(JSON.parse(sent[0].body)).toEqual({ document: "/s/#the-token-of-43-characters" });
  expect(sent.slice(1)).toEqual([{ url: "/s/", method: "POST", body: "the-token-of-43-characters" }]);
  expect(location.went).toBe("/ada/doc");
});

test("signed in, ls refuses for another reason: its words show, no token waits, and nothing is asked with no sign-in", async () => {
  for (const status of [403, 500]) {
    // (A link opens signed out here: asked with no sign-in, the page would go to the document.)
    const { sent, els, kept, location } = await page(true, true, { status, error: "That share link doesn't work." });
    expect(sent.map((x) => x.url == "/s/")).toEqual([false]);
    expect([els["open-link"].textContent, els["open-link-sign-in"].hidden, kept.size, location.went]).toEqual([
      "That share link doesn't work.",
      true,
      0,
      "",
    ]);
  }
});
