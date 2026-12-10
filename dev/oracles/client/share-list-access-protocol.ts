// Oracle for client/common/share-list.ts (`client.share-list.optimistic-and-doc-switch`): optimistic edits, rollback
// on refusal, concurrent-save re-read, lsAtMount dedup, safeAvatar/DOM badges, the organization's row (there where the
// server has an organization, whatever it says of links, by its name), and a cache that one
// document's list never writes over another's, a share by email that waits for a first sign-in, and the server's offer
// to add someone who can't sign in. It holds the fix of that cache.
// Imported by dev/oracles/client/auth-tools-laws.ts.
//
// Survivors: 179 of the 193 faults that gaps.ts plants in share-list.ts are caught, and 5 more hang the run.
//   - `notUsers ?? []` (1): a Set made from nothing is empty too.
//   - `before.permissions ?? []` (1): no history changes a share after an answer that has no list.
//   - `at <= 0` (1): differs only for a change to the first row; in the histories that is the owner's, which has
//     no menu.
//   - `role != "none"` in the wait's line (2): the answer to a removal has no row for that address, so the line is
//     empty either way.
//   - `return false` as undefined (2): callers only ask whether it is true.
//   - `again` not reset, or set without a change on its way (2): one read more or one read later; the list ends
//     the same.
//   - `link ?? ""` (2): without a link its box is hidden, and an element's text set to null is "" too.
//   - `return tell(url)` as undefined (1): the listener's answer is not read; the call stays.
//   - `change.from ? { from_role } : {}` as always (1): an undefined field is not in the request's JSON.
//   - `before && drawn` as `||` (1): the list draws whenever it has an answer, so the two are there together.
// The share link's lines added after the review of 2026-12-10: 219 of 234 planted faults caught, 3 hang; after the
// cross-review (from_role, the box, the ask): 190 of 202, 1 hangs.

import { Schema } from "effect";
import { shareList } from "../../../client/common/share-list.ts";
import { lsAtMount } from "../../../client/common/tools.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

async function flushMicro(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

class MiniEl {
  tag: string;
  id = "";
  className = "";
  textContent = "";
  innerHTML = "";
  value = "";
  type = "";
  name = "";
  title = "";
  src = "";
  alt = "";
  draggable = true;
  referrerPolicy = "";
  disabled = false;
  hidden = false;
  offsetWidth = 84;
  dataset: Record<string, string | undefined> = {};
  attrs = new Map<string, string>();
  styles = new Map<string, string>();
  style: Record<string, unknown>;
  children: MiniEl[] = [];
  parent: MiniEl | null = null;
  listeners = new Map<string, ((e: unknown) => void)[]>();
  focused = 0;
  resets = 0;
  elementsMap = new Map<string, MiniEl>();

  constructor(tag: string) {
    this.tag = tag.toLowerCase();
    this.style = {
      minWidth: "",
      setProperty: (k: string, v: string) => this.styles.set(k, v),
    };
  }
  get classList() {
    const set = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const save = (s: Set<string>) => {
      this.className = [...s].join(" ");
    };
    return {
      add: (c: string) => {
        const s = set();
        s.add(c);
        save(s);
      },
      remove: (c: string) => {
        const s = set();
        s.delete(c);
        save(s);
      },
      toggle: (c: string, force?: boolean) => {
        const s = set();
        const on = force === undefined ? !s.has(c) : force;
        if (on) s.add(c);
        else s.delete(c);
        save(s);
        return on;
      },
      contains: (c: string) => set().has(c),
    };
  }
  get elements() {
    return { namedItem: (name: string) => this.elementsMap.get(name) ?? null };
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  matches(sel: string) {
    return sel
      .split(",")
      .map((s) => s.trim())
      .some((s) => (s.startsWith(".") ? this.classList.contains(s.slice(1)) : this.tag == s));
  }
  append(...nodes: MiniEl[]) {
    for (const n of nodes) {
      n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: MiniEl[]) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c != this);
    this.parent = null;
  }
  addEventListener(t: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(t) ?? [];
    arr.push(fn);
    this.listeners.set(t, arr);
  }
  emit(t: string, e: Record<string, unknown> = {}) {
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn({ preventDefault() {}, ...e });
  }
  focus() {
    this.focused++;
  }
  reset() {
    this.resets++;
  }
}

class MiniOption extends MiniEl {
  text: string;
  defaultSelected: boolean;
  selected: boolean;
  constructor(text = "", value = "", defaultSelected = false, selected = false) {
    super("option");
    this.text = text;
    this.value = value;
    this.defaultSelected = defaultSelected;
    this.selected = selected;
  }
}

// ============================================================================
// Law 1: client/common/share-list.ts (optimistic edits, rollback, doc-switch)
// ============================================================================

const ShareScenarioSchema = Schema.Literals([
  "renderAndOptimistic",
  "concurrencyAndRollback",
  "emailShareAndAdminOffer",
  "docSwitchStaleIsolation",
  "shareLink",
]);
type ShareScenario = typeof ShareScenarioSchema.Type;
let shareSeq = 0;

function makeShareHarness(initialDoc: string) {
  const people = new MiniEl("ul");
  const add = new MiniEl("form");
  const who = new MiniEl("input");
  who.name = "who";
  const roleSel = new MiniEl("select");
  roleSel.name = "role";
  roleSel.value = "editor";
  add.elementsMap.set("who", who);
  add.elementsMap.set("role", roleSel);
  const orgRow = new MiniEl("div");
  const org = new MiniEl("select");
  // (Its menu, as the pages' markup has it.)
  for (const v of ["none", "viewer", "commenter", "editor"]) org.append(new MiniOption(v, v));
  const orgName = new MiniEl("span");
  const orgSays = new MiniEl("small");
  const links = new MiniEl("div");
  const status = new MiniEl("div");
  // (The line for who may not share it, and the owner's switch in its label.)
  const locked = new MiniEl("p");
  const editors = Object.assign(new MiniEl("input"), { closest: () => new MiniEl("label") });
  let currentDoc = initialDoc;
  let isShown = true;

  const origDoc = globalThis.document;
  const origOpt = globalThis.Option;
  const origLoc = globalThis.location;
  const origFetch = globalThis.fetch;

  (globalThis as Record<string, unknown>).document = { createElement: (tag: string) => new MiniEl(tag) };
  (globalThis as Record<string, unknown>).Option = MiniOption;
  (globalThis as Record<string, unknown>).location = { search: "", origin: "https://app.example.com", pathname: `/d/${initialDoc}` };

  return {
    people,
    add,
    who,
    roleSel,
    orgRow,
    org,
    orgName,
    orgSays,
    /** The organization's row as a person sees it: whether it is there, its name, its menu's role, and its line. */
    orgSeen: () => [!orgRow.hidden, orgName.textContent, org.value, orgSays.textContent],
    /** The roles its menu lets a person choose now. */
    orgMenu: () => org.children.filter((c) => !c.disabled && !c.hidden).map((c) => c.value),
    links,
    status,
    setDoc: (d: string) => {
      currentDoc = d;
    },
    setShown: (v: boolean) => {
      isShown = v;
    },
    mount(color?: (login: string) => string) {
      return shareList({
        doc: () => currentDoc,
        me: () => "alice",
        people: people as unknown as HTMLElement,
        add: add as unknown as HTMLFormElement,
        orgRow: orgRow as unknown as HTMLElement,
        org: org as unknown as HTMLSelectElement,
        orgName: orgName as unknown as HTMLElement,
        orgSays: orgSays as unknown as HTMLElement,
        links: links as unknown as HTMLElement,
        status: status as unknown as HTMLElement,
        locked: locked as unknown as HTMLElement,
        editors: editors as unknown as HTMLInputElement,
        shown: () => isShown,
        look: {
          row: "share-row",
          link: "link-row",
          role: "role-sel",
          remove: { className: "rm", innerHTML: "×" },
          ...(color ? { color } : {}),
        },
      });
    },
    restore() {
      (globalThis as Record<string, unknown>).document = origDoc;
      (globalThis as Record<string, unknown>).Option = origOpt;
      (globalThis as Record<string, unknown>).location = origLoc;
      globalThis.fetch = origFetch;
    },
  };
}

async function runShareScenario(scenario: ShareScenario): Promise<string[]> {
  const bad: string[] = [];
  const docId = `doc-s-${++shareSeq}`;
  const h = makeShareHarness(docId);
  try {
    if (scenario == "renderAndOptimistic") {
      const calls: { path: string; body: Record<string, unknown> }[] = [];
      let nextShareResp: Record<string, unknown> = {
        permissions: [
          { login: "alice", role: "owner", granted: null },
          { login: "bob", role: "viewer", granted: null },
          { login: "carol", role: "editor", granted: null },
          { login: "*", role: "viewer", granted: null },
        ],
        notUsers: ["carol"],
        avatars: { alice: "https://avatars.githubusercontent.com/u/42?s=64", bob: "https://cdn.example.com/evil.png" },
        publicSharing: true,
        organization: { name: "example.com" },
      };
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        calls.push({ path: String(url), body });
        return Response.json({ ok: true, result: String(url).includes("/api/tools/ls") ? { access: nextShareResp } : nextShareResp });
      }) as typeof fetch;

      const list = h.mount((login) => `color-${login}`);
      list.open();
      checkEq(
        bad,
        "open-uncached-loading",
        [h.status.textContent, h.status.classList.contains("error"), h.add.resets, h.who.focused],
        ["Loading…", false, 1, 1]
      );
      // (Until an answer says whether the server has an organization, its row is not there.)
      checkEq(bad, "org-row-waits-for-an-answer", h.orgRow.hidden, true);

      // First read shares lsAtMount (1 fetch); second read calls runTool("ls") directly
      const mountP = lsAtMount(docId);
      const readOk = await list.read();
      await mountP;
      checkEq(bad, "first-read-uses-lsAtMount", [readOk, calls.length, calls[0]?.path], [true, 1, "/api/tools/ls"]);
      await list.read();
      checkEq(bad, "second-read-calls-ls-directly", [calls.length, calls[1]?.path], [2, "/api/tools/ls"]);
      checkEq(bad, "loading-cleared-after-read", h.status.textContent, "");
      checkEq(bad, "wildcard-sets-org-not-row", [h.org.value, h.people.children.length], ["viewer", 3]);
      checkEq(bad, "org-row-by-its-name", h.orgSeen(), [
        true,
        "Everyone in example.com",
        "viewer",
        "Everyone who can sign in to this server can view, at the document's address",
      ]);

      const [aliceRow, bobRow, carolRow] = h.people.children;
      const aliceFace = aliceRow.children[0];
      const aliceImg = aliceFace.children[0];
      checkEq(
        bad,
        "alice-dom-and-avatar",
        [
          aliceRow.tag,
          aliceRow.className,
          aliceFace.tag,
          aliceFace.className,
          aliceFace.attrs.get("aria-hidden"),
          aliceFace.styles.get("--c"),
          aliceImg?.tag,
          aliceImg?.src,
          aliceImg?.draggable,
          aliceImg?.referrerPolicy,
          aliceRow.children[1].tag,
          aliceRow.children[1].className,
          aliceRow.children[1].children.map((c) => [c.tag, c.textContent]),
          aliceRow.children[2].tag,
          aliceRow.children[2].className,
          aliceRow.children[2].textContent,
        ],
        [
          "li",
          "share-row",
          "span",
          "face",
          "true",
          "color-alice",
          "img",
          "https://avatars.githubusercontent.com/u/42?s=64",
          false,
          "no-referrer",
          "span",
          "who",
          [["small", "you"]],
          "span",
          "fixed",
          "Owner",
        ]
      );
      aliceImg.emit("error");
      checkEq(bad, "avatar-error-removes-img", aliceFace.children.length, 0);
      const bobSel = bobRow.children[2];
      const bobRm = bobRow.children[3];
      const carolBadge = carolRow.children[1].children[0];
      checkEq(
        bad,
        "bob-and-carol-dom",
        [
          bobRow.children[0].children.length,
          bobRow.children[1].children.length,
          bobSel.tag,
          bobSel.attrs.get("aria-label"),
          bobSel.children.map((o) => [(o as MiniOption).value, (o as MiniOption).defaultSelected, (o as MiniOption).selected]),
          bobRm.tag,
          bobRm.type,
          bobRm.attrs.get("aria-label"),
          carolBadge?.tag,
          carolBadge?.className,
          carolBadge?.textContent,
          carolBadge?.title,
        ],
        [
          0,
          0,
          "select",
          "Role for bob",
          [
            ["editor", false, false],
            ["commenter", false, false],
            ["viewer", false, true],
          ],
          "button",
          "button",
          "Stop sharing with bob",
          "small",
          "pending",
          "can't sign in yet",
          "Not a user of this server: an admin can add them",
        ]
      );
      // In the menu each role's words name what that role may do, and no other's: who picks "view" gives viewing.
      checkEq(
        bad,
        "role-menu-words-name-the-role",
        bobSel.children.map((o) => [
          (o as MiniOption).value,
          ...[/edit/i, /comment/i, /view/i].map((re) => re.test((o as MiniOption).text)),
        ]),
        [
          ["editor", true, false, false],
          ["commenter", false, true, false],
          ["viewer", false, false, true],
        ]
      );

      // Submit form strips leading @ and trims; empty / "@" does not call server
      const callsBefore = calls.length;
      h.who.value = "  @  ";
      h.add.emit("submit");
      await flushMicro();
      checkEq(bad, "empty-at-submit-ignored", calls.length, callsBefore);

      nextShareResp = {
        permissions: [
          { login: "alice", role: "owner", granted: null },
          { login: "bob", role: "viewer", granted: null },
          { login: "carol", role: "editor", granted: null },
          { login: "dave", role: "commenter", granted: null },
        ],
        publicSharing: false,
        organization: { name: null },
      };
      h.who.value = "  @dave  ";
      h.roleSel.value = "commenter";
      h.add.emit("submit");
      checkEq(
        bad,
        "optimistic-add-at-end",
        h.people.children.map((r) => r.children[1].textContent),
        ["alice", "bob", "carol", "dave"]
      );
      await flushMicro();
      checkEq(
        bad,
        "submit-strips-at-and-clears-input",
        [calls.at(-1)?.path, calls.at(-1)?.body, h.who.value, h.org.value],
        ["/api/tools/share_document", { document: docId, login: "dave", role: "commenter" }, "", "none"]
      );
      // Link sharing off, and an organization with no name: its row stays, by the server's.
      checkEq(bad, "org-row-with-link-sharing-off", h.orgSeen(), [true, "Everyone on this server", "none", "Off"]);

      // Role select change updates bob IN PLACE (index 1)
      const bobSelect = h.people.children[1].children[2];
      bobSelect.value = "editor";
      bobSelect.emit("change");
      checkEq(
        bad,
        "optimistic-role-keeps-index",
        h.people.children.map((r) => r.children[1].textContent),
        ["alice", "bob", "carol", "dave"]
      );
      await flushMicro();
      checkEq(bad, "role-change-sends-tool", calls.at(-1)?.body, { document: docId, login: "bob", role: "editor" });

      // Remove button removes bob optimistically immediately
      const bobRemove = h.people.children[1].children[3];
      bobRemove.emit("click");
      checkEq(
        bad,
        "optimistic-remove-drops-row",
        h.people.children.map((r) => r.children[1].textContent),
        ["alice", "carol", "dave"]
      );
      await flushMicro();
      checkEq(bad, "remove-sends-none", calls.at(-1)?.body, { document: docId, login: "bob", role: "none" });

      h.org.value = "commenter";
      h.org.emit("change");
      // (It shows at once, before the server answers.)
      checkEq(bad, "org-change-shows-at-once", h.orgSeen(), [
        true,
        "Everyone on this server",
        "commenter",
        "Everyone who can sign in to this server can comment, at the document's address",
      ]);
      await flushMicro();
      checkEq(bad, "org-sends-star", calls.at(-1)?.body, { document: docId, login: "*", role: "commenter", from_role: "none" });
      checkEq(bad, "org-menu-has-every-role", h.orgMenu(), ["none", "viewer", "commenter", "editor"]);
      // The server lets anyone sign in now: it has no organization. The share with everyone that was made before is
      // kept, and counts again when sign-in is restricted: its row says so, and lets its owner take it away, no more.
      const people = nextShareResp.permissions as object[];
      nextShareResp = {
        ...nextShareResp,
        permissions: [...people, { login: "*", role: "commenter", granted: null }],
        publicSharing: true,
        organization: null,
      };
      await list.read();
      checkEq(bad, "no-organization-kept-share-shows", h.orgSeen(), [
        true,
        "Everyone on this server",
        "commenter",
        "Not in use while anyone can sign in. It counts again when sign-in is restricted.",
      ]);
      checkEq(bad, "kept-share-menu-only-takes-it-away", h.orgMenu(), ["none", "commenter"]);
      // With no such share there is no row, while users share by link.
      nextShareResp = { ...nextShareResp, permissions: people };
      h.org.value = "none";
      h.org.emit("change");
      await flushMicro();
      checkEq(bad, "kept-share-taken-away", calls.at(-1)?.body, { document: docId, login: "*", role: "none", from_role: "commenter" });
      await list.read();
      checkEq(bad, "no-organization-no-row", [h.orgRow.hidden, h.people.children.length], [true, 4]);
      nextShareResp = { ...nextShareResp, organization: { name: null } };
      await list.read();
      checkEq(bad, "organization-again-row-again", [h.orgRow.hidden, h.orgMenu()], [false, ["none", "viewer", "commenter", "editor"]]);

      list.open();
      checkEq(bad, "reopen-uses-cache", [h.status.textContent, h.people.children.length], ["", 4]);
      return bad;
    }

    if (scenario == "concurrencyAndRollback") {
      const resolvers: ((r: Response) => void)[] = [];
      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        })) as unknown as typeof fetch;

      const list = h.mount();
      const pFailRead = list.read();
      resolvers.shift()!(Response.json({ ok: false, error: "Forbidden" }, { status: 403 }));
      checkEq(
        bad,
        "failed-read-returns-false-and-tells",
        [await pFailRead, h.status.textContent, h.status.classList.contains("error")],
        [false, "Forbidden", true]
      );

      // Submit while uncached shows "Saving…" immediately
      h.who.value = "first-add";
      h.add.emit("submit");
      checkEq(bad, "uncached-change-shows-saving", h.status.textContent, "Saving…");
      resolvers.shift()!(Response.json({ ok: false, error: "Denied" }, { status: 403 }));
      await flushMicro();
      checkEq(
        bad,
        "refused-submit-keeps-input-and-error-without-offer",
        [h.who.value, h.status.textContent, h.status.children.length],
        ["first-add", "Denied", 0]
      );
      // A refusal reads the list again (the server may have changed since): it draws, and the status keeps why.
      checkEq(bad, "refused-change-reads-again", resolvers.length, 1);
      resolvers.shift()!(
        Response.json({
          ok: true,
          result: { access: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing: true } },
        })
      );
      await flushMicro();
      checkEq(bad, "reread-keeps-why", h.status.textContent, "Denied");

      const pRead = list.read();
      resolvers.shift()!(
        Response.json({
          ok: true,
          result: { access: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing: true } },
        })
      );
      await pRead;
      checkEq(bad, "initial-rows-1", h.people.children.length, 1);
      // Non-LOADING status text is preserved across a normal read
      list.tell("Keep note");
      const pReadKeep = list.read();
      resolvers.shift()!(
        Response.json({
          ok: true,
          result: { access: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing: true } },
        })
      );
      await pReadKeep;
      checkEq(bad, "non-loading-status-preserved", h.status.textContent, "Keep note");

      // Failed read while cache exists does NOT clobber status
      const pFailCached = list.read();
      resolvers.shift()!(Response.json({ ok: false, error: "Temporary" }, { status: 503 }));
      checkEq(bad, "failed-cached-read-keeps-status", [await pFailCached, h.status.textContent], [false, "Keep note"]);

      h.who.value = "eve";
      h.roleSel.value = "editor";
      h.add.emit("submit");
      checkEq(bad, "optimistic-add-visible-and-status-cleared", [h.people.children.length, h.status.textContent], [2, ""]);

      const pOverlapRead = list.read();
      const saveResolver = resolvers.shift()!;
      const overlapReadResolver = resolvers.shift()!;
      overlapReadResolver(
        Response.json({
          ok: true,
          result: { access: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing: true } },
        })
      );
      const overlapOk = await pOverlapRead;
      checkEq(
        bad,
        "stale-read-during-save-dropped-without-immediate-reread",
        [overlapOk, h.people.children.length, resolvers.length],
        [true, 2, 0]
      );

      saveResolver(Response.json({ ok: false, error: "No such user" }, { status: 400 }));
      await flushMicro();
      checkEq(
        bad,
        "refused-save-rolls-back-keeps-who-and-reruns-again",
        [h.people.children.length, h.who.value, h.status.textContent, h.status.classList.contains("error"), resolvers.length],
        [1, "eve", "No such user", true, 1]
      );
      resolvers.shift()!(
        Response.json({
          ok: true,
          result: { access: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing: true } },
        })
      );
      await flushMicro();

      // Hidden read stores cache without drawing, and hidden failed read on uncached doc does not set status
      h.setShown(false);
      const pHidden = list.read();
      resolvers.pop()!(
        Response.json({
          ok: true,
          result: {
            access: {
              permissions: [
                { login: "alice", role: "owner", granted: null },
                { login: "zoe", role: "viewer", granted: null },
              ],
              publicSharing: true,
            },
          },
        })
      );
      await pHidden;
      checkEq(bad, "hidden-read-does-not-draw", h.people.children.length, 1);
      h.setDoc(`${docId}-hidden-err`);
      list.tell("Still quiet");
      const pHiddenErr = list.read();
      resolvers.pop()!(Response.json({ ok: false, error: "Hidden boom" }, { status: 500 }));
      checkEq(bad, "hidden-err-does-not-tell", [await pHiddenErr, h.status.textContent], [false, "Still quiet"]);
      h.setDoc(docId);
      h.setShown(true);
      list.open();
      checkEq(bad, "open-draws-cached-hidden-read", h.people.children.length, 2);
      return bad;
    }

    if (scenario == "emailShareAndAdminOffer") {
      const calls: Record<string, unknown>[] = [];
      const replies: Response[] = [];
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        calls.push(JSON.parse(String(init?.body ?? "{}")));
        return replies.shift()!;
      }) as typeof fetch;
      const owner = { login: "alice", role: "owner", granted: null };
      const dana = { login: "dana@example.com", role: "viewer", granted: null };
      const bob = { login: "bob", role: "viewer", granted: null };
      const shared = (...permissions: unknown[]) => Response.json({ ok: true, result: { permissions, publicSharing: false } });
      const rows = () => h.people.children.map((li) => [li.children[1].textContent, ...li.children[1].children.map((c) => c.textContent)]);

      const list = h.mount();
      replies.push(Response.json({ ok: true, result: { access: { permissions: [owner], publicSharing: false } } }));
      await list.read();

      // A share by email is not drawn before the server answers whose address it is. Nobody has it yet: the row waits.
      h.who.value = "Dana@Example.com";
      h.roleSel.value = "viewer";
      replies.push(shared(owner, dana));
      h.add.emit("submit");
      checkEq(bad, "email-share-not-drawn-before-answer", rows(), [["alice", "you"]]);
      await flushMicro();
      checkEq(
        bad,
        "email-share-waits-for-first-sign-in",
        [
          calls.at(-1),
          rows(),
          h.people.children[1]?.children[1].children.map((c) => [c.tag, c.title]),
          h.status.textContent,
          h.status.classList.contains("error"),
          h.who.value,
        ],
        [
          { document: docId, login: "Dana@Example.com", role: "viewer" },
          [
            ["alice", "you"],
            ["dana@example.com", "waiting"],
          ],
          [["small", "Hasn't signed in yet: they'll see it when they first sign in"]],
          "dana@example.com hasn't signed in yet: they'll see it when they first sign in.",
          false,
          "",
        ]
      );

      // An address that an account has shows as that account: no wait.
      h.who.value = "bob@example.com";
      replies.push(shared(owner, dana, bob));
      h.add.emit("submit");
      await flushMicro();
      checkEq(
        bad,
        "email-of-an-account-shows-its-username",
        [rows(), h.status.textContent],
        [[["alice", "you"], ["dana@example.com", "waiting"], ["bob"]], ""]
      );

      // Someone who can't sign in: the list is as before, the server's reason shows, and its offer is a button that
      // sends the same share with add_user. The box empties only when that goes through.
      h.who.value = "eve";
      replies.push(Response.json({ ok: false, error: "eve can't sign in to this server.", offer: "Add eve as a user" }, { status: 400 }));
      h.add.emit("submit");
      checkEq(
        bad,
        "new-person-shows-last-at-once",
        rows().map((r) => r[0]),
        ["alice", "dana@example.com", "bob", "eve"]
      );
      await flushMicro();
      const offer = h.status.children.at(-1);
      checkEq(
        bad,
        "refusal-with-offer-shows-button",
        [
          rows().length,
          h.status.textContent,
          h.status.classList.contains("error"),
          h.who.value,
          offer?.tag,
          offer?.type,
          offer?.className,
          offer?.textContent,
          offer?.attrs.has("aria-label"),
        ],
        [3, "eve can't sign in to this server.", true, "eve", "button", "button", "text-btn offer", "Add eve as a user", false]
      );
      replies.push(shared(owner, dana, bob, { login: "eve", role: "viewer", granted: null }));
      offer?.emit("click");
      await flushMicro();
      checkEq(
        bad,
        "offer-shares-with-add-user-and-empties-box",
        [calls.at(-1), rows().length, h.status.textContent, h.status.classList.contains("error"), h.who.value],
        [{ document: docId, login: "eve", role: "viewer", add_user: true }, 4, "", false, ""]
      );
      return bad;
    }

    // docSwitchStaleIsolation (regression law for share-list.ts stale doc-switch cache clobbering)
    const resolvers: ((r: Response) => void)[] = [];
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      })) as unknown as typeof fetch;

    const list = h.mount();
    const docA = `${docId}-a`;
    const docB = `${docId}-b`;
    const respB = {
      permissions: [
        { login: "alice", role: "owner", granted: null },
        { login: "doc-b-user", role: "editor", granted: null },
      ],
      publicSharing: true,
    };

    // 1. Slow read() for docA settles AFTER docB is loaded -> must NOT clobber docB's cache
    h.setDoc(docA);
    const pReadA = list.read();
    h.setDoc(docB);
    const pReadB = list.read();
    const resA = resolvers.shift()!;
    const resB = resolvers.shift()!;
    resB(Response.json({ ok: true, result: { access: respB } }));
    await pReadB;
    resA(
      Response.json({
        ok: true,
        result: { access: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing: false } },
      })
    );
    const readAOk = await pReadA;
    checkEq(bad, "stale-doc-a-read-returns-true", readAOk, true);
    list.open();
    checkEq(
      bad,
      "stale-doc-a-read-must-not-clobber-doc-b-cache",
      [h.status.textContent, h.people.children.map((li) => li.children[1].textContent)],
      ["", ["alice", "doc-b-user"]]
    );

    // 1b. Failed change on docA after switching to docB must NOT clobber docB's status
    h.setDoc(docA);
    h.who.value = "err-a";
    h.add.emit("submit");
    const errChangeA = resolvers.shift()!;
    h.setDoc(docB);
    list.tell("docB ok");
    errChangeA(Response.json({ ok: false, error: "Doc A error" }, { status: 400 }));
    await flushMicro();
    checkEq(bad, "stale-doc-a-change-error-ignored", [h.status.textContent, h.who.value], ["docB ok", "err-a"]);

    // 2. Slow change() on docA settles AFTER switching back to warm docB -> must NOT clobber docB's cache
    h.setDoc(docA);
    h.who.value = "late-a";
    h.add.emit("submit");
    const changeA = resolvers.shift()!;
    h.setDoc(docB);
    const pReadB2 = list.read();
    const readB2 = resolvers.shift()!;
    changeA(Response.json({ ok: true, result: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing: true } }));
    await flushMicro();
    readB2(Response.json({ ok: true, result: { access: respB } }));
    await pReadB2;
    for (let step = 0; step < 3 && resolvers.length; step++) {
      resolvers.shift()!(Response.json({ ok: true, result: { access: respB } }));
      await flushMicro();
    }
    if (resolvers.length) bad.push(`runaway-rereads:${resolvers.length}`);

    h.setDoc(docA);
    h.who.value = "late-a-2";
    h.add.emit("submit");
    const changeA2 = resolvers.shift()!;
    h.setDoc(docB);
    changeA2(
      Response.json({ ok: true, result: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing: false } })
    );
    await flushMicro();
    list.open();
    checkEq(
      bad,
      "stale-doc-a-change-must-not-clobber-doc-b-cache",
      [h.status.textContent, h.people.children.map((li) => li.children[1].textContent)],
      ["", ["alice", "doc-b-user"]]
    );
    return bad;
  } finally {
    h.restore();
  }
}

/**
 * The share link ("/s"), its own row under the people: its role from the list, its address in the box while it has a
 * role, Copy link, Reset link and No access that ask before they end the link, and the note in its place while links
 * are off; and the address's row, whose line names its role. With the review of 2026-12-10's cases (oracle-layout's
 * report): a reset sends no role (an open list may be behind on it); Confirm reset goes as it is pressed (a double click
 * resets once); two changes whose answers come back out of order, and a refusal after an admin turned links off, end
 * with the list read again (it showed a role the link hadn't, and a deleted link to copy).
 */
async function runShareLink(): Promise<string[]> {
  const bad: string[] = [];
  const docId = `doc-s-${++shareSeq}`;
  const h = makeShareHarness(docId);
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const copied: string[] = [];
  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: { writeText: async (t: string) => void copied.push(t) } },
    configurable: true,
  });
  try {
    const owner = { login: "alice", role: "owner", granted: null };
    const url = (n: number) => `https://app.example.com/s/#token-${n}`;
    let answer: Record<string, unknown> = { permissions: [owner], publicSharing: true };
    const calls: Record<string, unknown>[] = [];
    let refuse = false;
    let serverHas: string | null = null;
    /** While set, share_document's answers (as the server had it then) wait here, to be let go in any order. */
    let held: (() => void)[] | null = null;
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const sharing = String(u).includes("share_document");
      if (sharing) calls.push(body);
      if (refuse && sharing) return Response.json({ ok: false, error: "Users can't share by link on this server." }, { status: 403 });
      // (As the server: a change that names the role the list showed, where the share has another now, changes nothing.
      // `answer` is set to the change's outcome before it is sent, so `serverHas` says what the server has where it matters.)
      if (sharing && serverHas != null && body.from_role != serverHas)
        return Response.json({ ok: false, error: "Changed elsewhere: the share link is off now. Nothing changed." }, { status: 409 });
      const res = Response.json({ ok: true, result: String(u).includes("/api/tools/ls") ? { access: answer } : answer });
      if (held && sharing) await new Promise<void>((go) => held!.push(go));
      return res;
    }) as typeof fetch;
    const settle = () => flushMicro(60);
    const list = h.mount();
    const [row, box, off] = h.links.children;
    const [face, name, role] = row.children;
    const [shownUrl, copy, reset, confirm, confirmOff] = box.children;
    const seen = () => ({
      row: !row.hidden,
      role: role.value,
      says: name.children[0].textContent,
      box: !box.hidden,
      url: shownUrl.textContent,
      confirm: !confirm.hidden,
      off: !off.hidden,
      status: h.status.textContent,
      faceOff: face.classList.contains("off"),
    });
    list.open();
    await list.read();
    checkEq(bad, "no-link-yet", seen(), {
      row: true,
      role: "none",
      says: "Off",
      box: false,
      url: "",
      confirm: false,
      off: false,
      status: "",
      faceOff: true,
    });

    answer = { permissions: [owner, { login: "/s", role: "viewer", granted: null }], publicSharing: true, link: url(1) };
    role.value = "viewer";
    role.emit("change");
    await flushMicro();
    checkEq(bad, "link-made-sends-s", calls.at(-1), { document: docId, login: "/s", role: "viewer", from_role: "none" });
    checkEq(bad, "link-made", seen(), {
      row: true,
      role: "viewer",
      says: "Must sign in to this server · requires the share link",
      box: true,
      url: url(1),
      confirm: false,
      off: false,
      status: "Link created.",
      faceOff: false,
    });
    checkEq(bad, "link-is-no-persons-row", h.people.children.length, 1);

    copy.emit("click");
    await flushMicro();
    checkEq(bad, "copy-link", [copied, h.status.textContent, copy.classList.contains("copied")], [[url(1)], "Copied.", true]);
    // A clipboard that refuses: the link shows in the status line, to copy by hand.
    const nav = globalThis.navigator as unknown as { clipboard: { writeText(t: string): Promise<void> } };
    const writes = nav.clipboard.writeText;
    nav.clipboard.writeText = () => Promise.reject(new Error("denied"));
    copy.emit("click");
    await flushMicro();
    nav.clipboard.writeText = writes;
    checkEq(bad, "copy-refused-shows-link", h.status.textContent, url(1));

    reset.emit("click");
    checkEq(bad, "reset-asks-first", [seen().confirm, h.status.textContent, calls.length], [true, "Old links stop working.", 1]);
    reset.emit("click");
    checkEq(bad, "reset-again-takes-it-back", [seen().confirm, h.status.textContent], [false, ""]);
    reset.emit("click");
    answer = { ...answer, link: url(2) };
    confirm.emit("click");
    await flushMicro();
    checkEq(bad, "confirm-reset-sends-no-role", calls.at(-1), { document: docId, login: "/s", reset_link: true });
    checkEq(bad, "link-reset", [seen().url, seen().confirm, h.status.textContent], [url(2), false, "Link reset."]);

    // Confirm reset goes as it is pressed: while the reset is on its way there's nothing to press twice.
    held = [];
    reset.emit("click");
    answer = { ...answer, link: url(3) };
    confirm.emit("click");
    await settle();
    checkEq(bad, "confirm-goes-as-pressed", [seen().confirm, calls.filter((c) => c.reset_link).length], [false, 2]);
    held.splice(0).forEach((go) => go());
    held = null;
    await settle();
    checkEq(bad, "reset-shows-the-live-link", seen().url, url(3));

    // Two changes, their answers back in the other order: the list ends with the server's role.
    held = [];
    answer = { ...answer, permissions: [owner, { login: "/s", role: "commenter", granted: null }] };
    role.value = "commenter";
    role.emit("change");
    await settle();
    answer = { ...answer, permissions: [owner, { login: "/s", role: "viewer", granted: null }] };
    role.value = "viewer";
    role.emit("change");
    await settle();
    // (The second names the role the list shows with the first on its way: in order at the server, neither is refused.)
    checkEq(
      bad,
      "quick-changes-name-what-is-shown",
      calls.slice(-2).map((c) => c.from_role),
      ["viewer", "commenter"]
    );
    const [first, second] = held.splice(0);
    held = null;
    second!();
    await settle();
    first!();
    await settle();
    checkEq(bad, "out-of-order-answers-read-again", seen().role, "viewer");

    // Refused: the role is as before, and the status says why.
    refuse = true;
    role.value = "editor";
    role.emit("change");
    await flushMicro();
    refuse = false;
    await settle();
    checkEq(bad, "refused-change-rolls-back", [role.value, h.status.textContent], ["viewer", "Users can't share by link on this server."]);

    // Signed-out readers (2c): the line says what they can do.
    answer = { ...answer, permissions: [owner, { login: "/s", role: "commenter", granted: null }], signedOutLinks: true };
    role.value = "commenter";
    role.emit("change");
    await flushMicro();
    checkEq(bad, "signed-out-line", [seen().says, h.status.textContent], ["Signed-out visitors can view; sign in to comment", ""]);

    // The organization's row names its role, whatever a link's reader may do signed out.
    answer = {
      ...answer,
      organization: { name: "example.org" },
      permissions: [...(answer.permissions as object[]), { login: "*", role: "editor", granted: null }],
    };
    h.org.value = "editor";
    h.org.emit("change");
    await settle();
    checkEq(bad, "org-says-its-role", h.orgSeen(), [
      true,
      "Everyone in example.org",
      "editor",
      "Everyone who can sign in to this server can edit, at the document's address",
    ]);
    // Each role's line: the same while links open signed out and while they don't (signed out, it opens for nobody).
    const lines: string[] = [];
    const withEveryone = (r: string) => [
      ...(answer.permissions as { login: string }[]).filter((p) => p.login != "*"),
      ...(r == "none" ? [] : [{ login: "*", role: r, granted: null }]),
    ];
    for (const signedOutLinks of [true, false])
      for (const r of ["none", "viewer", "commenter", "editor"]) {
        answer = { ...answer, permissions: withEveryone(r), signedOutLinks };
        await list.read();
        lines.push(h.orgSays.textContent);
      }
    const each = [
      "Off",
      "Everyone who can sign in to this server can view, at the document's address",
      "Everyone who can sign in to this server can comment, at the document's address",
      "Everyone who can sign in to this server can edit, at the document's address",
    ];
    checkEq(bad, "org-says-each-role", lines, [...each, ...each]);

    // A list that is behind: the link was turned off elsewhere, and the owner lowers its role here. The change names the
    // role the list showed; the server changes nothing, and the list, read again, shows no link.
    const was = answer;
    answer = { ...answer, permissions: (answer.permissions as { login: string }[]).filter((p) => p.login != "/s"), link: undefined };
    serverHas = "none";
    role.value = "viewer";
    role.emit("change");
    await settle();
    serverHas = null;
    checkEq(
      bad,
      "behind-list-changes-nothing",
      [calls.at(-1)?.from_role, role.value, seen().box, h.status.textContent],
      ["commenter", "none", false, "Changed elsewhere: the share link is off now. Nothing changed."]
    );
    answer = was;
    await list.read();

    // A link the page can't show (sealed under another key): its Reset and No access still show; its address and Copy don't.
    answer = { ...answer, link: undefined };
    await list.read();
    checkEq(bad, "no-address-still-reset-and-off", [seen().box, shownUrl.hidden, copy.hidden, reset.hidden], [true, true, true, false]);
    answer = was;
    await list.read();

    // No access ends the link for good: it asks once, as Reset link does; until it's confirmed the link keeps its role.
    const sent = calls.length;
    role.value = "none";
    role.emit("change");
    checkEq(
      bad,
      "no-access-asks-first",
      [calls.length - sent, role.value, !confirmOff.hidden, seen().box, h.status.textContent],
      [0, "commenter", true, true, "Turn the link off? It stops working for good."]
    );
    // A read while it asks: the question stays, and the menu with it.
    await list.read();
    checkEq(bad, "the-ask-outlives-a-read", [role.value, !confirmOff.hidden, seen().confirm], ["commenter", true, false]);
    reset.emit("click");
    checkEq(bad, "reset-takes-the-other-ask-back", [role.value, confirmOff.hidden, seen().confirm], ["commenter", true, true]);
    reset.emit("click");
    role.value = "none";
    role.emit("change");
    answer = { permissions: [owner], publicSharing: true };
    confirmOff.emit("click");
    await settle();
    checkEq(bad, "confirm-no-access-sends-none", calls.at(-1), { document: docId, login: "/s", role: "none", from_role: "commenter" });
    checkEq(
      bad,
      "link-invalidated",
      [seen().box, seen().says, seen().url, seen().faceOff, confirmOff.hidden, h.status.textContent],
      [false, "Off", "", true, true, "Link invalidated."]
    );
    // The server's address of a link the row has no role for (as a stale answer could have): no box.
    answer = { ...answer, link: url(8) };
    await list.read();
    checkEq(bad, "no-role-no-box", seen().box, false);

    // An admin turned links off: the row goes, and the note says so.
    answer = { permissions: [owner, { login: "/s", role: "viewer", granted: null }], publicSharing: false, link: url(9) };
    await list.read();
    checkEq(bad, "links-off", [seen().row, seen().box, seen().off], [false, false, true]);

    // An admin turns links off while the list shows the link: the next change is refused, and the list, read again,
    // has no link to copy.
    answer = { permissions: [owner, { login: "/s", role: "viewer", granted: null }], publicSharing: true, link: url(4) };
    await list.read();
    answer = { permissions: [owner], publicSharing: false };
    refuse = true;
    role.value = "editor";
    role.emit("change");
    await settle();
    refuse = false;
    copied.length = 0;
    copy.emit("click");
    await settle();
    checkEq(bad, "refused-after-links-off-reads-again", [seen().box, seen().url, seen().off, copied], [false, "", true, []]);
    return bad;
  } finally {
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    h.restore();
  }
}

defineOracle<{ scenario: ShareScenario }, { scenario: ShareScenario }, null>({
  id: "client.share-list.optimistic-and-doc-switch",
  owns: ["client/common/share-list.ts"],
  law: {
    id: "client.share-list.optimistic-and-doc-switch.law",
    statement:
      "shareList renders owner/pending/safe-avatar/public-link controls and the share link's row (role, address, copy, reset asked first, off note), applies optimistic edits with refusal rollback and overlapping-read re-fetch, and never lets a stale response from a previous document clobber the active document's cache.",
    authority: "client/common/share-list.ts",
  },
  histories: {
    fixed: [
      { name: "render-and-optimistic-edits", history: { scenario: "renderAndOptimistic" } },
      { name: "concurrency-rollback-and-hidden", history: { scenario: "concurrencyAndRollback" } },
      { name: "email-share-and-admin-offer", history: { scenario: "emailShareAndAdminOffer" } },
      { name: "doc-switch-stale-response-isolation", history: { scenario: "docSwitchStaleIsolation" } },
      { name: "share-link-row", history: { scenario: "shareLink" } },
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, obs) => obs("failures", await (h.scenario == "shareLink" ? runShareLink() : runShareScenario(h.scenario))),
    },
  ],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length
      ? violation("client.share-list.optimistic-and-doc-switch.law", "failures", f.join("; "), { actual: f, expected: [] })
      : pass;
  },
  calibrations: [
    {
      name: "catches-stale-doc-clobbering-cache",
      law: "client.share-list.optimistic-and-doc-switch.law",
      difference: /stale-doc-a/,
      history: "doc-switch-stale-response-isolation",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["stale-doc-a-read-must-not-clobber-doc-b-cache"] } : o)),
    },
  ],
  determinism: true,
});
