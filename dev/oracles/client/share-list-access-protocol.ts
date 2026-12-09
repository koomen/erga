// Oracles for client/common/share-list.ts, client/common/copied.ts, and client/inline/ask-access.ts:
//   1. `client.share-list.optimistic-and-doc-switch`: optimistic edits, rollback on refusal, concurrent-save re-read,
//      lsAtMount dedup, safeAvatar/DOM badges/publicSharing, and stale doc-switch cache isolation.
//   2. `client.copied-and-ask-access`: showCopied (regular/icon/rapid-reclick/then timers) and askAccess
//      (request_access button disable, Asked text, error re-enable).
// Imported by dev/oracles/client/client-auth-tools.oracle.test.ts.

import { Schema } from "effect";
import { showCopied } from "../../../client/common/copied.ts";
import { shareList } from "../../../client/common/share-list.ts";
import { lsAtMount } from "../../../client/common/tools.ts";
import askAccess from "../../../client/inline/ask-access.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

async function flushMicro(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function makeClock(start = 10_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const origNow = Date.now;
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  Date.now = () => now;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { due: now + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    timers.delete(Number(id));
  }) as typeof clearTimeout;
  return {
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let best: [number, { due: number; fn: () => void }] | null = null;
        for (const e of timers) if (e[1].due <= target && (!best || e[1].due < best[1].due)) best = e;
        if (!best) break;
        timers.delete(best[0]);
        now = best[1].due;
        best[1].fn();
      }
      now = target;
    },
    restore() {
      Date.now = origNow;
      globalThis.setTimeout = origSet;
      globalThis.clearTimeout = origClear;
    },
  };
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

const ShareScenarioSchema = Schema.Literals(["renderAndOptimistic", "concurrencyAndRollback", "docSwitchStaleIsolation"]);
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
  const anyone = new MiniEl("select");
  const status = new MiniEl("div");
  let currentDoc = initialDoc;
  let isShown = true;
  const linkLog: boolean[] = [];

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
    anyone,
    status,
    linkLog,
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
        anyone: anyone as unknown as HTMLSelectElement,
        status: status as unknown as HTMLElement,
        shown: () => isShown,
        look: { row: "share-row", role: "role-sel", remove: { className: "rm", innerHTML: "×" }, ...(color ? { color } : {}) },
        link: (pub) => linkLog.push(pub),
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

      // First read shares lsAtMount (1 fetch); second read calls runTool("ls") directly
      const mountP = lsAtMount(docId);
      const readOk = await list.read();
      await mountP;
      checkEq(bad, "first-read-uses-lsAtMount", [readOk, calls.length, calls[0]?.path], [true, 1, "/api/tools/ls"]);
      await list.read();
      checkEq(bad, "second-read-calls-ls-directly", [calls.length, calls[1]?.path], [2, "/api/tools/ls"]);
      checkEq(bad, "loading-cleared-after-read", h.status.textContent, "");
      checkEq(bad, "wildcard-sets-anyone-not-row", [h.anyone.value, h.people.children.length], ["viewer", 3]);
      checkEq(bad, "public-sharing-link-callback", h.linkLog, [true, true]);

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
        [calls.at(-1)?.path, calls.at(-1)?.body, h.who.value, h.anyone.value],
        ["/api/tools/share_document", { document: docId, login: "dave", role: "commenter" }, "", "none"]
      );
      checkEq(bad, "public-sharing-false-callback", h.linkLog.at(-1), false);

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

      h.anyone.value = "commenter";
      h.anyone.emit("change");
      await flushMicro();
      checkEq(bad, "anyone-sends-star", calls.at(-1)?.body, { document: docId, login: "*", role: "commenter" });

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
      checkEq(bad, "refused-submit-keeps-input-and-error", [h.who.value, h.status.textContent], ["first-add", "Denied"]);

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
    checkEq(bad, "stale-doc-a-change-error-ignored", h.status.textContent, "docB ok");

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

defineOracle<{ scenario: ShareScenario }, { scenario: ShareScenario }, null>({
  id: "client.share-list.optimistic-and-doc-switch",
  owns: ["client/common/share-list.ts"],
  law: {
    id: "client.share-list.optimistic-and-doc-switch.law",
    statement:
      "shareList renders owner/pending/safe-avatar/public-link controls, applies optimistic edits with refusal rollback and overlapping-read re-fetch, and never lets a stale response from a previous document clobber the active document's cache.",
    authority: "client/common/share-list.ts",
  },
  histories: {
    fixed: [
      { name: "render-and-optimistic-edits", history: { scenario: "renderAndOptimistic" } },
      { name: "concurrency-rollback-and-hidden", history: { scenario: "concurrencyAndRollback" } },
      { name: "doc-switch-stale-response-isolation", history: { scenario: "docSwitchStaleIsolation" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runShareScenario(h.scenario)) }],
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

// ============================================================================
// Law 2: client/common/copied.ts + client/inline/ask-access.ts
// ============================================================================

const CopiedAskScenarioSchema = Schema.Literals(["showCopiedMatrix", "askAccessMatrix"]);
type CopiedAskScenario = typeof CopiedAskScenarioSchema.Type;

async function runCopiedAsk(scenario: CopiedAskScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "showCopiedMatrix") {
    const clock = makeClock(5000);
    try {
      const btn = new MiniEl("button");
      btn.textContent = "Copy link";
      btn.offsetWidth = 92;
      showCopied(btn as unknown as HTMLElement);
      checkEq(
        bad,
        "regular-immediate",
        [btn.textContent, btn.style.minWidth, btn.classList.contains("copied"), btn.dataset.label],
        ["Copied ✓", "92px", true, "Copy link"]
      );
      clock.advance(1000);
      showCopied(btn as unknown as HTMLElement);
      clock.advance(1000);
      checkEq(bad, "reclick-extends-timer", [btn.textContent, btn.classList.contains("copied")], ["Copied ✓", true]);
      clock.advance(600);
      checkEq(
        bad,
        "regular-restored-at-1600",
        [btn.textContent, btn.style.minWidth, btn.classList.contains("copied")],
        ["Copy link", "", false]
      );

      const order: string[] = [];
      showCopied(btn as unknown as HTMLElement, () => order.push(`then:${btn.textContent}`));
      clock.advance(699);
      checkEq(bad, "then-not-early", order, []);
      clock.advance(1);
      checkEq(
        bad,
        "then-runs-at-700-and-restores",
        [order, btn.textContent, btn.classList.contains("copied")],
        [["then:Copied ✓"], "Copy link", false]
      );

      const iconBtn = new MiniEl("button");
      iconBtn.className = "icon-btn";
      iconBtn.textContent = "svg";
      iconBtn.dataset.tip = "Copy";
      showCopied(iconBtn as unknown as HTMLElement);
      checkEq(
        bad,
        "icon-immediate",
        [iconBtn.dataset.tip, iconBtn.textContent, iconBtn.style.minWidth, iconBtn.classList.contains("copied")],
        ["Copied ✓", "svg", "", true]
      );
      clock.advance(1600);
      checkEq(bad, "icon-restored", [iconBtn.dataset.tip, iconBtn.classList.contains("copied")], ["Copy", false]);
      const emptyTipIcon = new MiniEl("button");
      emptyTipIcon.className = "erga-view-button";
      showCopied(emptyTipIcon as unknown as HTMLElement);
      clock.advance(1600);
      checkEq(bad, "empty-tip-restored-empty-string", emptyTipIcon.dataset.tip, "");
    } finally {
      clock.restore();
    }
    return bad;
  }

  const origDoc = globalThis.document;
  const origLoc = globalThis.location;
  const origFetch = globalThis.fetch;
  try {
    (globalThis as Record<string, unknown>).location = { search: "", origin: "https://app.example.com", pathname: "/d/doc-1" };
    (globalThis as Record<string, unknown>).document = { getElementById: () => null };
    askAccess();
    const orphanBtn = new MiniEl("button");
    (globalThis as Record<string, unknown>).document = { getElementById: (id: string) => (id == "ask-access" ? orphanBtn : null) };
    askAccess();
    checkEq(bad, "missing-note-skips-wiring", orphanBtn.listeners.size, 0);

    const button = new MiniEl("button");
    button.id = "ask-access";
    button.textContent = "Ask Alice for access";
    button.dataset.doc = "doc-secret";
    const note = new MiniEl("p");
    note.id = "ask-note";
    note.dataset.asked = "Alice will see your request.";
    (globalThis as Record<string, unknown>).document = {
      getElementById: (id: string) => (id == "ask-access" ? button : id == "ask-note" ? note : null),
    };
    askAccess();

    const calls: { url: string; body: unknown }[] = [];
    let failNext = true;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
      if (failNext) return Response.json({ ok: false, error: "Rate limited" }, { status: 429 });
      return Response.json({ ok: true, result: {} });
    }) as typeof fetch;

    button.emit("click");
    checkEq(bad, "disabled-immediately-on-click", button.disabled, true);
    await flushMicro();
    checkEq(
      bad,
      "error-reenables-and-shows-note",
      [button.disabled, button.textContent, note.textContent, calls[0]],
      [false, "Ask Alice for access", "Rate limited", { url: "/api/tools/request_access", body: { document: "doc-secret" } }]
    );

    failNext = false;
    button.emit("click");
    await flushMicro();
    checkEq(
      bad,
      "success-asked-stays-disabled",
      [button.disabled, button.textContent, note.textContent],
      [true, "Asked", "Alice will see your request."]
    );
    delete note.dataset.asked;
    button.emit("click");
    await flushMicro();
    checkEq(bad, "missing-asked-dataset-empty", note.textContent, "");
  } finally {
    (globalThis as Record<string, unknown>).document = origDoc;
    (globalThis as Record<string, unknown>).location = origLoc;
    globalThis.fetch = origFetch;
  }
  return bad;
}

defineOracle<{ scenario: CopiedAskScenario }, { scenario: CopiedAskScenario }, null>({
  id: "client.copied-and-ask-access",
  owns: ["client/common/copied.ts", "client/inline/ask-access.ts"],
  law: {
    id: "client.copied-and-ask-access.law",
    statement:
      "showCopied displays Copied ✓ on label or icon tooltip with 700ms/1600ms reset and preserves original label across rapid clicks; askAccess disables the button while calling request_access, marks Asked on success, and re-enables with error text on refusal.",
    authority: "client/common/copied.ts",
  },
  histories: {
    fixed: [
      { name: "show-copied-matrix", history: { scenario: "showCopiedMatrix" } },
      { name: "ask-access-matrix", history: { scenario: "askAccessMatrix" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runCopiedAsk(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.copied-and-ask-access.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-ask-access-stuck-disabled-on-error",
      law: "client.copied-and-ask-access.law",
      difference: /error-reenables/,
      history: "ask-access-matrix",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["error-reenables-and-shows-note"] } : o)),
    },
  ],
  determinism: true,
});
