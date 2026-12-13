// The share list's rows for the link and for everyone, with the real server behind them (client/common/share-list.ts over
// share_document and the directory): the cases of the cross-review of 2026-12-10, where a list and a server that were
// each right alone gave more together than either allows. share-list-access-protocol.ts holds the same rows over a
// server of its own making; here the list's requests go to the tests' server, so a change of the one that the other
// does not follow shows. And who may share: the owner's switch, an editor by name who shares while it is on, and the
// one line such an editor has once it is off. (What an agent's question says of the link and of everyone is held with the operations:
// dev/oracles/api/ops-share-link-checks.ts, ops-admin-people-checks.ts.) Imported by auth-tools-laws.ts.

import * as Effect from "effect/Effect";
import { shareList } from "../../../client/common/share-list.ts";
import { KeyBox } from "../../../server/directory/api-keys.ts";
import { noShare } from "../../../server/directory/model.ts";
import { ROOT, server, signIn } from "../../../tests/helpers/app.ts";
import { disposeServer } from "../api/fixtures.ts";
import { defineOracle, differs, pass } from "../index.ts";

/** An element of the small page: what share-list.ts reads and writes of one. */
class El {
  className = "";
  textContent = "";
  innerHTML = "";
  value = "";
  title = "";
  hidden = false;
  checked = false;
  children: El[] = [];
  named = new Map<string, El>();
  listeners = new Map<string, ((e: unknown) => unknown)[]>();
  style = { setProperty() {} };
  dataset: Record<string, string> = {};
  constructor(readonly tag = "div") {}
  get classList() {
    const has = (c: string) => this.className.split(/\s+/).includes(c);
    const set = (c: string, on: boolean) => {
      this.className = [...this.className.split(/\s+/).filter((x) => x && x != c), ...(on ? [c] : [])].join(" ");
    };
    return {
      add: (c: string) => set(c, true),
      remove: (c: string) => set(c, false),
      toggle: (c: string, on = !has(c)) => set(c, on),
      contains: has,
    };
  }
  get elements() {
    return { namedItem: (n: string) => this.named.get(n) ?? null };
  }
  setAttribute() {}
  append(...nodes: El[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: El[]) {
    this.children = [...nodes];
  }
  remove() {}
  addEventListener(type: string, fn: (e: unknown) => unknown) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  /** A person's click or choice: each listener's answer, awaited. */
  async fire(type: string) {
    await Promise.all((this.listeners.get(type) ?? []).map((fn) => fn({ preventDefault() {} })));
  }
  focus() {}
  reset() {}
  /** The first element under this one that passes. */
  find(test: (e: El) => boolean): El | null {
    for (const c of this.children) {
      const found = test(c) ? c : c.find(test);
      if (found) return found;
    }
    return null;
  }
}

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
};

/**
 * Ada's document with its share link (editor) and a share with everyone on the server (editor), and Bob an editor by
 * name; the Share list of `me` (ada, or bob) on a small page, read once; the server behind it.
 */
async function page(me: "ada" | "bob" = "ada") {
  const g = globalThis as Record<string, unknown>;
  const had = { document: g.document, Option: g.Option, location: g.location, fetch: g.fetch, navigator: g.navigator };
  const s = server();
  const session = { ada: await signIn(s, "ada"), bob: await signIn(s, "bob") }[me];
  const doc = (await s.dir.add({ id: "docrow01", owner: "ada", title: "Plan", slug: "plan", created: 1000 })).doc;
  await s.platform.docs.create(doc, { "index.html": "<h1>Plan</h1>" }, "index.html", { expires: null });
  await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "/s", "editor"));
  await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "*", "editor"));
  await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "bob", "editor"));
  Object.assign(g, {
    document: { createElement: (tag: string) => new El(tag) },
    Option: class extends El {
      constructor(
        public text = "",
        value = ""
      ) {
        super("option");
        this.value = value;
      }
    },
    location: { search: "", origin: ROOT, pathname: "/ada/plan" },
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: (url: string, init: RequestInit) =>
      s.fetch(String(url), { ...init, headers: { ...(init.headers as object), Cookie: session.cookie, Origin: ROOT } }),
  });
  const [people, add, org, links, status] = [new El("ul"), new El("form"), new El("select"), new El(), new El("p")];
  // (The line for who may not share it; the owner's switch, in its label.)
  const [orgRow, locked, label] = [new El(), new El("p"), new El("label")];
  const editors = Object.assign(new El("input"), { closest: () => label });
  add.named.set("who", new El("input"));
  add.named.set("role", Object.assign(new El("select"), { value: "editor" }));
  const list = shareList({
    doc: () => doc.id,
    me: () => me,
    people: people as unknown as HTMLElement,
    add: add as unknown as HTMLFormElement,
    orgRow: orgRow as unknown as HTMLElement,
    org: org as unknown as HTMLSelectElement,
    orgName: new El("span") as unknown as HTMLElement,
    orgSays: new El("small") as unknown as HTMLElement,
    links: links as unknown as HTMLElement,
    status: status as unknown as HTMLElement,
    locked: locked as unknown as HTMLElement,
    editors: editors as unknown as HTMLInputElement,
    shown: () => true,
    look: { row: "", link: "share-row", role: "", remove: { className: "act", innerHTML: "×" } },
  });
  list.open();
  await list.read();
  return {
    s,
    doc,
    list,
    status,
    org,
    role: links.find((e) => e.tag == "select")!,
    box: links.find((e) => e.className == "link-box")!,
    confirmOff: links.find((e) => e.tag == "button" && e.textContent == "Confirm no access")!,
    /** A choice in a menu, as she makes it. */
    choose: (menu: El, role: string) => ((menu.value = role), menu.fire("change")),
    /** The line for who may not share it. */
    line: () => locked.textContent,
    /** The owner's switch, turned. */
    turn: (on: boolean) => ((editors.checked = on), editors.fire("change")),
    /**
     * What of the list a person sees: the form and the people, the organization's row, the link's row, the line for
     * who may not share it, the owner's switch (and whether it is on), and the status line.
     */
    sees: () => ({
      list: !add.hidden && !people.hidden,
      org: !orgRow.hidden,
      link: !links.children[0].hidden,
      locked: !locked.hidden,
      switch: label.hidden ? null : editors.checked,
      said: status.textContent,
    }),
    /** What the server has, and what the list shows. */
    async now() {
      return {
        link: await s.dir.role(doc.id, "/s"),
        everyone: await s.dir.role(doc.id, "*"),
        shows: { link: this.role.value, everyone: org.value },
      };
    },
    async end() {
      Object.assign(g, had);
      await disposeServer(s);
    },
  };
}
type Page = Awaited<ReturnType<typeof page>>;

/** A list that is behind: the link and the share with everyone were both turned off elsewhere; she lowers these here, all sent before an answer comes. */
const behind = (which: ("link" | "everyone")[]) => async (p: Page) => {
  await Effect.runPromise(p.s.dir.share({ login: "ada" }, p.doc.id, "/s", null));
  await Effect.runPromise(p.s.dir.share({ login: "ada" }, p.doc.id, "*", null));
  await Promise.all(which.map((w) => p.choose(w == "link" ? p.role : p.org, "viewer")));
  await settle();
  return p.now();
};
const OFF = { link: null, everyone: null, shows: { link: "none", everyone: "none" } };

/** Each case: what she does on the page, and what is so afterwards. */
const CASES = {
  // (Before: the server read a role for the link as "make it if there is none", and the list sent the role alone: a
  // link, or a share with everyone, that was turned off elsewhere was made again as she lowered it.)
  "behind-list-lowers-the-link": { run: behind(["link"]), after: OFF },
  "behind-list-lowers-everyone": { run: behind(["everyone"]), after: OFF },
  "behind-list-lowers-everyone-and-the-link": { run: behind(["everyone", "link"]), after: OFF },
  "behind-list-lowers-the-link-and-everyone": { run: behind(["link", "everyone"]), after: OFF },
  // (Before: the page got no link to show, the link's box was hidden with Confirm no access in it, and nothing on the
  // page could turn off a link that still opened.)
  "a-link-the-page-cannot-show-is-turned-off": {
    run: async (p: Page) => {
      const token = (await p.s.dir.links.token(p.doc.id))!;
      const other = await new KeyBox("another-key", "erga-share-links").seal(p.doc.id, token);
      await p.s.sql.run("UPDATE share_links SET iv = ?2, data = ?3 WHERE doc_id = ?1", p.doc.id, other.iv, other.data);
      await p.list.read();
      await p.choose(p.role, "none");
      await settle();
      const canConfirm = !p.box.hidden && !p.confirmOff.hidden;
      if (canConfirm) await p.confirmOff.fire("click");
      await settle();
      return {
        ...(await p.now()),
        said: p.status.textContent,
        canConfirm,
        opens: (await p.s.dir.openLink({ login: "bob" }, token)) != null,
      };
    },
    after: {
      link: null,
      everyone: "editor",
      shows: { link: "none", everyone: "editor" },
      said: "Link invalidated.",
      canConfirm: true,
      opens: false,
    },
  },
  // (Before: the menu showed No access, also after a read, while the link had its role until Confirm was pressed.)
  "no-access-not-confirmed-shows-the-links-role": {
    run: async (p: Page) => {
      await p.choose(p.role, "none");
      await settle();
      await p.list.read();
      return p.now();
    },
    after: { link: "editor", everyone: "editor", shows: { link: "editor", everyone: "editor" } },
  },
  // Who may share. The owner has the switch, and turning it off is saved.
  "the-owner-turns-editors-sharing-off": {
    run: async (p: Page) => {
      const before = p.sees();
      await p.turn(false);
      await settle();
      return { before, after: p.sees(), server: (await p.s.dir.get(p.doc.id))!.editorsShare };
    },
    after: {
      before: { list: true, org: true, link: true, locked: false, switch: true, said: "" },
      after: { list: true, org: true, link: true, locked: false, switch: false, said: "Owner only." },
      server: false,
    },
  },
  // An editor by name has the whole list while the owner lets editors share, and no switch; what they change is saved.
  "an-editor-by-name-shares-and-has-no-switch": {
    as: "bob",
    run: async (p: Page) => {
      const before = p.sees();
      await p.choose(p.org, "viewer");
      await settle();
      return { before, after: p.sees(), everyone: await p.s.dir.role(p.doc.id, "*") };
    },
    after: {
      before: { list: true, org: true, link: true, locked: false, switch: null, said: "" },
      after: { list: true, org: true, link: true, locked: false, switch: null, said: "" },
      everyone: "viewer",
    },
  },
  // Once the owner turns it off, the editor's list is one line.
  "an-editor-reads-only-the-line-once-it-is-off": {
    as: "bob",
    run: async (p: Page) => {
      await Effect.runPromise(p.s.dir.setEditorsShare({ login: "ada" }, p.doc, false));
      await p.list.read();
      return { ...p.sees(), line: p.line() };
    },
    after: { list: false, org: false, link: false, locked: true, switch: null, said: "", line: noShare({ editorsShare: false }) },
  },
  // An editor by the share with everyone alone (Bob is a commenter by name) reads the line, which says who shares it.
  "an-editor-by-everyones-share-reads-who-shares": {
    as: "bob",
    run: async (p: Page) => {
      await Effect.runPromise(p.s.dir.share({ login: "ada" }, p.doc.id, "bob", "commenter"));
      await p.list.read();
      return { ...p.sees(), line: p.line() };
    },
    after: {
      list: false,
      org: false,
      link: false,
      locked: true,
      switch: null,
      said: "",
      line: noShare({ editorsShare: true }),
    },
  },
  // Turned off while the editor's list is open: their change is refused, the line says why, nothing changed on the
  // server, and the list is the one line.
  "an-editors-change-after-it-went-off-is-refused": {
    as: "bob",
    run: async (p: Page) => {
      await Effect.runPromise(p.s.dir.setEditorsShare({ login: "ada" }, p.doc, false));
      await p.choose(p.org, "viewer");
      await settle();
      return { sees: p.sees(), everyone: await p.s.dir.role(p.doc.id, "*") };
    },
    after: {
      sees: { list: false, org: false, link: false, locked: true, switch: null, said: noShare({ editorsShare: false }) },
      everyone: "editor",
    },
  },
} as const;
type Case = keyof typeof CASES;

defineOracle<{ name: Case }, { name: Case }, unknown>({
  id: "client.share-list.with-server",
  owns: ["client/common/share-list.ts"],
  law: {
    id: "share-list-and-server-agree",
    statement:
      "With the real server behind the Share list: the owner has the switch that lets editors share, and turning it is saved; an editor by name has the whole list and no switch while it is on, and one line in the list's place once it is off, also when it goes off under an open list (the change is refused, said, and changes nothing); a list that is behind makes no share again that was turned off elsewhere, the link's or everyone's, alone or both in one moment, and shows both as off afterwards; a link that the page cannot show can still be turned off there, and then opens for nobody; and No access that is not confirmed leaves the link its role, which the menu shows.",
    authority: "client/common/share-list.ts",
  },
  histories: { fixed: (Object.keys(CASES) as Case[]).map((name) => ({ name, history: { name } })) },
  model: (h) => CASES[h.name].after,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const c = CASES[h.name];
        const p = await page("as" in c ? c.as : "ada");
        try {
          observe("after", await CASES[h.name].run(p));
        } finally {
          await p.end();
        }
      },
    },
  ],
  check: (_h, trace, expected) =>
    differs("share-list-and-server-agree", "after", trace.find((o) => o.checkpoint == "after")?.value, expected) ?? pass,
});
