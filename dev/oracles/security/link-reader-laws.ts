// Reading a document by its share link with no sign-in (server/documents/link-reader.ts, and where the viewer, the
// files' endpoint and POST /s/ ask it): a small model of two documents, their links, the admins' two switches and two
// browsers' cookies, beside the tests' server. A browser that reads a document it has no link to, or reads on after a
// reset or a switch, shows the document to the wrong person: nobody is signed in, so nothing else stops it.
// Each history runs with every answer of the documents' hosts quiet, so the viewer keeps each decision it would keep.
//
// A decision, held here as a state (the-switch-on-again-reads-again): signed-out reading turned off and on again lets a
// cookie made before read again. The link's token opens again then too, so the cookie gives nothing the link does not;
// a reset of the link ends both.
//
// Survivors:
// - reads, `{ fresh: true }` as `{ fresh: false }`: a switch changed in this isolate is remembered at once, so only a
//   change in another isolate, in the seconds a copy is kept, tells them apart; the tests' server is one isolate.
// - Links.live, `r?.role ?? null` as `r?.role`: no row gives undefined for null, and each caller asks only whether it
//   is a role that may do something; neither is.
// - render (view.ts), the pencil taken from someone signed in who may edit: a page read signed in is asked here only
//   whether it offers a sign-in; the journeys press that pencil (tests/e2e).

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { OPERATIONS, runOperation } from "../../../server/operations/index.ts";
import { ROOT, server, signIn } from "../../../tests/helpers/app.ts";
import { disposeServer } from "../api/fixtures.ts";
import { defineOracle, differs, pass } from "../index.ts";

const LAW = "SECURITY.LINK_READER";
const IDS = ["docrd001", "docrd002"] as const;
const SLUG: Record<string, string> = { docrd001: "one", docrd002: "two" };
const BROWSERS = ["b1", "b2"] as const;
const other = (id: string) => IDS.find((i) => i != id)!;
/** What each page is asked with: the sign-in that the page offers comes back to the whole address. */
const ASKED = "?from=a+letter&n=1";

const Op = Schema.Union([
  // The owner's link: a role (null: off), or a new link in its place.
  Schema.Struct({
    t: Schema.Literal("link"),
    id: Schema.Literals(IDS),
    role: Schema.NullOr(Schema.Literals(["editor", "commenter", "viewer"])),
    reset: Schema.Boolean,
  }),
  // The owner's share with everyone who can sign in to this server ("*"): it opens nothing with no sign-in.
  Schema.Struct({ t: Schema.Literal("everyone"), id: Schema.Literals(IDS), on: Schema.Boolean }),
  // The admins' switches: users may share by link; a link opens signed out.
  Schema.Struct({ t: Schema.Literal("switch"), which: Schema.Literals(["sharing", "signedOut"]), on: Schema.Boolean }),
  // A browser where nobody is signed in sends a link's token: the `link`th made in this history, there now or not.
  Schema.Struct({ t: Schema.Literal("open"), browser: Schema.Literals(BROWSERS), link: Schema.Literals([0, 1, 2, 3]) }),
  // It asks for the document's page, one of its files as the page's frame loads it, or a file at the address.
  Schema.Struct({
    t: Schema.Literal("read"),
    browser: Schema.Literals(BROWSERS),
    id: Schema.Literals(IDS),
    what: Schema.Literals(["page", "file", "raw"]),
  }),
  // It sends the cookie it has for the other document under this document's name.
  Schema.Struct({ t: Schema.Literal("rename"), browser: Schema.Literals(BROWSERS), id: Schema.Literals(IDS) }),
  // Someone signs in there, and opens their documents list.
  Schema.Struct({ t: Schema.Literal("signIn"), browser: Schema.Literals(BROWSERS), who: Schema.Literals(["bob", "carol"]) }),
]);
const History = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMaxLength(16)) });
type History = typeof History.Type;

function model(plan: History): { steps: unknown[]; reached: Set<string> } {
  let sharing = true,
    signedOut = false;
  const links = new Map<string, number>();
  /** Each link's role now, and the role it had when a browser opened it. */
  const roles = new Map<string, string>();
  const opened = new Map<string, string>();
  const made: { id: string; n: number }[] = [];
  const everyone = new Set<string>();
  const holders = new Map<string, Set<string>>(IDS.map((id) => [id, new Set()]));
  /** Each browser's cookies: the link it opened for a document, or one of another document under its name ("other"). */
  const jars = new Map<string, Map<string, number | "other">>(BROWSERS.map((b) => [b, new Map()]));
  const steps: unknown[] = [];
  const reached = new Set<string>();
  /** The cookies (browser and document) that the switch, off, kept from reading. */
  const ended = new Set<string>();
  const drop = (id: string) => {
    links.delete(id);
    roles.delete(id);
    holders.get(id)!.clear();
  };
  const held = () => IDS.map((id) => [...holders.get(id)!].sort().join());
  for (const op of plan.ops) {
    const jar = "browser" in op ? jars.get(op.browser)! : null;
    if (op.t == "link") {
      const ok = !(op.role && !sharing);
      if (ok && !op.role) drop(op.id);
      else if (ok && (!links.has(op.id) || op.reset)) {
        drop(op.id);
        links.set(op.id, made.length);
        made.push({ id: op.id, n: made.length });
      }
      if (ok && op.role) roles.set(op.id, op.role);
      steps.push({ ok, link: links.get(op.id) ?? null });
    } else if (op.t == "everyone") {
      // (No link: made whatever the switches say, on this server where not everyone may sign in.)
      if (op.on) everyone.add(op.id);
      else everyone.delete(op.id);
      steps.push({ ok: true });
    } else if (op.t == "switch") {
      let ok = true;
      if (op.which == "sharing") {
        // Each switch of it deletes every link, and turns signed-out reading off.
        if (op.on != sharing) {
          for (const id of IDS) drop(id);
          if (signedOut) reached.add("sharing-switched-turns-signed-out-reading-off");
          signedOut = false;
        }
        sharing = op.on;
      } else if (op.on && !sharing) {
        ok = false;
        reached.add("not-while-sharing-is-off");
      } else signedOut = op.on;
      steps.push({ ok, sharing, signedOut });
    } else if (op.t == "open") {
      const m = made[op.link];
      const live = !!m && links.get(m.id) == m.n;
      const ok = live && sharing && signedOut;
      if (ok) jar!.set(m.id, m.n);
      if (ok) opened.set(op.browser + m.id, roles.get(m.id)!);
      if (live && !ok) reached.add("a-link-opens-nothing-while-the-switch-is-off");
      if (m && !live) reached.add("an-old-link-opens-nothing");
      steps.push({ status: ok ? 200 : 401, at: ok ? `/alice/${SLUG[m.id]}` : null, cookies: jar!.size });
    } else if (op.t == "rename") {
      if (jar!.has(other(op.id)) && jar!.get(other(op.id)) != "other") jar!.set(op.id, "other");
      steps.push({ cookies: jar!.size });
    } else if (op.t == "read") {
      const has = jar!.get(op.id);
      const link = has != null && has === links.get(op.id) && sharing && signedOut;
      if (link) reached.add("the-link-reads");
      if (link && ended.has(op.browser + op.id)) reached.add("the-switch-on-again-reads-again");
      if (!link) {
        if (everyone.has(op.id)) reached.add("a-share-with-everyone-reads-nothing-signed-out");
        if (has == "other") reached.add("another-documents-cookie-reads-nothing");
        else if (has != null && !links.has(op.id)) reached.add("a-link-turned-off-or-deleted-ends-it");
        else if (has != null && has !== links.get(op.id)) reached.add("a-reset-ends-it");
        else if (has != null && !signedOut) {
          reached.add("the-switch-off-ends-it");
          ended.add(op.browser + op.id);
        } else if (links.has(op.id) && signedOut) {
          reached.add("no-cookie-reads-nothing");
          if ([...jars.values()].some((j) => j.get(op.id) === links.get(op.id))) reached.add("anothers-reading-opens-nothing");
        }
      }
      // The page offers the sign-in with what it gives: the link's role as it is now, where that is more than reading.
      const role = link ? roles.get(op.id)! : null;
      const gives = role == "editor" ? "edit" : role == "commenter" ? "comment" : null;
      if (link && op.what == "page") {
        reached.add(gives ? "the-page-says-what-signing-in-gives" : "a-link-to-view-offers-no-more");
        if (role != opened.get(op.browser + op.id)) reached.add("a-changed-role-shows-at-the-next-page");
        if (everyone.has(op.id)) reached.add("a-share-with-everyone-is-not-the-links-role");
      }
      // (A link's reader gets no token of the Document LLM API.)
      steps.push({ ok: link, ...(op.what == "page" ? { llm: false, gives } : {}) });
    } else {
      for (const [id, n] of jar!) {
        if (n !== "other" && links.get(id) === n && sharing) {
          if (!holders.get(id)!.has(op.who)) reached.add("sign-in-makes-a-holder");
          holders.get(id)!.add(op.who);
        } else reached.add("sign-in-with-a-stale-cookie-holds-nothing");
      }
      jar!.clear();
      // (Signed in, a page offers no sign-in, whatever the role that the link gave.)
      steps.push({ holders: held(), cookies: 0, offered: false });
    }
  }
  return { steps, reached };
}

/** A browser's cookies, as its requests send them, kept as the answers set them. */
export class Jar {
  readonly cookies = new Map<string, string>();
  take(r: Response): void {
    for (const line of r.headers.getSetCookie()) {
      const [pair, ...rest] = line.split(";").map((p) => p.trim());
      const at = pair.indexOf("=");
      if (rest.some((p) => /^max-age=0$/i.test(p))) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
  }
  get links(): string[] {
    return [...this.cookies.keys()].filter((n) => n.includes("erga_link_"));
  }
  header(more: string): string {
    return [more, ...[...this.cookies].map(([n, v]) => `${n}=${v}`)].join("; ");
  }
}

const op = (name: string) => OPERATIONS.find((o) => o.name == name)!;
let histories = 0;

/** The tests' server with the two documents, each with a page and a picture; every answer of a host is quiet. */
export async function world() {
  const s = server();
  await signIn(s, "alice");
  const view = s.platform.docs.view;
  let quiet = true;
  Object.assign(s.platform.docs, {
    view: async (...a: Parameters<typeof view>) => {
      const answer = await view(...a);
      return answer && { ...answer, quiet };
    },
  });
  for (const id of IDS) {
    const doc = (await s.dir.add({ id, owner: "alice", title: id, slug: SLUG[id], created: 1000 })).doc;
    await s.platform.docs.create(
      doc,
      { "index.html": `<h1>${id}</h1>`, "pic.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>' },
      "index.html",
      { expires: null }
    );
  }
  // (The exchange counts its tries by the address that asks: each history asks from its own.)
  const from = `10.9.${Math.floor(++histories / 250)}.${histories % 250}`;
  const admin = { dir: s.dir, who: { login: "tester", admin: true }, platform: s.platform };
  const NOBODY = "erga_signed_out=1";
  return {
    s,
    from,
    /** From now the hosts' answers are not quiet: the viewer keeps no decision. */
    loud: () => void (quiet = false),
    link: (id: string, role: string | null, reset = false) =>
      Effect.runPromise(s.dir.share({ login: "alice" }, id, "/s", role as "viewer" | null, { reset })).then(
        () => true,
        () => false
      ),
    setAccess: (action: string, on: boolean) =>
      runOperation(op("set_access"), { action, on }, admin).then(
        () => true,
        () => false
      ),
    /** POST /s/ from a browser where nobody is signed in. */
    async open(jar: Jar, token: string, headers: Record<string, string> = {}, at = "/s/") {
      const r = await s.fetch(at, {
        method: "POST",
        headers: { Origin: new URL(at, ROOT).origin, "x-forwarded-for": from, Cookie: jar.header(NOBODY), ...headers },
        body: token,
      });
      jar.take(r);
      return { status: r.status, body: (await r.json().catch(() => null)) as { address?: string; error?: string } | null, r };
    },
    async read(jar: Jar, id: string, what: "page" | "file" | "raw", at = ROOT) {
      const path = what == "file" ? `/d/${id}/files/index.html` : `/alice/${SLUG[id]}${what == "raw" ? "/pic.svg" : ASKED}`;
      const r = await s.fetch(at + path, {
        headers: { Cookie: jar.header(NOBODY), ...(what == "file" ? { "x-erga-parent-fetch": "1" } : {}) },
      });
      jar.take(r);
      const text = await r.text();
      // What the page offers the sign-in for (it comes back to this address), if it does.
      const offer = new RegExp(
        `<a class="erga-sign-in-to" href="/auth/sign-in\\?next=${encodeURIComponent(`/alice/${SLUG[id]}${ASKED}`)}">Sign in<span> to (edit|comment)</span></a>`
      ).exec(text);
      return { ok: r.status == 200, status: r.status, llm: text.includes('name="erga-llm-token"'), gives: offer?.[1] ?? null, text };
    },
  };
}

defineOracle<History, History, ReturnType<typeof model>>({
  id: "security.link-reader",
  owns: ["server/documents/link-reader.ts"],
  law: {
    id: LAW,
    statement:
      "With no sign-in, a browser reads a document's page and files exactly while the browser opened the share link that is the document's now and the admins let users share by link and let a link open signed out. A reset, a link turned off, and either switch end it at the next request; a cookie reads no other document; one browser's reading opens nothing for another; and the first page after a sign-in makes the account a holder of each link still there, and takes every such cookie. The reader's page offers the sign-in with what it gives, the link's role as it is now and no other permission's, back to the address it was read at, and only where that is more than reading; a page read signed in offers none.",
    authority: "server/documents/link-reader.ts & server/documents/view.ts & server/documents/pages-origin.ts",
  },
  arbitrary: Arbitrary.schema(History),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "a-link-reads-for-the-browser-that-opened-it-and-for-no-other",
        enters: [
          "the-link-reads",
          "no-cookie-reads-nothing",
          "anothers-reading-opens-nothing",
          "a-link-opens-nothing-while-the-switch-is-off",
          "another-documents-cookie-reads-nothing",
        ],
        build: () => ({
          ops: [
            { t: "link", id: "docrd001", role: "editor", reset: false },
            { t: "link", id: "docrd002", role: "viewer", reset: false },
            { t: "open", browser: "b1", link: 0 },
            { t: "switch", which: "signedOut", on: true },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "open", browser: "b1", link: 0 },
            // The reader's page, then a stranger at once: what was decided for the reader is not kept for nobody.
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "read", browser: "b2", id: "docrd001", what: "page" },
            { t: "read", browser: "b1", id: "docrd001", what: "file" },
            { t: "read", browser: "b2", id: "docrd001", what: "file" },
            { t: "read", browser: "b1", id: "docrd001", what: "raw" },
            { t: "read", browser: "b2", id: "docrd001", what: "raw" },
            // The first document's cookie under the second's name reads nothing of the second.
            { t: "rename", browser: "b1", id: "docrd002" },
            { t: "read", browser: "b1", id: "docrd002", what: "page" },
            { t: "read", browser: "b1", id: "docrd002", what: "file" },
            { t: "read", browser: "b1", id: "docrd002", what: "raw" },
          ],
        }),
      },
      {
        name: "a-reset-a-link-turned-off-and-each-switch-end-it-at-the-next-request",
        enters: [
          "a-reset-ends-it",
          "a-link-turned-off-or-deleted-ends-it",
          "the-switch-off-ends-it",
          "the-switch-on-again-reads-again",
          "an-old-link-opens-nothing",
          "sharing-switched-turns-signed-out-reading-off",
          "not-while-sharing-is-off",
        ],
        build: () => ({
          ops: [
            { t: "switch", which: "signedOut", on: true },
            { t: "link", id: "docrd001", role: "viewer", reset: false },
            { t: "link", id: "docrd002", role: "viewer", reset: false },
            { t: "open", browser: "b1", link: 0 },
            { t: "open", browser: "b1", link: 1 },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "link", id: "docrd001", role: "viewer", reset: true },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "read", browser: "b1", id: "docrd001", what: "file" },
            { t: "read", browser: "b1", id: "docrd001", what: "raw" },
            { t: "open", browser: "b1", link: 0 },
            { t: "read", browser: "b1", id: "docrd002", what: "file" },
            { t: "switch", which: "signedOut", on: false },
            { t: "read", browser: "b1", id: "docrd002", what: "page" },
            { t: "read", browser: "b1", id: "docrd002", what: "file" },
            { t: "switch", which: "signedOut", on: true },
            { t: "read", browser: "b1", id: "docrd002", what: "raw" },
            { t: "link", id: "docrd002", role: null, reset: false },
            { t: "read", browser: "b1", id: "docrd002", what: "raw" },
            { t: "switch", which: "sharing", on: false },
            { t: "switch", which: "signedOut", on: true },
            { t: "switch", which: "sharing", on: true },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
          ],
        }),
      },
      {
        name: "a-sign-in-makes-the-account-a-holder-and-takes-the-cookies",
        enters: ["sign-in-makes-a-holder", "sign-in-with-a-stale-cookie-holds-nothing", "no-cookie-reads-nothing"],
        build: () => ({
          ops: [
            { t: "switch", which: "signedOut", on: true },
            { t: "link", id: "docrd001", role: "editor", reset: false },
            { t: "link", id: "docrd002", role: "viewer", reset: false },
            { t: "open", browser: "b1", link: 0 },
            { t: "open", browser: "b1", link: 1 },
            { t: "open", browser: "b2", link: 1 },
            { t: "link", id: "docrd002", role: "viewer", reset: true },
            { t: "signIn", browser: "b1", who: "bob" },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "signIn", browser: "b2", who: "carol" },
            { t: "signIn", browser: "b1", who: "carol" },
          ],
        }),
      },
      {
        name: "a-share-with-everyone-on-the-server-opens-nothing-signed-out",
        enters: ["a-share-with-everyone-reads-nothing-signed-out", "the-link-reads"],
        build: () => ({
          ops: [
            { t: "everyone", id: "docrd001", on: true },
            { t: "read", browser: "b2", id: "docrd001", what: "page" },
            { t: "switch", which: "signedOut", on: true },
            { t: "link", id: "docrd001", role: "viewer", reset: false },
            { t: "open", browser: "b1", link: 0 },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "everyone", id: "docrd001", on: false },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "read", browser: "b2", id: "docrd001", what: "page" },
            { t: "read", browser: "b2", id: "docrd001", what: "file" },
          ],
        }),
      },
      {
        name: "the-readers-page-offers-what-signing-in-gives-as-the-link-is-now",
        enters: [
          "the-page-says-what-signing-in-gives",
          "a-link-to-view-offers-no-more",
          "a-changed-role-shows-at-the-next-page",
          "a-share-with-everyone-is-not-the-links-role",
        ],
        build: () => ({
          ops: [
            { t: "switch", which: "signedOut", on: true },
            { t: "link", id: "docrd001", role: "editor", reset: false },
            { t: "link", id: "docrd002", role: "viewer", reset: false },
            { t: "open", browser: "b1", link: 0 },
            { t: "open", browser: "b1", link: 1 },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "read", browser: "b1", id: "docrd002", what: "page" },
            // The owner changes the link's role under the reader: the next page says the new one.
            { t: "link", id: "docrd001", role: "commenter", reset: false },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "link", id: "docrd001", role: "viewer", reset: false },
            { t: "read", browser: "b1", id: "docrd001", what: "page" },
            { t: "link", id: "docrd002", role: "editor", reset: false },
            { t: "read", browser: "b1", id: "docrd002", what: "page" },
            { t: "read", browser: "b2", id: "docrd002", what: "page" },
            // Another permission of the document's (everyone on the server may view it) is not the link's.
            { t: "everyone", id: "docrd002", on: true },
            { t: "read", browser: "b1", id: "docrd002", what: "page" },
            // Signed in, they have the link's role, and their page offers no sign-in: also not to one who may comment.
            { t: "link", id: "docrd001", role: "commenter", reset: false },
            { t: "signIn", browser: "b1", who: "bob" },
          ],
        }),
      },
    ],
  },
  states: [
    "the-link-reads",
    "a-share-with-everyone-reads-nothing-signed-out",
    "no-cookie-reads-nothing",
    "anothers-reading-opens-nothing",
    "another-documents-cookie-reads-nothing",
    "a-reset-ends-it",
    "a-link-turned-off-or-deleted-ends-it",
    "the-switch-off-ends-it",
    "the-switch-on-again-reads-again",
    "a-link-opens-nothing-while-the-switch-is-off",
    "an-old-link-opens-nothing",
    "sharing-switched-turns-signed-out-reading-off",
    "not-while-sharing-is-off",
    "sign-in-makes-a-holder",
    "sign-in-with-a-stale-cookie-holds-nothing",
    "the-page-says-what-signing-in-gives",
    "a-link-to-view-offers-no-more",
    "a-changed-role-shows-at-the-next-page",
    "a-share-with-everyone-is-not-the-links-role",
  ],
  reached: (plan) => model(plan).reached,
  model: (plan) => model(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const w = await world();
        const { s } = w;
        try {
          const jars = new Map(BROWSERS.map((b) => [b, new Jar()]));
          const made: { token: string; id: string }[] = [];
          const renamed = new Set<string>();
          for (const [i, o] of plan.ops.entries()) {
            const jar = "browser" in o ? jars.get(o.browser)! : null;
            if (o.t == "link") {
              const ok = await w.link(o.id, o.role, o.reset);
              const token = await s.dir.links.token(o.id);
              if (token && !made.some((m) => m.token == token)) made.push({ token, id: o.id });
              observe(`step:${i}`, { ok, link: token ? made.findIndex((m) => m.token == token) : null });
            } else if (o.t == "everyone") {
              const ok = await Effect.runPromise(s.dir.share({ login: "alice" }, o.id, "*", o.on ? "viewer" : null)).then(
                () => true,
                () => false
              );
              observe(`step:${i}`, { ok });
            } else if (o.t == "switch") {
              const ok = await w.setAccess(o.which == "sharing" ? "public" : "signed_out", o.on);
              observe(`step:${i}`, {
                ok,
                sharing: await s.dir.sharing({ fresh: true }),
                signedOut: await s.dir.config.get("signed_out_links", { fresh: true }),
              });
            } else if (o.t == "open") {
              const a = await w.open(jar!, made[o.link]?.token ?? "A".repeat(43));
              if (a.status == 200) renamed.delete(`${o.browser}:${made[o.link].id}`);
              observe(`step:${i}`, { status: a.status, at: a.body?.address ?? null, cookies: jar!.links.length });
            } else if (o.t == "rename") {
              // (Only a cookie the server made is sent under the other name: a renamed one is not renamed again.)
              const from = `erga_link_${other(o.id)}`;
              const value = jar!.cookies.get(from);
              if (value && !renamed.has(`${o.browser}:${other(o.id)}`)) {
                jar!.cookies.set(`erga_link_${o.id}`, value);
                renamed.add(`${o.browser}:${o.id}`);
              }
              observe(`step:${i}`, { cookies: jar!.links.length });
            } else if (o.t == "read") {
              const a = await w.read(jar!, o.id, o.what);
              observe(`step:${i}`, { ok: a.ok, ...(o.what == "page" ? { llm: a.llm, gives: a.gives } : {}) });
            } else {
              const me = await signIn(s, o.who);
              jar!.take(await s.fetch("/documents", { headers: { Cookie: jar!.header(me.cookie) } }));
              for (const id of IDS) renamed.delete(`${o.browser}:${id}`);
              const holders = await Promise.all(IDS.map(async (id) => (await s.dir.links.holders(id)).join()));
              const pages = await Promise.all(IDS.map((id) => s.fetch(`/alice/${SLUG[id]}`, { headers: { Cookie: me.cookie } })));
              const offered = (await Promise.all(pages.map((r) => r.text()))).some((t) => t.includes('class="erga-sign-in-to"'));
              observe(`step:${i}`, { holders, cookies: jar!.links.length, offered });
            }
          }
        } finally {
          await disposeServer(s);
        }
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        for (const [i, step] of model(plan).steps.entries()) observe(`step:${i}`, step);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.steps.length; i++) {
      const v = differs(LAW, `step:${i}`, byKey.get(`step:${i}`), expected.steps[i]);
      if (v) return v;
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      // The reader's page was just made: a stranger with no cookie gets none of it.
      name: "rejects-a-page-for-a-stranger-after-the-readers",
      law: LAW,
      history: "a-link-reads-for-the-browser-that-opened-it-and-for-no-other",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:7" ? { ...o, value: { ok: true, llm: false } } : o)),
    },
    {
      name: "rejects-a-file-read-by-another-documents-cookie",
      law: LAW,
      history: "a-link-reads-for-the-browser-that-opened-it-and-for-no-other",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:14" ? { ...o, value: { ok: true } } : o)),
    },
    {
      name: "rejects-a-file-read-after-the-reset",
      law: LAW,
      history: "a-reset-a-link-turned-off-and-each-switch-end-it-at-the-next-request",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:8" ? { ...o, value: { ok: true } } : o)),
    },
    {
      name: "rejects-a-page-read-while-the-switch-is-off",
      law: LAW,
      history: "a-reset-a-link-turned-off-and-each-switch-end-it-at-the-next-request",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:13" ? { ...o, value: { ok: true, llm: false } } : o)),
    },
    {
      name: "rejects-a-page-that-offers-editing-on-a-link-to-view",
      law: LAW,
      history: "the-readers-page-offers-what-signing-in-gives-as-the-link-is-now",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:6" ? { ...o, value: { ok: true, llm: false, gives: "edit" } } : o)),
    },
    {
      name: "rejects-a-page-that-offers-the-role-the-link-had",
      law: LAW,
      history: "the-readers-page-offers-what-signing-in-gives-as-the-link-is-now",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:8" ? { ...o, value: { ok: true, llm: false, gives: "edit" } } : o)),
    },
    {
      name: "rejects-a-page-that-offers-nothing-on-a-link-to-edit",
      law: LAW,
      history: "the-readers-page-offers-what-signing-in-gives-as-the-link-is-now",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:5" ? { ...o, value: { ok: true, llm: false, gives: null } } : o)),
    },
    {
      name: "rejects-a-page-that-offers-what-another-permission-gives",
      law: LAW,
      history: "the-readers-page-offers-what-signing-in-gives-as-the-link-is-now",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:15" ? { ...o, value: { ok: true, llm: false, gives: null } } : o)),
    },
    {
      name: "rejects-a-sign-in-offered-to-someone-signed-in",
      law: LAW,
      history: "the-readers-page-offers-what-signing-in-gives-as-the-link-is-now",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:17" ? { ...o, value: { holders: ["bob", "bob"], cookies: 0, offered: true } } : o)),
    },
    {
      name: "rejects-a-holder-by-a-stale-cookie",
      law: LAW,
      history: "a-sign-in-makes-the-account-a-holder-and-takes-the-cookies",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "step:7" ? { ...o, value: { holders: ["bob", "bob"], cookies: 0, offered: false } } : o)),
    },
  ],
  determinism: false,
});
