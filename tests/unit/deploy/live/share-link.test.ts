// `bun erga live` (deploy/live/share-link.ts): the share-link check.

import { expect, test } from "bun:test";

test("share-link is skipped where the server has neither a link nor a share with everyone; else each part runs where the server has it, the link is off at the end, signed-out reading is as it was, and no line of it has a token", async () => {
  const { checkShareLink } = await import("../../../../deploy/live/share-link.ts");
  const origin = "https://staging.example.com";
  const MARK = "live-check-turned-signed-out-reading-on";
  const doc = `${origin}/ada/doc`;
  /** A small server: the document's link, whether Bob holds it, and where his page is. */
  const world = (o: {
    sharing?: boolean;
    resetKeepsBob?: boolean;
    linkOpensNothing?: boolean;
    signedOut?: boolean;
    offOpens?: boolean;
    resetKeepsReader?: boolean;
    linkListsNothing?: boolean;
    resetKeepsRow?: boolean;
    switchStuck?: "off" | "on";
    marked?: boolean;
    /** Anyone may sign in: no organization, so no share with everyone. */
    anyone?: boolean;
    unopenedListed?: boolean;
    openListsNothing?: boolean;
    unshareKeepsRow?: boolean;
    unshareKeepsBob?: boolean;
    /** The reader's bar offers no sign-in. */
    offersNothing?: boolean;
  }) => {
    /** The check's mark: its document, there while it has the switch on. */
    let marked = !!o.marked;
    /** The admins' switch: a link opens signed out. */
    let signedOut = !!o.signedOut;
    let made = 0;
    let link: string | null = null;
    /** The link's role. */
    let role = "";
    let holds = false;
    /** Whether the document has a row on Bob's list. */
    let row = false;
    /** Whether it is shared with everyone, and whether it is on Bob's list by that share. */
    let all = false;
    let allRow = false;
    let at = "";
    const calls: string[] = [];
    const page = {
      url: () => at,
      $: async () => (at == `${origin}/documents` && (row || allRow) ? {} : null),
      innerText: async (sel: string) =>
        sel == "#open-link"
          ? at.startsWith(`${origin}/s/`)
            ? "That share link doesn't work."
            : ""
          : holds || all
            ? "the marker"
            : "Not shared with you",
    };
    /** The browser where nobody is signed in: the link it opened (its cookie), and where its page is. */
    const reader = { opened: null as string | null, at: "" };
    const anon = {
      url: () => reader.at,
      innerText: async () => (reader.at.startsWith(`${origin}/s/`) ? "Sign in to open this document." : ""),
      $: async () =>
        role == "editor" && anonReads() && reader.at == doc && !o.offersNothing ? { textContent: async () => "Sign in to edit" } : null,
    };
    const world = {
      get signedOut() {
        return signedOut;
      },
      get marked() {
        return marked;
      },
    };
    const anonReads = () =>
      (!!o.offOpens && !signedOut) || (signedOut && reader.opened != null && (reader.opened == link || !!o.resetKeepsReader));
    const deps = {
      origin,
      waitMs: 10,
      tool: async (name: string, args: Record<string, unknown>) => {
        const mark = { ls: "marked?", create_document: "mark", delete_document: "unmark" }[name];
        if (mark) {
          if (args.document != MARK && args.slug != MARK) throw new Error(`${name} of ${JSON.stringify(args)}`);
          if (name == "ls" && !marked) throw new Error("Not found");
          if (name != "ls") calls.push(mark);
          marked = name == "ls" ? marked : name == "create_document";
          return {};
        }
        calls.push(
          name == "people"
            ? name
            : name == "set_access"
              ? `signed_out:${args.on}`
              : `${name}:${args.login == "*" ? "*:" : ""}${args.role}${args.reset_link ? ":reset" : ""}`
        );
        if (name == "people")
          return { publicSharing: o.sharing !== false, signedOutLinks: signedOut, organization: o.anyone ? null : { name: null } };
        if (args.login == "*") {
          all = args.role != "none" || (all && !!o.unshareKeepsBob);
          allRow = all ? !!o.unopenedListed : allRow && !!o.unshareKeepsRow;
          return {};
        }
        if (name == "set_access") {
          if (args.action != "signed_out") throw new Error(`set_access ${args.action}`);
          if (o.switchStuck != (signedOut ? "on" : "off")) signedOut = args.on === true;
          return { signedOutLinks: signedOut };
        }
        if (args.role == "none") return ((link = null), (holds = row = false), {});
        role = String(args.role);
        if (!link || args.reset_link) {
          link = `${origin}/s/#${`token${++made}`.padEnd(43, "x")}`;
          holds &&= !!o.resetKeepsBob;
          row &&= !!o.resetKeepsRow;
        }
        return { link };
      },
      newDoc: async () => ({ address: "/ada/doc", id: "x", marker: "the marker" }),
      fresh: async () => ({ close: async () => void calls.push("closed"), newPage: async () => anon }),
      signIn: async () => ({ page, form: true }),
      gotoPage: async (p: unknown, url: string) => {
        if (p == anon) {
          if (url == link && signedOut) reader.opened = link;
          reader.at = url == link && anonReads() ? doc : url;
          return;
        }
        holds ||= url == link && !o.linkOpensNothing;
        row ||= url == link && holds && !o.linkListsNothing;
        at = url == link && holds ? doc : url;
        allRow ||= at == doc && all && !o.openListsNothing;
      },
      docFrame: async (p: unknown) => ((p == anon ? anonReads() && reader.at == doc : (holds || all) && at == doc) ? {} : null),
      describeFrames: async (p: unknown) => `${p == anon ? reader.at : at} ["…"]`,
      until: async (ready: () => unknown) => (await ready()) ?? null,
    } as unknown as Parameters<typeof checkShareLink>[0];
    return { deps, calls, world };
  };
  const end = ["share_document:none", "share_document:*:none", "closed", "closed"];
  const everyone = "shared with everyone, it was on his list once he opened it, and off it and out without the share";

  const off = world({ sharing: false, anyone: true });
  expect((await checkShareLink(off.deps)).ok).toBeNull();
  expect(off.calls).toEqual(["people"]);
  // Where users may not share by link and not everyone may sign in, everyone's part runs alone: no link is made.
  const members = world({ sharing: false });
  expect(await checkShareLink(members.deps)).toEqual({
    ok: true,
    note: `users may not share by link here, so the document has no link; ${everyone}`,
  });
  expect(members.calls).toEqual(["people", "share_document:*:viewer", "share_document:*:none", ...end.slice(1)]);
  expect(await checkShareLink(world({ sharing: false, openListsNothing: true }).deps)).toMatchObject({
    ok: false,
    note: "Bob opened the document that is shared with everyone, and it is not on his list of documents",
  });

  // Signed-out reading off (as a server starts): the link asks for a sign-in; the check turns it on, reads, and turns it
  // off again at the end.
  const good = world({});
  expect(await checkShareLink(good.deps)).toEqual({
    ok: true,
    note: `Bob opened it, had it on his list, and was out and off it 0 s after the reset; signed out, the link asked for a sign-in; with signed-out reading on for this check, the link opened it until the reset, and as a link to edit it offered the sign-in to edit; ${everyone}`,
  });
  expect(good.calls).toEqual([
    "people",
    "share_document:viewer",
    "mark",
    "signed_out:true",
    "share_document:editor",
    "share_document:viewer:reset",
    "share_document:*:viewer",
    "share_document:*:none",
    ...end,
    "signed_out:false",
    "unmark",
  ]);
  expect([good.world.signedOut, good.world.marked]).toEqual([false, false]);
  // A run that was killed while it had the switch on left its mark: the next run turns the switch off first, and
  // goes on as on a server where it is off. With no mark, a switch that is on is the server's own, and stays.
  const killed = world({ signedOut: true, marked: true });
  expect((await checkShareLink(killed.deps)).note).toContain("the link asked for a sign-in; with signed-out reading on for this check");
  expect(killed.calls.slice(0, 5)).toEqual(["signed_out:false", "unmark", "people", "share_document:viewer", "mark"]);
  expect([killed.world.signedOut, killed.world.marked]).toEqual([false, false]);

  // A reset that leaves Bob in fails, and a link that opens nothing: the page's address has the token, the line has not.
  const kept = world({ resetKeepsBob: true });
  const stays = await checkShareLink(kept.deps);
  expect(stays).toMatchObject({ ok: false, note: expect.stringContaining("Bob still reads the document 0 s after its link was reset") });
  expect(kept.calls.slice(-6)).toEqual([...end, "signed_out:false", "unmark"]);
  const dead = world({ linkOpensNothing: true });
  expect(await checkShareLink(dead.deps)).toEqual({
    ok: false,
    note: `the link did not show Bob the document: ${origin}/s/#<token> ["…"]`,
  });
  expect(dead.calls.slice(-4)).toEqual(end);

  // His list: a link that puts no row on it fails, and a reset that leaves the row.
  expect(await checkShareLink(world({ linkListsNothing: true }).deps)).toMatchObject({
    ok: false,
    note: "after the link, the document is not on Bob's list of documents",
  });
  expect(await checkShareLink(world({ resetKeepsRow: true }).deps)).toMatchObject({
    ok: false,
    note: "the document is still on Bob's list of documents after its link was reset",
  });

  // Someone who isn't signed in. Where a link opens so already, they read until the reset, and the check leaves the
  // switch as it is.
  const on = world({ signedOut: true });
  expect(await checkShareLink(on.deps)).toEqual({
    ok: true,
    note: `Bob opened it, had it on his list, and was out and off it 0 s after the reset; signed out, the link opened it until the reset, and as a link to edit it offered the sign-in to edit; ${everyone}`,
  });

  // A link to edit whose reader is offered no sign-in fails.
  expect(await checkShareLink(world({ signedOut: true, offersNothing: true }).deps)).toMatchObject({
    ok: false,
    note: `signed out, by a link to edit, the bar offered no sign-in: ${doc} ["…"]`,
  });

  // Shared with everyone: on his list only once he opens it, and off without the share. Where anyone may sign in
  // there is no such share, and the note says so.
  expect(await checkShareLink(world({ signedOut: true, unopenedListed: true }).deps)).toMatchObject({
    ok: false,
    note: "shared with everyone and not opened by Bob, the document is on his list of documents",
  });
  expect(await checkShareLink(world({ signedOut: true, openListsNothing: true }).deps)).toMatchObject({
    ok: false,
    note: "Bob opened the document that is shared with everyone, and it is not on his list of documents",
  });
  expect(await checkShareLink(world({ signedOut: true, unshareKeepsRow: true }).deps)).toMatchObject({
    ok: false,
    note: "the document is still on Bob's list of documents after the share with everyone was taken away",
  });
  expect(await checkShareLink(world({ signedOut: true, unshareKeepsBob: true }).deps)).toMatchObject({
    ok: false,
    note: `Bob still reads the document after the share with everyone was taken away: ${doc} ["…"]`,
  });
  const anyone = world({ signedOut: true, anyone: true });
  expect((await checkShareLink(anyone.deps)).note).toEndWith("; anyone may sign in here, so no document is shared with everyone");
  expect(anyone.calls.includes("share_document:*:viewer")).toBe(false);
  expect([on.calls.some((c) => c.startsWith("signed_out") || c.includes("mark")), on.world.signedOut]).toEqual([false, true]);
  // A reader who reads on after the reset fails, and the switch is off again all the same.
  const reads = world({ resetKeepsReader: true });
  expect(await checkShareLink(reads.deps)).toEqual({
    ok: false,
    note: "someone who is not signed in still reads the document after its link was reset",
  });
  expect([reads.calls.slice(-2), reads.world.signedOut]).toEqual([["signed_out:false", "unmark"], false]);
  // Off, the document opens for nobody signed out: a failure before the check changes any setting.
  const open = world({ offOpens: true });
  expect(await checkShareLink(open.deps)).toEqual({
    ok: false,
    note: `signed out, the link's page did not ask for a sign-in: ${doc} ["…"]`,
  });
  expect(open.calls.some((c) => c.startsWith("signed_out") || c.includes("mark"))).toBe(false);
  // The switch that doesn't turn on fails; one that doesn't turn off again is the check's answer, whatever else it saw.
  expect(await checkShareLink(world({ switchStuck: "off" }).deps)).toEqual({
    ok: false,
    note: "set_access did not turn signed-out reading on",
  });
  const stuck = world({ switchStuck: "on" });
  expect(await checkShareLink(stuck.deps)).toEqual({
    ok: false,
    note: "signed-out reading is still on, which this check turned on: turn it off on the Access page",
  });
  // (Its mark stays, for the next run, whose answer is the same while the switch stays on.)
  expect([stuck.calls.at(-1), stuck.world.marked]).toEqual(["signed_out:false", true]);
  expect(await checkShareLink(world({ signedOut: true, marked: true, switchStuck: "on" }).deps)).toEqual({
    ok: false,
    note: "signed-out reading is still on, which this check turned on: turn it off on the Access page",
  });
});
