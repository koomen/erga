// The share list's rows for the link and for anyone, with the real server behind them (client/common/share-list.ts over
// share_document and the directory): the cases of the cross-review of 2026-12-10, where a list and a server that were
// each right alone gave more together than either allows. share-list-access-protocol.ts holds the same rows over a
// server of its own making; here the list's requests go to the tests' server, so a change of the one that the other
// does not follow shows. (What an agent's question says of the link and of anyone is held with the operations:
// dev/oracles/api/ops-share-link-checks.ts, ops-admin-people-checks.ts.) Imported by client-auth-tools.oracle.test.ts.

import { shareList } from "../../../client/common/share-list.ts";
import { KeyBox } from "../../../server/directory/api-keys.ts";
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

/** Ada's document with its share link (editor) and a share with anyone (editor); her Share list on a small page, read once; the server behind it. */
async function page() {
  const g = globalThis as Record<string, unknown>;
  const had = { document: g.document, Option: g.Option, location: g.location, fetch: g.fetch, navigator: g.navigator };
  const s = server();
  const ada = await signIn(s, "ada");
  const doc = (await s.dir.add({ id: "docrow01", owner: "ada", title: "Plan", slug: "plan", created: 1000 })).doc;
  await s.platform.docs.create(doc, { "index.html": "<h1>Plan</h1>" }, "index.html", { expires: null });
  await s.dir.share({ login: "ada" }, doc.id, "/s", "editor");
  await s.dir.share({ login: "ada" }, doc.id, "*", "editor");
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
      s.fetch(String(url), { ...init, headers: { ...(init.headers as object), Cookie: ada.cookie, Origin: ROOT } }),
  });
  const [people, add, anyone, links, status] = [new El("ul"), new El("form"), new El("select"), new El(), new El("p")];
  add.named.set("who", new El("input"));
  add.named.set("role", Object.assign(new El("select"), { value: "editor" }));
  const list = shareList({
    doc: () => doc.id,
    me: () => "ada",
    people: people as unknown as HTMLElement,
    add: add as unknown as HTMLFormElement,
    anyone: anyone as unknown as HTMLSelectElement,
    anyoneSays: new El("small") as unknown as HTMLElement,
    links: links as unknown as HTMLElement,
    status: status as unknown as HTMLElement,
    shown: () => true,
    look: { row: "", link: "anyone", role: "", remove: { className: "act", innerHTML: "×" } },
    link() {},
  });
  list.open();
  await list.read();
  return {
    s,
    doc,
    list,
    status,
    anyone,
    role: links.find((e) => e.tag == "select")!,
    box: links.find((e) => e.className == "link-box")!,
    confirmOff: links.find((e) => e.tag == "button" && e.textContent == "Confirm no access")!,
    /** A choice in a menu, as she makes it. */
    choose: (menu: El, role: string) => ((menu.value = role), menu.fire("change")),
    /** What the server has, and what the list shows. */
    async now() {
      return {
        link: await s.dir.role(doc.id, "/s"),
        anyone: await s.dir.role(doc.id, "*"),
        shows: { link: this.role.value, anyone: anyone.value },
      };
    },
    async end() {
      Object.assign(g, had);
      await disposeServer(s);
    },
  };
}
type Page = Awaited<ReturnType<typeof page>>;

/** A list that is behind: the link and the share with anyone were both turned off elsewhere; she lowers these here, all sent before an answer comes. */
const behind = (which: ("link" | "anyone")[]) => async (p: Page) => {
  await p.s.dir.share({ login: "ada" }, p.doc.id, "/s", null);
  await p.s.dir.share({ login: "ada" }, p.doc.id, "*", null);
  await Promise.all(which.map((w) => p.choose(w == "link" ? p.role : p.anyone, "viewer")));
  await settle();
  return p.now();
};
const OFF = { link: null, anyone: null, shows: { link: "none", anyone: "none" } };

/** Each case: what she does on the page, and what is so afterwards. */
const CASES = {
  // (Before: the server read a role for the link as "make it if there is none", and the list sent the role alone: a
  // link, or a share with anyone, that was turned off elsewhere was made again as she lowered it.)
  "behind-list-lowers-the-link": { run: behind(["link"]), after: OFF },
  "behind-list-lowers-anyone": { run: behind(["anyone"]), after: OFF },
  "behind-list-lowers-anyone-and-the-link": { run: behind(["anyone", "link"]), after: OFF },
  "behind-list-lowers-the-link-and-anyone": { run: behind(["link", "anyone"]), after: OFF },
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
      anyone: "editor",
      shows: { link: "none", anyone: "editor" },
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
    after: { link: "editor", anyone: "editor", shows: { link: "editor", anyone: "editor" } },
  },
} as const;
type Case = keyof typeof CASES;

defineOracle<{ name: Case }, { name: Case }, unknown>({
  id: "client.share-list.with-server",
  owns: ["client/common/share-list.ts"],
  law: {
    id: "share-list-and-server-agree",
    statement:
      "With the real server behind the Share list: a list that is behind makes no share again that was turned off elsewhere, the link's or anyone's, alone or both in one moment, and shows both as off afterwards; a link that the page cannot show can still be turned off there, and then opens for nobody; and No access that is not confirmed leaves the link its role, which the menu shows.",
    authority: "client/common/share-list.ts",
  },
  histories: { fixed: (Object.keys(CASES) as Case[]).map((name) => ({ name, history: { name } })) },
  model: (h) => CASES[h.name].after,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const p = await page();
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
