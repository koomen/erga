// Boundary & protocol verification helpers for `dev/oracles/room/participants-laws.ts`.
// Pure helper module (no defineOracle), covering Participants lifecycle, join/watch/shell/relay sockets,
// permissionsChanged/evict security boundaries, closed-room awareness anti-spoof, multi-agent undo/redo/undoTurn,
// and Work timer/presence transitions.

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Y from "yjs";
import { MERGE_FELL_BACK, PING } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, MSG_AWARENESS, MSG_SYNC, roomMessage, writeUpdate } from "../../../contracts/room/yjs.ts";
import type { Role } from "../../../document/model/access.ts";
import { DocSet, textAt } from "../../../document/model/content.ts";
import { Participants, type ParticipantsHost, type ShellPresence, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";
import { colorFor } from "../../../shared/author.ts";

const enc = new TextEncoder();

function check(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`participants-checks: ${msg}`);
}

interface MockSock extends TabSocket {
  tab: Tab | null;
  closedCode: number | null;
  closedReason: string | null;
  sent: (string | Uint8Array)[];
}

function makeSock(tab: Tab | null): MockSock {
  return {
    tab,
    closedCode: null,
    closedReason: null,
    sent: [],
    send(m) {
      this.sent.push(m);
    },
    close(code, reason) {
      this.closedCode = code ?? 1000;
      this.closedReason = reason ?? null;
    },
  };
}

function encAwMulti(entries: { client: number; clock: number; state: unknown }[]): Uint8Array {
  const e = new Encoder();
  e.writeUint(entries.length);
  for (const x of entries) {
    e.writeUint(x.client);
    e.writeUint(x.clock);
    e.writeString(JSON.stringify(x.state));
  }
  return roomMessage(MSG_AWARENESS, (w) => w.writeBytes(e.toBytes()));
}

function encAw(client: number, clock: number, state: unknown): Uint8Array {
  return encAwMulti([{ client, clock, state }]);
}

function jsonMsgs(s: MockSock): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const m of s.sent) {
    if (typeof m === "string" && m.startsWith("{")) {
      try {
        out.push(JSON.parse(m) as Record<string, unknown>);
      } catch {}
    }
  }
  return out;
}

function makeHarness(overrides: Partial<ParticipantsHost> = {}) {
  const socks = new Set<MockSock>();
  let keepCalls = 0;
  let open = false;
  let reopenOk = true;
  let viewedCalls = 0;
  let viewedResult: { ver: string; digests?: Record<string, string> } | null = { ver: "v-closed" };
  let viewedOpens = false;
  let reopenCalls = 0;
  let activities = 0;
  let helloCalls: { id: string; canEdit: boolean }[] = [];
  let helloShouldFail = false;
  let joinedCalls = 0;
  let leftCalls = 0;
  let cutCalls = 0;
  let lastTitle = "";
  const problems: { id: string; raw: unknown }[] = [];
  /** The tabs' MERGE_FELL_BACK the room counted. */
  const fellBack: string[] = [];

  const host: ParticipantsHost = {
    isOpen: () => open,
    reopen: () =>
      Effect.sync(() => {
        reopenCalls++;
        return reopenOk;
      }),
    activity: () => {
      activities++;
    },
    viewed: () =>
      Effect.sync(() => {
        viewedCalls++;
        if (viewedOpens) open = true;
        return viewedResult;
      }),
    greet: (tell) => tell({ ver: "v-open", digests: { "index.html": "d1" } }),
    avatarOf: (p) => (p.id === "ada" ? "https://example.com/ada.png" : undefined),
    hello: async (p, canEdit) => {
      helloCalls.push({ id: p.id, canEdit });
      if (helloShouldFail) throw new Error("hello-boom");
      return { type: "hello", canEdit };
    },
    joined: (send) => {
      joinedCalls++;
      send({ type: "uploads", files: {} });
    },
    left: () => {
      leftCalls++;
    },
    cutVersion: async () => `v${++cutCalls}`,
    setTitle: async (t) => {
      lastTitle = t;
      return true;
    },
    reportProblem: (id, raw) => {
      problems.push({ id, raw });
    },
    mergeFellBack: () => void fellBack.push("counted"),
    ...overrides,
  };

  const p = new Participants<MockSock>(
    {
      all: () => [...socks],
      tabOf: (s) => s.tab,
      keep: (s, t) => {
        keepCalls++;
        s.tab = t;
      },
    },
    host
  );

  return {
    p,
    socks,
    get keepCalls() {
      return keepCalls;
    },
    resetKeep: () => {
      keepCalls = 0;
    },
    get open() {
      return open;
    },
    set open(v: boolean) {
      open = v;
    },
    set reopenOk(v: boolean) {
      reopenOk = v;
    },
    get reopenCalls() {
      return reopenCalls;
    },
    get viewedCalls() {
      return viewedCalls;
    },
    set viewedResult(v: { ver: string; digests?: Record<string, string> } | null) {
      viewedResult = v;
    },
    set viewedOpens(v: boolean) {
      viewedOpens = v;
    },
    get activities() {
      return activities;
    },
    get helloCalls() {
      return helloCalls;
    },
    set helloShouldFail(v: boolean) {
      helloShouldFail = v;
    },
    get joinedCalls() {
      return joinedCalls;
    },
    get leftCalls() {
      return leftCalls;
    },
    get cutCalls() {
      return cutCalls;
    },
    get lastTitle() {
      return lastTitle;
    },
    problems,
    fellBack,
    resetCounters: () => {
      keepCalls = 0;
      reopenCalls = 0;
      viewedCalls = 0;
      activities = 0;
      helloCalls = [];
      joinedCalls = 0;
      leftCalls = 0;
      cutCalls = 0;
      problems.length = 0;
    },
  };
}

async function makeRoom(scope: Scope.Closeable, initial: Record<string, string> = { "index.html": "<p>hi</p>" }) {
  const storeData = new Map<string, Uint8Array>(Object.entries(initial).map(([k, v]) => [k, enc.encode(v)]));
  let saves = 0;
  const fileLayer = Layer.succeed(FileStore, {
    list: Effect.sync(() => [...storeData.keys()]),
    read: (k) => Effect.sync(() => storeData.get(k) ?? null),
    write: (k, text) => Effect.sync(() => void storeData.set(k, enc.encode(text))),
    remove: (k) => Effect.sync(() => void storeData.delete(k)),
  });
  const stateLayer = Layer.succeed(StateStore, {
    loadText: () => Effect.succeed([]),
    load: Effect.succeed(null),
    commit: (c) =>
      Effect.sync(() => {
        saves++;
        for (const [k, text] of c.write) storeData.set(k, enc.encode(text));
        for (const k of c.remove) storeData.delete(k);
      }),
    compact: () => Effect.succeed(false),
    split: () => false,
    lazyFiles: false,
  });
  const room = await Effect.runPromise(
    Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(Effect.provide(Layer.merge(fileLayer, stateLayer)), Scope.provide(scope))
  );
  return {
    room,
    storeData,
    get saves() {
      return saves;
    },
    resetSaves: () => {
      saves = 0;
    },
  };
}

export async function checkParticipantsBoundaries(): Promise<void> {
  // 1. Closed room throws on room access, handles null-tab messages, watch transitions, problem routing,
  //    closed title rename reopen failure/success, closed awareness anti-spoof + relay filtering + presenceFromStates shape,
  //    and evict() on closed document (never reopens!).
  {
    const h = makeHarness();

    // Closed room getter throws "the document is closed".
    let threwClosed = false;
    try {
      h.p.workspace(h.p.of({ id: "ada", name: "Ada" }));
    } catch (e) {
      threwClosed = e instanceof Error && e.message === "the document is closed";
    }
    check(threwClosed, "accessing room while closed must throw 'the document is closed'");

    // join() when closed or null tab returns true without crashing.
    const nullSock = makeSock(null);
    check(h.p.join(nullSock) === true, "join(nullTab) must return true");
    const adaTab: Tab = {
      id: "t-ada",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      events: true,
      who: { login: "ada" },
    };
    const adaSock = makeSock(adaTab);
    check(h.p.join(adaSock, adaTab) === true, "join while closed must return true");
    await Effect.runPromise(h.p.message(nullSock, PING));
    check(nullSock.sent.length === 0, "message on null-tab socket must be ignored");

    // watch() closed: viewed()=null -> null; viewed()!=null & stays closed -> { type: "view", ver: "v-closed" };
    // viewed() opens room -> calls reopen & join with { type: "view", ver: "v-open" };
    // already open -> skips viewed(), respects reopen()=false -> null.
    const wTab: Tab = { id: "t-w", readOnly: true, epoch: null, person: { id: "g", name: "G" }, watch: true, events: true };
    h.viewedResult = null;
    check((await Effect.runPromise(h.p.watch(wTab, () => makeSock(wTab)))) === null, "watch with viewed()=null must return null");
    h.viewedResult = { ver: "v-closed" };
    const wClosed = await Effect.runPromise(h.p.watch(wTab, () => makeSock(wTab)));
    check(
      wClosed !== null && jsonMsgs(wClosed).some((m) => m.type === "view" && m.ver === "v-closed"),
      "closed watch must send exact type='view' message"
    );

    const wScope = Effect.runSync(Scope.make());
    try {
      const { room: wRoom } = await makeRoom(wScope);
      h.viewedOpens = true;
      h.p.opened(wRoom, null);
      h.open = false;
      const wOpenedByViewed = await Effect.runPromise(h.p.watch(wTab, () => makeSock(wTab)));
      check(
        wOpenedByViewed !== null && jsonMsgs(wOpenedByViewed).some((m) => m.type === "view" && m.ver === "v-open"),
        "watch when viewed() opens room must join open room and greet"
      );
      // Already open -> skips viewed() and returns null if reopen() returns false.
      const vBefore = h.viewedCalls;
      h.reopenOk = false;
      check(
        (await Effect.runPromise(h.p.watch(wTab, () => makeSock(wTab)))) === null && h.viewedCalls === vBefore,
        "open watch must skip viewed() and honor reopen()=false"
      );
      h.reopenOk = true;
      h.p.detach();
      h.open = false;
      h.viewedOpens = false;
    } finally {
      await Effect.runPromise(Scope.close(wScope, Exit.void));
    }

    // Message text routing while closed:
    // - plain (non-shell, non-watch) tab sending { type: "problem" } is IGNORED (not reported)
    // - shell & watch tabs sending { type: "problem" } call host.reportProblem
    // - writable shell tab sending { type: "title" } when closed & reopen()=false closes (4404, "document deleted")
    // - watch & non-relay shell sending binary frame is ignored (no reopen!)
    const plainWs = makeSock({ id: "t-plain", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, events: false });
    const watchWs = makeSock({ id: "t-watch", readOnly: true, epoch: null, person: { id: "g", name: "G" }, watch: true, events: true });
    const shellWs = makeSock({
      id: "t-shell",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      shell: true,
      events: true,
    });
    const relayShellWs = makeSock({
      id: "t-rshell",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      shell: true,
      relay: true,
      events: true,
    });
    const bobWs = makeSock({ id: "t-bob", readOnly: false, epoch: null, person: { id: "bob", name: "Bob" }, events: true });
    const adaAgentWs = makeSock({
      id: "t-ada-ag",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      via: "Claude",
      grant: "g1",
      events: true,
    });
    const adaGrant2Ws = makeSock({
      id: "t-ada-g2",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      via: "Other",
      grant: "g2",
      events: false,
    });
    for (const s of [nullSock, plainWs, watchWs, shellWs, relayShellWs, bobWs, adaAgentWs, adaGrant2Ws]) h.socks.add(s);

    await Effect.runPromise(h.p.message(plainWs, JSON.stringify({ type: "problem", text: "ignored" })));
    check(h.problems.length === 0, "plain non-shell/non-watch tab must not trigger reportProblem");
    await Effect.runPromise(h.p.message(watchWs, JSON.stringify({ type: "problem", text: "from-watch" })));
    await Effect.runPromise(h.p.message(shellWs, JSON.stringify({ type: "problem", text: "from-shell" })));
    check(
      h.problems.length === 2 && h.problems[0]!.id === "t-watch" && h.problems[1]!.id === "t-shell",
      "watch and shell tabs must forward problem reports"
    );

    // A plain merge a tab reports (page-runtime/room/collab.ts, adopted): counted once per tab that may edit, from a
    // page's own socket or the shell that relays it; never from a viewer or a read-only tab, and a repeat counts not.
    const readOnlyWs = makeSock({ id: "t-ro", readOnly: true, epoch: null, person: { id: "cy", name: "Cy" }, events: false });
    for (const s of [plainWs, plainWs, relayShellWs, watchWs, readOnlyWs]) await Effect.runPromise(h.p.message(s, MERGE_FELL_BACK));
    check(h.fellBack.length === 2, `a plain merge counts once per tab that may edit (counted ${h.fellBack.length})`);

    const closedTitleShell = makeSock({
      id: "t-ct",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      shell: true,
      events: true,
    });
    h.reopenOk = false;
    await Effect.runPromise(h.p.message(closedTitleShell, JSON.stringify({ type: "title", id: 1, title: "X" })));
    check(
      closedTitleShell.closedCode === 4404 && closedTitleShell.closedReason === "document deleted",
      "shell title rename on deleted closed doc must close 4404 'document deleted'"
    );
    h.reopenOk = true;

    h.resetCounters();
    await Effect.runPromise(
      h.p.message(
        watchWs,
        roomMessage(MSG_SYNC, (w) => writeUpdate(w, new Uint8Array([0])))
      )
    );
    await Effect.runPromise(
      h.p.message(
        shellWs,
        roomMessage(MSG_SYNC, (w) => writeUpdate(w, new Uint8Array([0])))
      )
    );
    check(h.reopenCalls === 0, "binary frames from watch or non-relay shell must be ignored without reopening");

    // Closed awareness:
    // - minimal state (only user, no busy/activity/active/tab) omits optional keys in ShellPresence
    // - entry without user is omitted from ShellPresence and preserves null user in tab.presence
    // - second client on same tab preserves first client in tab.presence (`tab.presence ?? {}`)
    // - same user (ada person) on another tab CAN overwrite own client; ada agent (different kind) & bob CANNOT
    // - null state for absent client is ignored (kept===0); null state for present client removes it
    // - binary relay goes to relayShellWs, bobWs, adaAgentWs (NOT sender plainWs, NOT watchWs, NOT non-relay shellWs)
    // - duplicate identical shell presence does NOT resend
    // - malformed awareness closes (4400, "malformed message")
    shellWs.sent.length = 0;
    relayShellWs.sent.length = 0;
    watchWs.sent.length = 0;
    bobWs.sent.length = 0;
    plainWs.sent.length = 0;

    await Effect.runPromise(h.p.message(plainWs, encAw(10, 1, { user: { name: "Spoof" }, busy: "not-bool", active: "not-num", tab: 99 })));
    const p1List = (jsonMsgs(shellWs).at(-1)?.list ?? []) as ShellPresence[];
    const p10 = p1List.find((x) => x.client === 10);
    check(
      p1List.length === 1 &&
        p10 !== undefined &&
        p10.user.user === "ada" &&
        p10.user.kind === "person" &&
        !Object.hasOwn(p10, "busy") &&
        !Object.hasOwn(p10, "activity") &&
        !Object.hasOwn(p10, "activeAt") &&
        !Object.hasOwn(p10, "tab") &&
        p10.cursorPath === null &&
        plainWs.sent.filter((m) => m instanceof Uint8Array).length === 0 &&
        watchWs.sent.filter((m) => m instanceof Uint8Array).length === 0 &&
        shellWs.sent.filter((m) => m instanceof Uint8Array).length === 0 &&
        relayShellWs.sent.filter((m) => m instanceof Uint8Array).length === 1 &&
        bobWs.sent.filter((m) => m instanceof Uint8Array).length === 1,
      "closed awareness must omit wrongly-typed/absent optional fields and relay only to non-watch Yjs/relay-shell peers"
    );

    // State with user=null stays user-less (not injected with author) and excluded from ShellPresence.
    await Effect.runPromise(h.p.message(plainWs, encAw(11, 1, { busy: true })));
    const pAfterUserless = (jsonMsgs(shellWs).at(-1)?.list ?? []) as ShellPresence[];
    check(
      !pAfterUserless.some((x) => x.client === 11) &&
        Object.hasOwn(plainWs.tab!.presence ?? {}, "10") &&
        Object.hasOwn(plainWs.tab!.presence ?? {}, "11") &&
        (plainWs.tab!.presence!["11"] as { user?: unknown }).user == null,
      "second closed awareness client must preserve first client, stay excluded from ShellPresence, and not inject user when null"
    );

    // Mixed awareness frame from Bob: client 10 (Ada's -> rejected) + client 999:null (absent -> rejected) + client 20 (Bob's -> accepted).
    const bobMix = encAwMulti([
      { client: 10, clock: 9, state: { user: { name: "Hijack" } } },
      { client: 999, clock: 1, state: null },
      { client: 20, clock: 1, state: { user: { name: "Bob" } } },
    ]);
    await Effect.runPromise(h.p.message(bobWs, bobMix));
    const relayedToPlain = plainWs.sent.filter((m): m is Uint8Array => m instanceof Uint8Array).at(-1);
    let relayedClients: number[] = [];
    if (relayedToPlain) {
      const d = new Decoder(relayedToPlain);
      d.readUint();
      const inner = new Decoder(d.readBytes());
      for (let n = inner.readUint(); n > 0; n--) {
        relayedClients.push(inner.readUint());
        inner.readUint();
        inner.readBytes();
      }
    }
    check(
      relayedClients.length === 1 &&
        relayedClients[0] === 20 &&
        !Object.hasOwn(bobWs.tab!.presence ?? {}, "10") &&
        !Object.hasOwn(bobWs.tab!.presence ?? {}, "999") &&
        Object.hasOwn(bobWs.tab!.presence ?? {}, "20"),
      `mixed closed awareness frame must relay only client 20 (got ${JSON.stringify(relayedClients)})`
    );

    // Same user's agent tab (kind="agent" != "person") MUST NOT overwrite person's client 10!
    const bobBinBefore = bobWs.sent.filter((m) => m instanceof Uint8Array).length;
    await Effect.runPromise(h.p.message(adaAgentWs, encAw(10, 2, { user: { name: "Hijack" } })));
    check(
      bobWs.sent.filter((m) => m instanceof Uint8Array).length === bobBinBefore,
      "agent tab of same user must not hijack person's closed awareness client"
    );

    // Same user's second person tab (relayShellWs) CAN update client 10 (e.g. activity: null).
    await Effect.runPromise(h.p.message(relayShellWs, encAw(10, 3, { user: { name: "Ada" }, activity: null })));
    const p10After = ((jsonMsgs(shellWs).at(-1)?.list ?? []) as ShellPresence[]).filter((x) => x.client === 10).at(-1);
    check(
      p10After !== undefined && Object.hasOwn(p10After, "activity") && p10After.activity === null,
      "same-user same-kind tab must be allowed to update awareness and preserve explicit activity:null"
    );

    // Duplicate identical presence does NOT resend to shell sockets (`text == this.lastShellPresence`).
    const shellCountBeforeDup = shellWs.sent.length;
    await Effect.runPromise(h.p.message(relayShellWs, encAw(10, 4, { user: { name: "Ada" }, activity: null })));
    check(shellWs.sent.length === shellCountBeforeDup, "identical shell presence must be deduplicated");

    // Null state for absent client 999 is ignored (not relayed); null state for present client 11 removes it.
    const bobBinBeforeNull = bobWs.sent.filter((m) => m instanceof Uint8Array).length;
    await Effect.runPromise(h.p.message(plainWs, encAw(999, 1, null)));
    check(bobWs.sent.filter((m) => m instanceof Uint8Array).length === bobBinBeforeNull, "null state for absent client must not relay");
    await Effect.runPromise(h.p.message(plainWs, encAw(11, 2, null)));
    check(!Object.hasOwn(plainWs.tab!.presence ?? {}, "11"), "null state for present client must delete it from tab.presence");

    // Closed tab with empty presence calling closed() must NOT call keep().
    h.resetKeep();
    h.p.closed(adaGrant2Ws);
    check(h.keepCalls === 0, "closed() on closed-room tab without presence must not call keep()");

    // Malformed closed awareness closes with exact (4400, "malformed message").
    const badClosedAw = makeSock({ id: "t-badc", readOnly: false, epoch: null, person: { id: "bob", name: "Bob" }, events: false });
    await Effect.runPromise(
      h.p.message(
        badClosedAw,
        roomMessage(MSG_AWARENESS, (w) => w.writeBytes(new Uint8Array([9, 9])))
      )
    );
    check(
      badClosedAw.closedCode === 4400 && badClosedAw.closedReason === "malformed message",
      "malformed closed awareness must close 4400 'malformed message'"
    );

    // Closed non-awareness binary when reopen() returns false closes (4404, "document deleted").
    const closedBinDel = makeSock({ id: "t-bdel", readOnly: false, epoch: null, person: { id: "bob", name: "Bob" }, events: false });
    h.reopenOk = false;
    await Effect.runPromise(
      h.p.message(
        closedBinDel,
        roomMessage(MSG_SYNC, (w) => writeUpdate(w, new Uint8Array([0])))
      )
    );
    check(
      closedBinDel.closedCode === 4404 && closedBinDel.closedReason === "document deleted",
      "closed binary sync when reopen()=false must close 4404 'document deleted'"
    );
    h.reopenOk = true;

    // Closed non-awareness binary when reopen() succeeds wakes room and joins tab without closing 4404.
    const wakeScope = Effect.runSync(Scope.make());
    try {
      const wakeRoom = await makeRoom(wakeScope);
      const wakeH = makeHarness({
        reopen: () =>
          Effect.sync(() => {
            wakeH.open = true;
            wakeH.p.opened(wakeRoom.room, null);
            return true;
          }),
      });
      const wakeWs = makeSock({ id: "t-wake", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, events: false });
      wakeH.socks.add(wakeWs);
      await Effect.runPromise(
        wakeH.p.message(
          wakeWs,
          roomMessage(MSG_SYNC, (w) => writeUpdate(w, Y.encodeStateAsUpdate(wakeRoom.room.doc.tree)))
        )
      );
      check(wakeWs.closedCode === null && wakeWs.tab!.epoch === wakeRoom.room.epoch, "closed binary sync must wake room and join tab");
      wakeH.p.detach();
    } finally {
      await Effect.runPromise(Scope.close(wakeScope, Exit.void));
    }

    // evict(login) matches tab.who.login over tab.person.id.
    const aliasSock = makeSock({
      id: "t-alias",
      readOnly: false,
      epoch: null,
      person: { id: "someone-else", name: "Else" },
      who: { login: "aliased" },
      events: false,
    });
    h.socks.add(aliasSock);
    check(
      h.p.evict("aliased") === 1 && aliasSock.closedCode === 4403 && aliasSock.closedReason === "revoked",
      "evict must match tab.who.login over tab.person.id"
    );
    h.socks.delete(aliasSock);

    // evict(login, grant) on closed document: closes only matching grant (4403, "revoked"), never reopens, case-insensitive login.
    h.resetCounters();
    const evG1 = h.p.evict("ADA", "g1");
    check(
      evG1 === 1 &&
        adaAgentWs.closedCode === 4403 &&
        adaAgentWs.closedReason === "revoked" &&
        adaGrant2Ws.closedCode === null &&
        plainWs.closedCode === null &&
        h.reopenCalls === 0,
      "evict(login, grant) must close only matching grant sockets with 4403 'revoked' without reopening"
    );
    h.socks.delete(adaAgentWs);

    // Closed room evict(login) without grant closes remaining ada sockets (including plainWs which had presence -> excludes it from closed broadcast!)
    const evAdaAll = h.p.evict("ada");
    check(
      evAdaAll === 4 &&
        plainWs.closedCode === 4403 &&
        shellWs.closedCode === 4403 &&
        relayShellWs.closedCode === 4403 &&
        adaGrant2Ws.closedCode === 4403 &&
        bobWs.closedCode === null &&
        h.reopenCalls === 0,
      "evict(login) must close all sockets of login and leave other users open"
    );
  }

  // 2. Open room: join/attach/detach/tell/tabsOf/sayHello-failure/reopen-on-message/permissionsChanged/of/tag/workspace/only.
  const scope = Effect.runSync(Scope.make());
  try {
    const h = makeHarness();
    const r1 = await makeRoom(scope, { "index.html": "<p>v0</p>", "notes.md": "n0" });
    h.open = true;
    h.p.opened(r1.room, "index.html");

    // tabsOf() filters strictly by events && !watch && !via && person.id == login.
    const tAdaEv = makeSock({
      id: "a1",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      events: true,
      who: { login: "ada" },
    });
    const tAdaNoEv = makeSock({ id: "a2", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, events: false });
    const tAdaWatch = makeSock({
      id: "a3",
      readOnly: true,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      events: true,
      watch: true,
      who: { login: "ada" },
    });
    const tAdaVia = makeSock({
      id: "a4",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      events: true,
      via: "bot",
      grant: "g9",
    });
    const tBobEv = makeSock({
      id: "b1",
      readOnly: false,
      epoch: null,
      person: { id: "bob", name: "Bob" },
      events: true,
      who: { login: "bob" },
    });
    const tShellRo = makeSock({ id: "s1", readOnly: true, epoch: null, person: { id: "ada", name: "Ada" }, events: false, shell: true });
    const tRelayShell = makeSock({
      id: "rs1",
      readOnly: false,
      epoch: null,
      person: { id: "bob", name: "Bob" },
      events: true,
      shell: true,
      relay: true,
      who: { login: "bob" },
    });
    const tStale = makeSock({ id: "st1", readOnly: false, epoch: "bad-epoch", person: { id: "cal", name: "Cal" }, events: false });
    const tRoView = makeSock({
      id: "v1",
      readOnly: true,
      epoch: null,
      person: { id: "dee", name: "Dee" },
      events: true,
      who: { login: "dee" },
    });
    for (const s of [tAdaEv, tAdaNoEv, tAdaWatch, tAdaVia, tBobEv, tShellRo, tRelayShell, tStale, tRoView]) h.socks.add(s);

    const adaTabs = h.p.tabsOf("ada");
    check(adaTabs.length === 1 && adaTabs[0] === tAdaEv, "tabsOf must return only events=true, !watch, !via sockets of login");

    // attach(): closes stale socket with (4409, "stale epoch"); joins valid sockets; skips keep() when epoch already matches;
    // shell without events skips hello/joined; relay shell gets presence AND joins Yjs; non-shell does NOT get presence;
    // tAdaVia passes via & grant to `of()`; tShellRo (readOnly) after tAdaEv (writable) must NOT flip ada's canEdit to false!
    h.p.attach();
    check(
      tStale.closedCode === 4409 &&
        tStale.closedReason === "stale epoch" &&
        tAdaEv.closedCode === null &&
        tAdaEv.tab!.epoch === r1.room.epoch &&
        tAdaVia.closedCode === null &&
        tRelayShell.closedCode === null &&
        jsonMsgs(tShellRo).some((m) => m.type === "presence") &&
        !jsonMsgs(tShellRo).some((m) => m.type === "uploads") &&
        jsonMsgs(tRelayShell).some((m) => m.type === "presence") &&
        !jsonMsgs(tAdaEv).some((m) => m.type === "presence") &&
        !jsonMsgs(tAdaNoEv).some((m) => m.type === "uploads") &&
        jsonMsgs(tAdaWatch).some((m) => m.type === "view" && m.ver === "v-open"),
      "attach() join semantics across regular, shell, relay-shell, watcher, and stale sockets failed"
    );
    h.socks.delete(tStale);

    // Non-relay writable shell for a brand-new user sets edits=true, returns true, and sends events; subsequent readOnly tab preserves canEdit=true.
    const tNewShell = makeSock({
      id: "ns1",
      readOnly: false,
      epoch: null,
      person: { id: "shuser", name: "Sh" },
      shell: true,
      events: true,
    });
    const tAdaRoTab = makeSock({ id: "aro1", readOnly: true, epoch: null, person: { id: "ada", name: "Ada" }, events: false });
    check(
      h.p.join(tNewShell, tNewShell.tab) === true &&
        h.p.of({ id: "shuser", name: "Sh" }).canEdit() === true &&
        jsonMsgs(tNewShell).some((m) => m.type === "uploads") &&
        h.p.join(tAdaRoTab, tAdaRoTab.tab) === true &&
        h.p.of({ id: "ada", name: "Ada" }).canEdit() === true,
      "shell join must set initial edits and send events; subsequent readOnly tab must preserve existing canEdit"
    );
    h.p.closed(tAdaRoTab);

    // Calling join() again on already-joined socket returns true without re-keeping or re-greeting.
    h.resetKeep();
    const helloBefore = h.helloCalls.length;
    check(
      h.p.join(tAdaEv) === true && h.keepCalls === 0 && h.helloCalls.length === helloBefore,
      "duplicate join() must be a no-op returning true"
    );

    // Re-joining a fresh socket whose epoch ALREADY matches room.epoch must NOT call sockets.keep().
    const tSameEpoch = makeSock({ id: "se1", readOnly: true, epoch: r1.room.epoch, person: { id: "eve", name: "Eve" }, events: true });
    h.socks.add(tSameEpoch);
    h.resetKeep();
    check(h.p.join(tSameEpoch) === true && h.keepCalls === 0, "join with matching epoch must not call keep()");
    check(
      h.helloCalls.some((c) => c.id === "eve" && c.canEdit === false) && h.helloCalls.some((c) => c.id === "ada" && c.canEdit === true),
      "sayHello must pass !tab.readOnly as canEdit"
    );

    // sayHello rejection closes socket with (4500, "no hello").
    const tFailHello = makeSock({ id: "fh1", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, events: true });
    h.helloShouldFail = true;
    h.p.join(tFailHello, tFailHello.tab);
    h.helloShouldFail = false;
    await Promise.resolve();
    await Promise.resolve();
    check(tFailHello.closedCode === 4500 && tFailHello.closedReason === "no hello", "failed hello() must close socket 4500 'no hello'");
    h.p.closed(tFailHello);

    // room.tell excludes sender (`conn !== except`): open-room awareness from tAdaEv reaches tBobEv, NOT tAdaEv (and does not bump activity);
    // Yjs sync edit from tAdaEv DOES bump activity and reaches tBobEv.
    const adaBinBeforeAw = tAdaEv.sent.filter((m) => m instanceof Uint8Array).length;
    const bobBinBeforeAw = tBobEv.sent.filter((m) => m instanceof Uint8Array).length;
    const actBeforeAw = h.activities;
    await Effect.runPromise(h.p.message(tAdaEv, encAw(555, 1, { user: { name: "Ada" } })));
    check(
      tAdaEv.sent.filter((m) => m instanceof Uint8Array).length === adaBinBeforeAw &&
        tBobEv.sent.filter((m) => m instanceof Uint8Array).length > bobBinBeforeAw &&
        h.activities === actBeforeAw,
      "room.tell must broadcast awareness to other tabs only without bumping activity"
    );

    const yClient = new DocSet();
    Y.applyUpdate(yClient.tree, Y.encodeStateAsUpdate(r1.room.doc.tree));
    const svBefore = Y.encodeStateVector(r1.room.doc.tree);
    textAt(yClient, "index.html")!.insert(0, "!");
    const upd = Y.encodeStateAsUpdate(yClient.tree, svBefore);
    const bobBinBeforeSync = tBobEv.sent.filter((m) => m instanceof Uint8Array).length;
    const actBeforeSync = h.activities;
    const reopenBeforeSync = h.reopenCalls;
    await Effect.runPromise(
      h.p.message(
        tAdaEv,
        roomMessage(MSG_SYNC, (w) => writeUpdate(w, upd))
      )
    );
    check(
      tBobEv.sent.filter((m) => m instanceof Uint8Array).length > bobBinBeforeSync &&
        h.activities > actBeforeSync &&
        h.reopenCalls === reopenBeforeSync,
      "open-room Yjs sync edit must broadcast to peers, bump activity, and never call reopen()"
    );

    // Malformed binary message on joined open-room connection closes (4400, "malformed message").
    const tBadOpen = makeSock({ id: "bo1", readOnly: false, epoch: null, person: { id: "bob", name: "Bob" }, events: false });
    h.socks.add(tBadOpen);
    h.p.join(tBadOpen);
    await Effect.runPromise(
      h.p.message(
        tBadOpen,
        roomMessage(MSG_AWARENESS, (w) => w.writeBytes(new Uint8Array([9, 9])))
      )
    );
    check(tBadOpen.closedCode === 4400 && tBadOpen.closedReason === "malformed message", "malformed open-room message must close 4400");
    h.p.closed(tBadOpen);
    h.socks.delete(tBadOpen);

    // Open-room writable shell title message must NOT call reopen().
    const tOpenShell = makeSock({ id: "os1", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, shell: true, events: true });
    h.socks.add(tOpenShell);
    h.p.join(tOpenShell);
    const reopenBeforeTitle = h.reopenCalls;
    await Effect.runPromise(h.p.message(tOpenShell, JSON.stringify({ type: "title", id: 3, title: "OpenTitle" })));
    check(h.reopenCalls === reopenBeforeTitle && h.lastTitle === "OpenTitle", "open-room shell title must not call reopen()");

    // of() & tag():
    // - via participant has act.via, act.grant, kind="agent", colorFor(id, true)
    // - person without avatar omits avatar key, kind="person"
    // - existing entry updates edits across all mine(), refreshes author only when (name!=id || avatar) && !sameAuthor, preserves grant unless passed
    const adaViaEntry = h.p.of({ id: "ada", name: "Ada" }, "bot");
    check(
      adaViaEntry.act.via === "bot" &&
        adaViaEntry.act.grant === "g9" &&
        adaViaEntry.author.kind === "agent" &&
        adaViaEntry.author.color === colorFor("ada", true),
      "of() via entry must preserve grant from join and build agent tag"
    );
    const bobEntry = h.p.of({ id: "bob", name: "Bob" });
    check(
      !Object.hasOwn(bobEntry.act, "via") &&
        !Object.hasOwn(bobEntry.act, "grant") &&
        bobEntry.author.kind === "person" &&
        !Object.hasOwn(bobEntry.author, "avatar"),
      "person entry without via/grant/avatar must omit those keys"
    );
    // Calling of() with login-only fallback (`name === id`, no avatar) must NOT overwrite "Bob" with "bob"!
    h.p.of({ id: "bob", name: "bob" });
    check(bobEntry.author.name === "Bob", "of() with name===id must not clobber real display name");
    // Calling of() with updated display name DOES refresh author, and passing grant sets act.grant (while omitting keeps it).
    h.p.of({ id: "bob", name: "Robert" }, null, undefined, "g-bob");
    h.p.of({ id: "bob", name: "Robert" });
    check(bobEntry.author.name === "Robert" && bobEntry.act.grant === "g-bob", "of() must update changed display name and preserve grant");
    // New entry inheriting mine[0].edits when edits=undefined, and false when no mine exists.
    const bobBot = h.p.of({ id: "bob", name: "Robert" }, "helper");
    const ghostEntry = h.p.of({ id: "ghost", name: "Ghost" });
    check(bobBot.canEdit() === true && ghostEntry.canEdit() === false, "of() must inherit mine[0].edits or default false");
    // Passing explicit edits updates ALL of mine(login).
    h.p.of({ id: "bob", name: "Robert" }, null, false);
    check(bobEntry.canEdit() === false && bobBot.canEdit() === false, "of() explicit edits must update every entry of login");
    h.p.of({ id: "bob", name: "Robert" }, null, true);

    // workspace() honors `this.open.only` ("index.html"): creating any other file is refused.
    const onlyWs = h.p.workspace(h.p.of({ id: "ada", name: "Ada" }));
    const onlyErr = await Effect.runPromise(Effect.flip(onlyWs.write("extra.txt", "blocked")));
    check(Boolean(onlyErr.message), "workspace() must honor opened(room, only) and refuse creating other files");

    // permissionsChanged():
    // - owner stays open, viewer in the room promoted to editor closes (4409, "may edit now": its doc lacks the files for
    //   editors only, and loads again), editor demoted to viewer closes (4408, "role changed")
    // - watcher with role="owner" and readOnly=true stays OPEN (NOT 4408!)
    // - role=null closes (4403, "not shared")
    // - server-only entries (`ghost` -> "owner", `srvEd` -> "editor", `srvVw` -> "viewer") updated, socket users NOT queried twice
    // - `{ type: "access" }` sent only to events:true sockets
    const srvEd = h.p.of({ id: "srved", name: "SrvEd" }, null, false);
    const srvVw = h.p.of({ id: "srvvw", name: "SrvVw" }, null, true);
    const roleCalls = new Map<string, number>();
    const roles: Record<string, Role | null> = {
      ada: "owner",
      bob: null,
      dee: "editor",
      ghost: "owner",
      srved: "editor",
      srvvw: "viewer",
    };
    tAdaEv.sent.length = 0;
    tAdaNoEv.sent.length = 0;
    await h.p.permissionsChanged(async (who) => {
      roleCalls.set(who.login, (roleCalls.get(who.login) ?? 0) + 1);
      return roles[who.login] ?? null;
    });
    check(
      tAdaEv.closedCode === null &&
        tAdaWatch.closedCode === null &&
        tBobEv.closedCode === 4403 &&
        tBobEv.closedReason === "not shared" &&
        tRoView.closedCode === 4409 &&
        tRoView.closedReason === "may edit now" &&
        ghostEntry.canEdit() === true &&
        srvEd.canEdit() === true &&
        srvVw.canEdit() === false &&
        roleCalls.get("ada") === 2 &&
        roleCalls.get("ghost") === 1 &&
        roleCalls.get("srved") === 1 &&
        jsonMsgs(tAdaEv).some((m) => m.type === "access") &&
        jsonMsgs(tAdaNoEv).length === 0,
      "permissionsChanged role transitions, watcher exemption, server-only entries, and access broadcast failed"
    );

    // closed(): closing last writable socket calls left() even while readOnly remains; closing remaining readOnly NEVER calls left()!
    h.resetCounters();
    h.p.closed(tAdaEv);
    h.p.closed(tAdaNoEv);
    h.p.closed(tAdaVia);
    h.p.closed(tBobEv);
    const leftBeforeLastWritable = h.leftCalls;
    h.p.closed(tRelayShell);
    const leftAfterLastWritable = h.leftCalls;
    h.p.closed(tSameEpoch);
    check(
      leftBeforeLastWritable === 0 && leftAfterLastWritable === 1 && h.leftCalls === 1,
      "closing last writable socket must call host.left() once and closing readOnly socket must never call host.left()"
    );

    // 3. Multi-agent undo/redo/undoTurn, save on changes:true vs skip on changes:false, done() while running vs waiting vs resting,
    //    presence busy/activity/cursor, and stale room awareness after detach()!
    const h2 = makeHarness();
    const r2 = await makeRoom(scope, { "index.html": "<p>base</p>", "other.txt": "orig" });
    h2.open = true;
    h2.p.opened(r2.room, null);
    const sh2 = makeSock({ id: "sh2", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, shell: true, events: true });
    h2.socks.add(sh2);
    h2.p.join(sh2);

    check(h2.p.working() === false, "working() must be false before any calls");

    const adaHuman = h2.p.of({ id: "ada", name: "Ada" }, null, true);
    const adaBot1 = h2.p.of({ id: "ada", name: "Ada" }, "bot1", true);
    const adaBot2 = h2.p.of({ id: "ada", name: "Ada" }, "bot2", true);
    const roBot = h2.p.of({ id: "ro", name: "Ro" }, "bot", false);

    // changes:false on read-only participant succeeds, returns answer, does NOT save.
    r2.resetSaves();
    const roRead = await h2.p.during(roBot, { turn: null, activity: "reading", changes: false }, async () => "read-ok");
    check(roRead === "read-ok" && r2.saves === 0, "during({ changes: false }) must allow read-only, skip save, and return answer");
    h2.p.done(roBot);

    // Human participant with changes:true saves, creates no undo history, sends no undoable event, and adds no agent presence!
    sh2.sent.length = 0;
    r2.resetSaves();
    await h2.p.during(adaHuman, { turn: null, activity: "saving", changes: true }, async () => {
      await Effect.runPromise(h2.p.workspace(adaHuman).write("index.html", "<p>h1</p>"));
      h2.p.edited(adaHuman, "index.html", 0);
    });
    check(
      r2.saves === 1 &&
        h2.p.undoable("ada").count === 0 &&
        !jsonMsgs(sh2).some((m) => m.type === "undoable") &&
        !jsonMsgs(sh2).some((m) => m.type === "presence"),
      "human during({ changes: true }) must save without creating agent undo/undoable/presence"
    );

    // Dirty room (direct write without save) + during({ changes: false }) must NOT call room.save!
    await Effect.runPromise(h2.p.workspace(adaHuman).write("index.html", "<p>dirty</p>"));
    r2.resetSaves();
    await h2.p.during(adaBot1, { turn: null, activity: "inspect", changes: false }, async () => "ok");
    check(r2.saves === 0, "during({ changes: false }) on dirty room must not call room.save");
    h2.p.done(adaBot1);

    // Check undoable() when no turn exists yet (`turn === null`).
    check(h2.p.undoable("bob").turn === null, "undoable() must return turn:null when user has no turn");

    // Bot1: turn-0 makes 1 edit (baseline so turn-1 starts at e.turn.from === 1 > 0!).
    await h2.p.during(adaBot1, { turn: "turn-0", activity: "init", changes: true }, async () => {
      await Effect.runPromise(h2.p.workspace(adaBot1).write("index.html", "<p>t0</p>"));
      h2.p.edited(adaBot1, "index.html", 3);
    });
    // While waiting after during, presence shows busy:true, activity:"working"; calling done() mid-call must NOT cut version yet.
    const waitPres = ((jsonMsgs(sh2).at(-1)?.list ?? []) as ShellPresence[]).find((x) => x.user.via === "bot1");
    check(waitPres?.busy === true && waitPres.activity === "working", "waiting agent presence must show busy:true and activity:'working'");

    // Start turn-1 while waiting (exercises "stop" timer effect + "mark" effect!).
    // Call done(adaBot1) mid-during (calls > 0) -> must NOT cut version mid-call!
    const cutsBeforeTurn1 = h2.cutCalls;
    let cutsAfterMidDone = -1;
    let busyInDuring: ShellPresence | undefined;
    await h2.p.during(adaBot1, { turn: "turn-1", activity: "editing-a", changes: true }, async () => {
      busyInDuring = ((jsonMsgs(sh2).at(-1)?.list ?? []) as ShellPresence[]).find((x) => x.user.via === "bot1");
      h2.p.done(adaBot1);
      cutsAfterMidDone = h2.cutCalls;
      await Effect.runPromise(h2.p.workspace(adaBot1).write("index.html", "<p>t1a</p>"));
      h2.p.edited(adaBot1, "index.html", 5);
    });
    check(
      busyInDuring?.busy === true && busyInDuring.activity === "editing-a" && cutsAfterMidDone === cutsBeforeTurn1 + 1,
      "during must broadcast custom activity, cut once on mark, and ignore done() while calls > 0"
    );

    // Second edit in turn-1 on another file ("other.txt"), then move edited() caret to "index.html".
    await h2.p.during(adaBot1, { turn: "turn-1", activity: "editing-b", changes: true }, async () => {
      await Effect.runPromise(h2.p.workspace(adaBot1).write("other.txt", "t1b"));
      h2.p.edited(adaBot1, "other.txt", 3);
      h2.p.edited(adaBot1, "index.html", 2);
    });
    const afterEditPres = ((jsonMsgs(sh2).at(-1)?.list ?? []) as ShellPresence[]).find((x) => x.user.via === "bot1");
    check(
      afterEditPres?.cursorPath === "index.html" && jsonMsgs(sh2).some((m) => m.type === "undoable" && m.count === 3 && m.redo === 0),
      "edited() must update cursor presence to edited path and push undoable event"
    );

    // done() while waiting stops timer, ends work (busy:false, activity:null), and cuts version ONCE (not twice!).
    const cutsBeforeDone = h2.cutCalls;
    h2.p.done(adaBot1);
    const doneVer = await h2.p.lastTurn(adaBot1);
    const restPres = ((jsonMsgs(sh2).at(-1)?.list ?? []) as ShellPresence[]).find((x) => x.user.via === "bot1");
    check(
      h2.cutCalls === cutsBeforeDone + 1 && doneVer === `v${h2.cutCalls}` && restPres?.busy === false && restPres.activity === null,
      "done() from waiting must cut version once, return it from lastTurn(), and clear busy/activity"
    );

    // Second done() while already resting (`!effects.includes("ended") && calls == 0`) cuts version and updates lastTurn.
    h2.p.done(adaBot1);
    const doneVer2 = await h2.p.lastTurn(adaBot1);
    check(
      h2.cutCalls === cutsBeforeDone + 2 && doneVer2 === `v${h2.cutCalls}`,
      "done() while resting must cut version and update lastTurn"
    );

    // Bot2 makes a newer edit so replay("ada", "undo") must pick Bot2 first (STEP ordering via stack-item-added)!
    await h2.p.during(adaBot2, { turn: null, activity: "bot2", changes: true }, async () => {
      await Effect.runPromise(h2.p.workspace(adaBot2).write("other.txt", "t2"));
      h2.p.edited(adaBot2, "other.txt", 2);
      h2.p.edited(adaBot2, "missing.txt", 0);
    });
    h2.p.done(adaBot2);

    const uBefore = h2.p.undoable("ada");
    check(
      uBefore.count === 4 &&
        uBefore.redo === 0 &&
        uBefore.turn !== null &&
        uBefore.turn.changes === 2 &&
        uBefore.turn.files.join(",") === "index.html,other.txt",
      `undoable() multi-turn count/changes/files mismatch: ${JSON.stringify(uBefore)}`
    );

    // Undo TWO steps (bot2 + bot1's last step -> redo=2), then redo ONE step -> redo MUST stay 1 (kills `undo.redoing = false` clearing redoStack)!
    const undoBot2 = h2.p.replay("ada", "undo");
    const uAfterBot2Undo = h2.p.undoable("ada");
    check(
      undoBot2.ok === true && r2.room.text("other.txt") === "t1b" && uAfterBot2Undo.count === 3 && uAfterBot2Undo.redo === 1,
      `replay undo must undo newest agent (bot2) and set redo=1 (got ${JSON.stringify(uAfterBot2Undo)})`
    );
    const undoBot1Step = h2.p.replay("ada", "undo");
    check(undoBot1Step.ok === true && h2.p.undoable("ada").redo === 2, "second undo must raise redo count to 2");
    const redoFirst = h2.p.replay("ada", "redo");
    check(
      redoFirst.ok === true && h2.p.undoable("ada").redo === 1 && h2.p.undoable("ada").count === 3,
      "redo of one step from 2-deep redo stack must leave redo=1"
    );
    const redoSecond = h2.p.replay("ada", "redo");
    check(redoSecond.ok === true && r2.room.text("other.txt") === "t2" && h2.p.undoable("ada").redo === 0, "second redo must restore t2");

    // Undo Bot2 again, then revoke ada's edit permission -> BOTH replay AND undoTurn must refuse!
    h2.p.replay("ada", "undo");
    h2.p.of({ id: "ada", name: "Ada" }, null, false);
    const refusedUndo = h2.p.replay("ada", "undo");
    const refusedUndoTurn = h2.p.undoTurn("ada");
    check(
      refusedUndo.ok === false && typeof refusedUndo.why === "string" && refusedUndo.why.length > 0 && refusedUndoTurn === 0,
      "replay and undoTurn must refuse when user is read-only"
    );
    h2.p.of({ id: "ada", name: "Ada" }, null, true);

    // undoTurn("ada") must undo ONLY turn-1's 2 steps (stopping at e.turn.from === 1), keeping turn-0's "<p>t0</p>"!
    const undoneTurn = h2.p.undoTurn("ada");
    check(
      undoneTurn === 2 && r2.room.text("index.html") === "<p>t0</p>" && r2.room.text("other.txt") === "orig",
      `undoTurn must stop at e.turn.from=1 (undid ${undoneTurn}, index=${r2.room.text("index.html")})`
    );

    // Calling detach() with an active timer (waiting state) cleans up without error, and old room awareness updates do NOT broadcast!
    await h2.p.during(adaBot1, { turn: "turn-2", activity: "wait", changes: false }, async () => {});
    h2.p.detach();
    const r3 = await makeRoom(scope, { "index.html": "<p>r3</p>" });
    h2.p.opened(r3.room, null);
    sh2.sent.length = 0;
    r2.room.awareness.setLocalState({ user: { user: "stale", name: "Stale", color: "#000", kind: "person" } });
    check(sh2.sent.length === 0, "awareness update on detached old room must not broadcast to shells");

    // Empty shells resets lastShellPresence so a newly added shell receives presence later.
    h2.socks.clear();
    r3.room.awareness.setLocalState({ user: { user: "ada", name: "Ada", color: "#000", kind: "person" } });
    const sh3 = makeSock({ id: "sh3", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, shell: true, events: true });
    h2.socks.add(sh3);
    r3.room.awareness.setLocalState({ user: { user: "ada", name: "Ada", color: "#000", kind: "person" } });
    check(
      jsonMsgs(sh3).some((m) => m.type === "presence"),
      "shell presence cache must reset when no shells are connected"
    );
    h2.p.detach();
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
}
