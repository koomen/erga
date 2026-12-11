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
// - openSignedOut, `!link || !doc` as `!link && !doc`: a link's row goes with its document (a foreign key), so a link
//   with no document is there only between the two statements of a delete; no test makes that moment.
// - mayTry, the sweep's `|| now - t.since >= 60_000` taken out: a count whose minute is over refuses nobody (`tried`
//   starts it again), so keeping it costs memory only.
// - reads, `{ fresh: true }` as `{ fresh: false }`: a switch changed in this isolate is remembered at once, so only a
//   change in another isolate, in the seconds a copy is kept, tells them apart; the tests' server is one isolate.
// - Links.live, `r?.role ?? null` as `r?.role`: no row gives undefined for null, and each caller asks only whether it
//   is a role that may do something; neither is.
// - render (view.ts), the pencil taken from someone signed in who may edit: nobody here reads the page signed in; the
//   journeys press that pencil (tests/e2e).

import { Arbitrary, Schema } from "effect";
import { Directory } from "../../../server/directory/directory.ts";
import { LOCAL_DEFAULTS } from "../../../server/directory/settings.ts";
import { mayTry, tried } from "../../../server/documents/link-reader.ts";
import { OPERATIONS, runOperation } from "../../../server/operations/index.ts";
import { signed } from "../../../server/signed.ts";
import { mint, ROOT, server, signIn } from "../../../tests/helpers/app.ts";
import { disposeServer } from "../api/fixtures.ts";
import { defineOracle, differs, pass } from "../index.ts";

const LAW = "SECURITY.LINK_READER";
const IDS = ["docrd001", "docrd002"] as const;
const SLUG: Record<string, string> = { docrd001: "one", docrd002: "two" };
const BROWSERS = ["b1", "b2"] as const;
const other = (id: string) => IDS.find((i) => i != id)!;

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
      steps.push({ holders: held(), cookies: 0 });
    }
  }
  return { steps, reached };
}

/** A browser's cookies, as its requests send them, kept as the answers set them. */
class Jar {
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
async function world() {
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
      s.dir.share({ login: "alice" }, id, "/s", role as "viewer" | null, { reset }).then(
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
      const path = what == "file" ? `/d/${id}/files/index.html` : `/alice/${SLUG[id]}${what == "raw" ? "/pic.svg" : ""}`;
      const r = await s.fetch(at + path, {
        headers: { Cookie: jar.header(NOBODY), ...(what == "file" ? { "x-erga-parent-fetch": "1" } : {}) },
      });
      jar.take(r);
      const text = await r.text();
      // What the page offers the sign-in for (it comes back to this address), if it does.
      const offer = new RegExp(
        `<a class="erga-sign-in-to" href="/auth/sign-in\\?next=${encodeURIComponent(`/alice/${SLUG[id]}`)}">Sign in<span> to (edit|comment)</span></a>`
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
      "With no sign-in, a browser reads a document's page and files exactly while the browser opened the share link that is the document's now and the admins let users share by link and let a link open signed out. A reset, a link turned off, and either switch end it at the next request; a cookie reads no other document; one browser's reading opens nothing for another; and the first page after a sign-in makes the account a holder of each link still there, and takes every such cookie. The reader's page offers the sign-in with what it gives, the link's role as it is now, and only where that is more than reading.",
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
        enters: ["the-page-says-what-signing-in-gives", "a-link-to-view-offers-no-more", "a-changed-role-shows-at-the-next-page"],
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
              const ok = await s.dir.share({ login: "alice" }, o.id, "*", o.on ? "viewer" : null).then(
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
              observe(`step:${i}`, { holders, cookies: jar!.links.length });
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
      name: "rejects-a-holder-by-a-stale-cookie",
      law: LAW,
      history: "a-sign-in-makes-the-account-a-holder-and-takes-the-cookies",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "step:7" ? { ...o, value: { holders: ["bob", "bob"], cookies: 0 } } : o)),
    },
  ],
  determinism: false,
});

// ============================================================================
// The cookie itself, and the exchange that makes it
// ============================================================================

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`link reader: ${msg}`);
}

const CHECKS = ["cookie", "exchange", "isolates", "agents", "many"] as const;

async function checks(kind: (typeof CHECKS)[number]): Promise<void> {
  const w = await world();
  const { s } = w;
  const realNow = Date.now;
  const logged: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    assert((await w.setAccess("signed_out", true)) && (await w.link("docrd001", "editor")), "the switch is on, and the link made");
    const token = (await s.dir.links.token("docrd001"))!;
    if (kind == "cookie") {
      // Over HTTPS the cookie is the host's own (__Host-: Secure, Path=/, no Domain), HttpOnly and SameSite=Lax, for 7
      // days; it has the link's SHA-256 and the document's id, and no token.
      const HTTPS = "https://docs.example.com";
      const jar = new Jar();
      const a = await w.open(jar, token, {}, `${HTTPS}/s/`);
      const [set] = a.r.headers.getSetCookie();
      assert(a.status == 200 && a.body?.address == "/alice/one", `the link opens: ${a.status}`);
      assert(
        /^__Host-erga_link_docrd001=[\w.-]+; Max-Age=604800; Path=\/; HttpOnly; Secure; SameSite=Lax$/.test(set),
        `the cookie's attributes: ${set.replace(/=[^;]+/, "=…")}`
      );
      assert(a.r.headers.get("cache-control") == "no-store", "the answer is kept nowhere");
      const value = jar.cookies.get("__Host-erga_link_docrd001")!;
      const claims = Buffer.from(value.split(".")[0], "base64url").toString();
      assert(!value.includes(token) && !claims.includes(token) && !JSON.stringify(a.body).includes(token), "no token in it");
      const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");
      assert(JSON.stringify(JSON.parse(claims).v) == JSON.stringify({ doc: "docrd001", hash }), `what it says: ${claims}`);
      for (const what of ["page", "file", "raw"] as const) assert((await w.read(jar, "docrd001", what, HTTPS)).ok, `it reads the ${what}`);
      // Only under that name there: a cookie with no prefix could come from another host of the domain.
      const bare = new Jar();
      bare.cookies.set("erga_link_docrd001", value);
      assert(!(await w.read(bare, "docrd001", "page", HTTPS)).ok, "no prefix, no reading over HTTPS");
      // With no cookie: the page and a file of it go to the sign-in, the files' endpoint says 401.
      const none = new Jar();
      const refusals = await Promise.all((["page", "file", "raw"] as const).map((what) => w.read(none, "docrd001", what, HTTPS)));
      assert(refusals.map((a) => a.status).join() == "302,401,302", `a stranger: ${refusals.map((a) => a.status).join()}`);
      assert(refusals[1].text == "Sign in first", `the files' endpoint says why: ${refusals[1].text}`);
      // (An address that is no document's asks for the sign-in too, with a link's cookie or none.)
      for (const j of [none, jar]) {
        const nothing = await s.fetch(`${HTTPS}/alice/nothing`, { headers: { Cookie: j.header("erga_signed_out=1") } });
        assert(nothing.status == 302, `no document there: ${nothing.status}`);
      }
      // Not this server's signature: nothing.
      const forged = new Jar();
      forged.cookies.set("__Host-erga_link_docrd001", `${value.slice(0, -2)}${value.endsWith("AA") ? "BB" : "AA"}`);
      assert(!(await w.read(forged, "docrd001", "file", HTTPS)).ok, "a changed signature reads nothing");
      // Nor what this server signed for another purpose: the cookie's kind is its own ("link-reader").
      const says = Schema.Struct({ doc: Schema.String, hash: Schema.String });
      for (const [purpose, reads] of [
        ["link-reader", true],
        ["session", false],
        ["", false],
      ] as const) {
        const made = new Jar();
        made.cookies.set("__Host-erga_link_docrd001", await signed(purpose, says, 60).seal(s.platform.secret, { doc: "docrd001", hash }));
        assert(
          (await w.read(made, "docrd001", "file", HTTPS)).ok == reads,
          `signed for "${purpose}": ${reads ? "reads" : "reads nothing"}`
        );
      }
      // It ends by itself after 7 days, also for a browser that keeps it longer.
      Date.now = () => realNow() + 7 * 86_400_000 - 60_000;
      assert((await w.read(jar, "docrd001", "page", HTTPS)).ok, "it reads on the seventh day");
      Date.now = () => realNow() + 7 * 86_400_000 + 60_000;
      for (const what of ["page", "file", "raw"] as const)
        assert(!(await w.read(jar, "docrd001", what, HTTPS)).ok, `after 7 days it reads no ${what}`);
      Date.now = realNow;
      // A link's reader views only: the page has no editor, no comments and no agent, and offers the sign-in.
      const page = (await w.read(jar, "docrd001", "page", HTTPS)).text;
      assert(!page.includes('name="erga-base"') && !page.includes('name="erga-person"') && !page.includes("erga-llm-token"), "to view");
      // Locally (HTTP) the same, with no prefix and no Secure.
      const local = new Jar();
      const [plain] = (await w.open(local, token)).r.headers.getSetCookie();
      assert(/^erga_link_docrd001=[\w.-]+; Max-Age=604800; Path=\/; HttpOnly; SameSite=Lax$/.test(plain), "locally");
    } else if (kind == "exchange") {
      const jar = new Jar();
      // Only this site's own page asks: no Origin, or another's, is refused before the token is read.
      for (const Origin of ["https://example.com", "null", ""]) {
        const a = await w.open(jar, token, Origin ? { Origin } : { Origin: "" });
        assert(
          a.status == 403 && a.body?.error == "Only this site's own pages may do this." && !jar.links.length,
          `another origin (${Origin}): ${a.status} ${a.body?.error}`
        );
      }
      // A token that opens nothing, in any shape, gets the one answer; nothing says which it was.
      const answers = new Set<string>();
      for (const t of ["A".repeat(43), "", "x", token.slice(0, 42), `${token}A`, `/s/#${token}`, "é".repeat(43)]) {
        const a = await w.open(jar, t);
        answers.add(`${a.status} ${JSON.stringify(a.body)} ${a.r.headers.get("cache-control")}`);
      }
      assert(await w.setAccess("signed_out", false), "the switch off");
      answers.add(await w.open(jar, token).then((a) => `${a.status} ${JSON.stringify(a.body)} ${a.r.headers.get("cache-control")}`));
      assert(await w.setAccess("signed_out", true), "and on");
      assert(
        answers.size == 1 && [...answers][0] == '401 {"ok":false,"error":"Sign in to open this document."} no-store' && !jar.links.length,
        `one answer for every token that opens nothing: ${[...answers].join(" | ")}`
      );
      // (Spaces around it are the page's own.)
      const opened = await w.open(jar, ` ${token}\n`);
      assert(
        opened.status == 200 && JSON.stringify(opened.body) == '{"ok":true,"address":"/alice/one"}' && jar.links.length == 1,
        `the token opens: ${opened.status} ${JSON.stringify(opened.body)}`
      );
      // The page of the link is still there for a GET; any other method has none.
      assert((await s.fetch("/s/")).status == 200 && (await s.fetch("/s/", { method: "PUT" })).status == 405, "the methods");
      // No answer, address or log line has the token.
      const ok = await w.open(new Jar(), token);
      assert(
        !JSON.stringify(ok.body).includes(token) && ![...ok.r.headers].join().includes(token) && !logged.join().includes(token),
        "the token is in no answer and no log line"
      );
      // 30 tries a minute from one address; another address has its own count; a minute later it starts again. The
      // address is the one the server's front names. Behind Cloudflare that is its header, which nobody outside sends.
      const front = s.platform.deploy as { cloudflare: boolean };
      const count = async (n: number, headers: (i: number) => Record<string, string>) => {
        const seen: number[] = [];
        for (let i = 0; i < n; i++) seen.push((await w.open(new Jar(), token, headers(i))).status);
        return seen.filter((x) => x == 200).length + "/" + seen.filter((x) => x == 429).length + ":" + seen.at(-1);
      };
      front.cloudflare = true;
      const a = { "cf-connecting-ip": `${w.from}:a` };
      // (What it says in X-Forwarded-For counts for nothing there.)
      assert((await count(32, (i) => ({ ...a, "x-forwarded-for": `198.51.100.${i}` }))) == "30/2:429", "30 tries a minute");
      const late = await w.open(new Jar(), token, a);
      assert(late.body?.error == "Too many tries: wait a minute." && late.r.headers.get("cache-control") == "no-store", "it says so");
      assert((await w.open(new Jar(), token, { "cf-connecting-ip": `${w.from}:b` })).status == 200, "another address has its own");
      // Behind another front (AWS's proxy, CloudFront) a caller writes Cloudflare's header itself: it is not read, and
      // a new address in it for each try gives no count of its own. The address is the last of X-Forwarded-For, which
      // that front adds: the one a caller can't choose.
      front.cloudflare = false;
      const proxied = (i: number) => ({ "cf-connecting-ip": `203.0.113.${i}`, "x-forwarded-for": `198.51.100.${i}, ${w.from}:c` });
      const own = await count(40, proxied);
      assert(own == "30/10:429", `a caller's own header: ${own}`);
      const viaProxy = (first: string, from = "c") =>
        new Request(`${ROOT}/s/`, { headers: { "x-forwarded-for": `${first}, ${w.from}:${from}` } });
      assert(!mayTry(viaProxy("198.51.100.77"), false), "the 31st is refused, whatever it says before the proxy's address");
      assert(mayTry(viaProxy("198.51.100.77"), false, Date.now() + 61_000), "a minute later it may again");
      // However many other addresses try in its minute (an IPv6 network has that many), a refused address stays
      // refused: past 5,000 counts only those that refuse nobody yet go, and those whose minute is over.
      const at = Date.now() + 200_000;
      for (let i = 0; i < 30; i++) assert(mayTry(viaProxy("x", "d"), false, at), "30 tries");
      for (let i = 0; i < 31; i++) mayTry(viaProxy("x", "e"), false, at);
      for (let i = 0; i < 29; i++) mayTry(viaProxy("x", "f"), false, at);
      for (let i = 0; i < 5002; i++) mayTry(viaProxy("x", `2001:db8::${i.toString(16)}`), false, at + 1000);
      assert(!mayTry(viaProxy("x", "d"), false, at + 2000), "30 tries used, then 5,002 other addresses: the 31st is refused");
      assert(!mayTry(viaProxy("x", "e"), false, at + 2000), "a refused address, then 5,002 others: still refused");
      // (A count that refused nobody yet went: that address starts again, which gives it no more than a new address has.)
      for (let i = 0; i < 30; i++) assert(mayTry(viaProxy("x", "f"), false, at + 2000), "29 tries, then 5,002 others: a new count");
      assert(!mayTry(viaProxy("x", "f"), false, at + 2000), "and its 31st is refused");
      assert(mayTry(viaProxy("x", "e"), false, at + 60_000), "its minute over, it may again");
      const first = tried(undefined, 1000);
      assert(JSON.stringify(first) == '{"since":1000,"n":1,"ok":true}', "the first try");
      assert(JSON.stringify(tried({ since: 1000, n: 30 }, 60_999)) == '{"since":1000,"n":31,"ok":false}', "the 31st in the minute");
      assert(JSON.stringify(tried({ since: 1000, n: 30 }, 61_000)) == '{"since":61000,"n":1,"ok":true}', "the next minute");
      assert(tried({ since: 1000, n: 29 }, 2000).ok, "the 30th");
    } else if (kind == "isolates") {
      // Another isolate of the server (its own memory of the settings) changes a switch or the link: this one, which
      // read them a moment ago, asks the database at each request, for the page, the files and the exchange.
      const elsewhere = new Directory(s.sql, {
        admins: ["tester"],
        local: true,
        defaults: LOCAL_DEFAULTS,
        credentialSecret: "local:secret",
      });
      const ADMIN = { login: "tester", admin: true };
      const jar = new Jar();
      await w.open(jar, token);
      const reads = async () =>
        (await Promise.all((["page", "file", "raw"] as const).map((what) => w.read(jar, "docrd001", what)))).map((a) => a.ok).join();
      assert((await reads()) == "true,true,true", "the reader reads");
      await elsewhere.config.set(ADMIN, "signed_out_links", false);
      assert((await reads()) == "false,false,false", "signed-out reading turned off elsewhere ends it at the next request");
      assert((await w.open(new Jar(), token)).status == 401, "and the link opens for no new browser");
      await elsewhere.config.set(ADMIN, "signed_out_links", true);
      // The exchange asks the database by itself: here before any read has.
      assert(
        (await w.open(new Jar(), token)).status == 200 && (await reads()) == "true,true,true",
        "on again elsewhere: it opens and reads"
      );
      await elsewhere.share({ login: "alice" }, "docrd001", "/s", "editor", { reset: true });
      assert((await reads()) == "false,false,false", "a reset elsewhere ends it at the next request");
      await w.open(jar, (await s.dir.links.token("docrd001"))!);
      assert((await reads()) == "true,true,true", "the new link reads");
      await elsewhere.setPublicSharing(ADMIN, false);
      assert((await reads()) == "false,false,false", "sharing by link turned off elsewhere ends it at the next request");
    } else if (kind == "agents") {
      // An agent with the person's token holds no link by a cookie, and takes none: only the person's own browser.
      const jar = new Jar();
      await w.open(jar, token);
      const bob = await signIn(s, "bob");
      const minted = await mint(s, bob.cookie, { name: "agent", scope: "documents" });
      assert(minted.token, `an agent's token: ${minted.error}`);
      const r = await s.fetch("/documents", { headers: { Authorization: `Bearer ${minted.token}`, Cookie: jar.header("") } });
      jar.take(r);
      assert((await s.dir.links.holders("docrd001")).length == 0 && jar.links.length == 1, "an agent's request holds nothing");
      // A request that is no page's (a tool's call) leaves it too: the first page takes it.
      const call = await s.fetch("/api/tools/whoami", {
        method: "POST",
        headers: { Origin: ROOT, "Content-Type": "application/json", Cookie: jar.header(bob.cookie) },
        body: "{}",
      });
      jar.take(call);
      assert(call.status == 200 && jar.links.length == 1 && (await s.dir.links.holders("docrd001")).length == 0, "nor a tool's call");
      // Nor the link's own exchange, sent from a browser where someone is signed in.
      const again = await s.fetch("/s/", {
        method: "POST",
        headers: { Origin: ROOT, "x-forwarded-for": w.from, Cookie: jar.header(bob.cookie) },
        body: token,
      });
      jar.take(again);
      assert(again.status == 200 && jar.links.length == 1 && (await s.dir.links.holders("docrd001")).length == 0, "nor the exchange");
      // (Bob, to whom alice gave the viewer's role: his page views, which the viewer remembers; and a page with no cookie
      // of a link, beside another cookie, takes none from the browser.)
      const edge = new Map<string, Response>();
      Object.assign(s.platform.edge, {
        cache: {
          match: async (k: string) => edge.get(k)?.clone(),
          put: async (k: string, r: Response) => void edge.set(k, r),
          delete: async (k: string) => edge.delete(k),
        },
      });
      const atEdge = () => [...edge.keys()].some((k) => k.includes("bob"));
      await s.dir.share({ login: "alice" }, "docrd001", "bob", "viewer");
      const before = await s.fetch("/alice/one", { headers: { Cookie: `${bob.cookie}; erga_theme=dark` } });
      assert(before.status == 200 && !(await before.text()).includes('name="erga-base"'), `before: he views (${before.status})`);
      assert(!before.headers.getSetCookie().some((c) => c.includes("erga_link")), `no cookie of a link: ${before.headers.getSetCookie()}`);
      assert(atEdge(), "what was decided of him is kept, also at the edge for the other isolates");
      w.loud();
      // Bob's own page: he holds the link with its role, at the document's address at once, and the cookie is gone; the
      // edge's copy of what was decided of him before goes too (another isolate asks again).
      const page = await s.fetch("/alice/one", { headers: { Cookie: jar.header(bob.cookie) } });
      jar.take(page);
      assert(page.status == 200 && (await s.dir.links.holders("docrd001")).join() == "bob" && !jar.links.length, "his page does");
      assert((await page.text()).includes('name="erga-base"'), "with the link's role: the editor");
      assert(!atEdge(), "the edge keeps nothing decided of him before");
      assert(
        page.headers.getSetCookie().some((c) => /^erga_link_docrd001=; Max-Age=0; Path=\/; HttpOnly; SameSite=Lax$/.test(c)),
        "cleared"
      );
    } else {
      // A browser keeps 12 links at the most: the 13th takes the place of the first it sent.
      const jar = new Jar();
      for (let i = 0; i < 13; i++) {
        const id = `docmany${i.toString(36)}`;
        await s.dir.add({ id, owner: "alice", title: id, slug: `many-${i}`, created: 1000 });
        assert(await w.link(id, "viewer"), "a link");
        const a = await w.open(jar, (await s.dir.links.token(id))!);
        assert(a.status == 200 && jar.links.length == Math.min(i + 1, 12), `the ${i + 1}th: ${jar.links.length} cookies`);
      }
      assert(!jar.links.includes("erga_link_docmany0") && jar.links.includes("erga_link_docmanyc"), "the first went, the last is there");
      // The same document again takes nobody's place.
      await w.open(jar, (await s.dir.links.token("docmanyc"))!);
      assert(jar.links.length == 12 && jar.links.includes("erga_link_docmany1"), "the same again keeps the rest");
    }
  } finally {
    Date.now = realNow;
    console.log = realLog;
    await disposeServer(s);
  }
}

defineOracle<(typeof CHECKS)[number]>({
  id: "security.link-reader-cookie",
  owns: ["server/documents/link-reader.ts"],
  law: {
    id: "SECURITY.LINK_READER_COOKIE",
    statement:
      "The cookie of a link opened signed out is the host's own over HTTPS (__Host-, Secure, Path=/, no Domain), HttpOnly, SameSite=Lax, for 7 days, and has the link's SHA-256 and no token. POST /s/ takes the token in its body from this site's own page only, 30 tries a minute from one address, and gives every token that opens nothing the one answer; no answer or log line has the token. An agent's request holds no link by a cookie, and a browser keeps 12 at the most.",
    authority: "server/documents/link-reader.ts & server/documents/routes.ts",
  },
  histories: { enumerated: CHECKS.map((h) => ({ name: h, history: h })) },
  states: [...CHECKS],
  model: () => ({ ok: true as const }),
  reached: (c) => new Set([c]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        await checks(c);
        observe("res", { ok: true as const });
      },
    },
  ],
  check: (_c, trace, expected) => differs("SECURITY.LINK_READER_COOKIE", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-a-failed-cookie-check",
      law: "SECURITY.LINK_READER_COOKIE",
      history: "cookie",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false } })),
    },
  ],
  determinism: true,
});
