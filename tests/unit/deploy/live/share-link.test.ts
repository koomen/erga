// `bun erga live` (deploy/live/share-link.ts): the share-link check.

import { expect, test } from "bun:test";

test("share-link is skipped where users may not share by link; else the link is off at the end, and no line of it has a token", async () => {
  const { checkShareLink } = await import("../../../../deploy/live/share-link.ts");
  const origin = "https://staging.example.com";
  const doc = `${origin}/ada/doc`;
  /** A small server: the document's link, whether Bob holds it, and where his page is. */
  const world = (o: {
    sharing?: boolean;
    resetKeepsBob?: boolean;
    linkOpensNothing?: boolean;
    signedOut?: boolean;
    offOpens?: boolean;
    resetKeepsReader?: boolean;
  }) => {
    let made = 0;
    let link: string | null = null;
    let holds = false;
    let at = "";
    const calls: string[] = [];
    const page = {
      url: () => at,
      innerText: async (sel: string) =>
        sel == "#open-link"
          ? at.startsWith(`${origin}/s/`)
            ? "That share link doesn't work."
            : ""
          : holds
            ? "the marker"
            : "Not shared with you",
    };
    /** The browser where nobody is signed in: the link it opened (its cookie), and where its page is. */
    const reader = { opened: null as string | null, at: "" };
    const anon = {
      url: () => reader.at,
      innerText: async () => (reader.at.startsWith(`${origin}/s/`) ? "Sign in to open this document." : ""),
    };
    const anonReads = () => !!o.offOpens || (reader.opened != null && (reader.opened == link || !!o.resetKeepsReader));
    const deps = {
      origin,
      waitMs: 10,
      tool: async (name: string, args: Record<string, unknown>) => {
        calls.push(name == "people" ? name : `${name}:${args.role}${args.reset_link ? ":reset" : ""}`);
        if (name == "people") return { publicSharing: o.sharing !== false, signedOutLinks: !!o.signedOut };
        if (args.role == "none") return ((link = null), (holds = false), {});
        if (!link || args.reset_link) {
          link = `${origin}/s/#${`token${++made}`.padEnd(43, "x")}`;
          holds &&= !!o.resetKeepsBob;
        }
        return { link };
      },
      newDoc: async () => ({ address: "/ada/doc", id: "x", marker: "the marker" }),
      fresh: async () => ({ close: async () => void calls.push("closed"), newPage: async () => anon }),
      signIn: async () => ({ page, form: true }),
      gotoPage: async (p: unknown, url: string) => {
        if (p == anon) {
          if (url == link && o.signedOut) reader.opened = link;
          reader.at = url == link && anonReads() ? doc : url;
          return;
        }
        holds ||= url == link && !o.linkOpensNothing;
        at = url == link && holds ? doc : url;
      },
      docFrame: async (p: unknown) => ((p == anon ? anonReads() && reader.at == doc : holds && at == doc) ? {} : null),
      describeFrames: async (p: unknown) => `${p == anon ? reader.at : at} ["…"]`,
      until: async (ready: () => unknown) => (await ready()) ?? null,
    } as unknown as Parameters<typeof checkShareLink>[0];
    return { deps, calls };
  };
  const end = ["share_document:none", "closed", "closed"];

  const off = world({ sharing: false });
  expect((await checkShareLink(off.deps)).ok).toBeNull();
  expect(off.calls).toEqual(["people"]);

  const good = world({});
  expect(await checkShareLink(good.deps)).toEqual({
    ok: true,
    note: "Bob opened it, and was out 0 s after the reset; signed out, the link asked for a sign-in (signed-out reading is off here)",
  });
  expect(good.calls).toEqual(["people", "share_document:viewer", "share_document:viewer:reset", ...end]);

  // A reset that leaves Bob in fails, and a link that opens nothing: the page's address has the token, the line has not.
  const kept = world({ resetKeepsBob: true });
  const stays = await checkShareLink(kept.deps);
  expect(stays).toMatchObject({ ok: false, note: expect.stringContaining("Bob still reads the document 0 s after its link was reset") });
  expect(kept.calls.slice(-3)).toEqual(end);
  const dead = world({ linkOpensNothing: true });
  expect(await checkShareLink(dead.deps)).toEqual({
    ok: false,
    note: `the link did not show Bob the document: ${origin}/s/#<token> ["…"]`,
  });
  expect(dead.calls.slice(-3)).toEqual(end);

  // Someone who isn't signed in: where a link opens so, they read until the reset; where it doesn't, they read nothing.
  expect(await checkShareLink(world({ signedOut: true }).deps)).toEqual({
    ok: true,
    note: "Bob opened it, and was out 0 s after the reset; signed out, the link opened it until the reset",
  });
  expect(await checkShareLink(world({ signedOut: true, resetKeepsReader: true }).deps)).toEqual({
    ok: false,
    note: "someone who is not signed in still reads the document after its link was reset",
  });
  expect(await checkShareLink(world({ offOpens: true }).deps)).toEqual({
    ok: false,
    note: `signed out, the link's page did not ask for a sign-in: ${doc} ["…"]`,
  });
});
