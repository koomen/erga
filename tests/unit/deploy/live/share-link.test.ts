// `bun erga live` (deploy/live/share-link.ts): the share-link check.

import { expect, test } from "bun:test";

test("share-link is skipped where users may not share by link; else the link is off at the end, and no line of it has a token", async () => {
  const { checkShareLink } = await import("../../../../deploy/live/share-link.ts");
  const origin = "https://staging.example.com";
  const doc = `${origin}/ada/doc`;
  /** A small server: the document's link, whether Bob holds it, and where his page is. */
  const world = (o: { sharing?: boolean; resetKeepsBob?: boolean; linkOpensNothing?: boolean }) => {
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
    const deps = {
      origin,
      waitMs: 10,
      tool: async (name: string, args: Record<string, unknown>) => {
        calls.push(name == "people" ? name : `${name}:${args.role}${args.reset_link ? ":reset" : ""}`);
        if (name == "people") return { publicSharing: o.sharing !== false };
        if (args.role == "none") return ((link = null), (holds = false), {});
        if (!link || args.reset_link) {
          link = `${origin}/s/#${`token${++made}`.padEnd(43, "x")}`;
          holds &&= !!o.resetKeepsBob;
        }
        return { link };
      },
      newDoc: async () => ({ address: "/ada/doc", id: "x", marker: "the marker" }),
      fresh: async () => ({ close: async () => void calls.push("closed") }),
      signIn: async () => ({ page, form: true }),
      gotoPage: async (_page: unknown, url: string) => {
        holds ||= url == link && !o.linkOpensNothing;
        at = url == link && holds ? doc : url;
      },
      docFrame: async () => (holds && at == doc ? {} : null),
      describeFrames: async () => `${at} ["…"]`,
      until: async (ready: () => unknown) => (await ready()) ?? null,
    } as unknown as Parameters<typeof checkShareLink>[0];
    return { deps, calls };
  };
  const end = ["share_document:none", "closed"];

  const off = world({ sharing: false });
  expect((await checkShareLink(off.deps)).ok).toBeNull();
  expect(off.calls).toEqual(["people"]);

  const good = world({});
  expect(await checkShareLink(good.deps)).toEqual({ ok: true, note: "Bob opened it, and was out 0 s after the reset" });
  expect(good.calls).toEqual(["people", "share_document:viewer", "share_document:viewer:reset", ...end]);

  // A reset that leaves Bob in fails, and a link that opens nothing: the page's address has the token, the line has not.
  const kept = world({ resetKeepsBob: true });
  const stays = await checkShareLink(kept.deps);
  expect(stays).toMatchObject({ ok: false, note: expect.stringContaining("Bob still reads the document 0 s after its link was reset") });
  expect(kept.calls.slice(-2)).toEqual(end);
  const dead = world({ linkOpensNothing: true });
  expect(await checkShareLink(dead.deps)).toEqual({
    ok: false,
    note: `the link did not show Bob the document: ${origin}/s/#<token> ["…"]`,
  });
  expect(dead.calls.slice(-2)).toEqual(end);
});
