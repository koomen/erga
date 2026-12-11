// Oracles for Participants lifecycle, shell/watcher sockets, presence, undo/redo/turns, and permissions.
// Owned modules: document/room/participants.ts, document/room/ends.ts.

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { Arbitrary, Schema } from "effect";
import { PING, PONG } from "../../../contracts/room/socket.ts";
import { Encoder, MSG_AWARENESS, MSG_SYNC, roomMessage, writeUpdate } from "../../../contracts/room/yjs.ts";
import type { Role } from "../../../document/model/access.ts";
import {
  Participants,
  RESTING,
  step as workStep,
  working,
  type Tab,
  type TabSocket,
  type Work,
  type WorkEvent,
} from "../../../document/room/participants.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";
import type { Author } from "../../../shared/author.ts";
import { defineOracle, differs, pass, violation, type Observation, type OracleTarget } from "../index.ts";
import { checkParticipantsBoundaries } from "./participants-checks.ts";
import { toyWorkStep, toyWorking } from "./toy.ts";

const runSyncModel = <H>(target: OracleTarget<H>, plan: H): Observation[] => {
  const trace: Observation[] = [];
  target.drive(plan, (checkpoint, value) => {
    if (checkpoint !== "reach") trace.push({ checkpoint, value });
  });
  return trace;
};
const publicTrace = (trace: readonly Observation[]) => trace.filter((o) => o.checkpoint !== "reach");

const ParticipantsOpsSchema = Schema.Struct({
  newRole: Schema.Literals(["viewer", "none"]),
  spoofNull: Schema.Boolean,
});
type ParticipantsOps = typeof ParticipantsOpsSchema.Type;

const realParticipantsTarget: OracleTarget<ParticipantsOps> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    interface FakeSock extends TabSocket {
      tab: Tab;
      closedCode: number | null;
      sent: (string | Uint8Array)[];
    }
    const makeSock = (tab: Tab): FakeSock => ({
      tab,
      closedCode: null,
      sent: [],
      send(m) {
        this.sent.push(m);
      },
      close(code) {
        this.closedCode = code ?? 1000;
        socks.delete(this);
      },
    });
    const socks = new Set<FakeSock>();
    let open = false;
    let reopenOk = false;
    let viewedRes: { ver: string; digests?: Record<string, string> } | null = null;
    let cutCalls = 0;
    let leftCalls = 0;
    let activities = 0;
    let lastTitle = "";
    let joinedCalls = 0;

    const participants = new Participants<FakeSock>(
      {
        all: () => [...socks],
        tabOf: (s) => s.tab,
        keep: (s, t) => {
          s.tab = t;
        },
      },
      {
        isOpen: () => open,
        reopen: () => Effect.succeed(reopenOk),
        activity: () => {
          activities++;
        },
        viewed: () => Effect.succeed(viewedRes),
        greet: (tell) => tell({ ver: "v-open", digests: { "index.html": "d1" } }),
        avatarOf: (p) => (p.id === "ada" ? "https://example.com/ada.png" : undefined),
        hello: async () => ({ type: "hello" }),
        joined: (send) => {
          joinedCalls++;
          send({ type: "uploads", files: {} });
        },
        left: () => {
          leftCalls++;
        },
        cutVersion: async () => {
          cutCalls++;
          return `v${cutCalls}`;
        },
        setTitle: async (t) => {
          lastTitle = t;
          return true;
        },
      }
    );

    const encAw = (client: number, clock: number, state: unknown) => {
      const e = new Encoder();
      e.writeUint(1);
      e.writeUint(client);
      e.writeUint(clock);
      e.writeString(JSON.stringify(state));
      return roomMessage(MSG_AWARENESS, (w) => w.writeBytes(e.toBytes()));
    };

    // 1. Watch while closed: null when viewed()=null; sends view greet without opening when viewed() present.
    const watchTab: Tab = { id: "t-watch", readOnly: true, epoch: null, person: { id: "guest", name: "Guest" }, watch: true, events: true };
    const watchNull = await Effect.runPromise(participants.watch(watchTab, () => makeSock(watchTab)));
    viewedRes = { ver: "v-closed", digests: { "index.html": "d0" } };
    const watchClosedSock = await Effect.runPromise(participants.watch(watchTab, () => makeSock(watchTab)));
    const watchClosedOk =
      watchNull === null &&
      watchClosedSock != null &&
      watchClosedSock.sent.some((m) => typeof m === "string" && JSON.parse(m).ver === "v-closed");

    // 2. Closed-room presence anti-spoof, rich ShellPresence fields, malformed close 4400, closed-tab cleanup, PING/PONG, and reopen 4404.
    const adaWs = makeSock({ id: "t-ada", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, events: true, comments: true });
    const bobWs = makeSock({ id: "t-bob", readOnly: false, epoch: null, person: { id: "bob", name: "Bob" }, events: true });
    const shellWs = makeSock({
      id: "t-shell",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      events: true,
      shell: true,
    });
    const roShellWs = makeSock({
      id: "t-ro-shell",
      readOnly: true,
      epoch: null,
      person: { id: "bo", name: "Bo" },
      events: true,
      shell: true,
    });
    socks.add(adaWs);
    socks.add(bobWs);
    socks.add(shellWs);
    socks.add(roShellWs);

    // PING -> PONG
    await Effect.runPromise(participants.message(adaWs, PING));
    const pongOk = adaWs.sent.includes(PONG);

    // Rich closed presence fields (busy, activity, cursor.path+anchor, active, tab)
    await Effect.runPromise(
      participants.message(
        adaWs,
        encAw(111, 1, {
          user: { name: "Spoof" },
          busy: true,
          activity: "editing",
          cursor: { path: "index.html", anchor: { type: 1 } },
          active: 12345,
          tab: "tab-1",
        })
      )
    );
    const bobFrame = plan.spoofNull ? encAw(111, 2, null) : encAw(111, 2, { user: { name: "Bob" }, cursor: null });
    const adaBefore = adaWs.sent.length;
    await Effect.runPromise(participants.message(bobWs, bobFrame));
    const bobBlocked = adaWs.sent.length === adaBefore;
    const shellBinaryCount = shellWs.sent.filter((m) => m instanceof Uint8Array).length;
    const shellPresenceMsgs = shellWs.sent
      .filter((m): m is string => typeof m === "string")
      .map(
        (s) =>
          JSON.parse(s) as {
            type?: string;
            list?: {
              client: number;
              user: Author;
              busy?: boolean;
              activity?: string | null;
              cursorPath?: string | null;
              activeAt?: number;
              tab?: string;
            }[];
          }
      )
      .filter((m) => m.type === "presence");
    const adaPres = shellPresenceMsgs.at(-1)?.list?.find((p) => p.client === 111);
    const shellHasAdaOnly =
      adaPres != null &&
      adaPres.user.user === "ada" &&
      adaPres.user.avatar === "https://example.com/ada.png" &&
      adaPres.busy === true &&
      adaPres.activity === "editing" &&
      adaPres.cursorPath === "index.html" &&
      adaPres.activeAt === 12345 &&
      adaPres.tab === "tab-1";

    // Closed-room malformed awareness closes socket 4400; non-awareness when reopen=false closes 4404.
    const badAwWs = makeSock({ id: "t-badaw", readOnly: false, epoch: null, person: { id: "cal", name: "Cal" }, events: false });
    socks.add(badAwWs);
    await Effect.runPromise(
      participants.message(
        badAwWs,
        roomMessage(MSG_AWARENESS, (w) => w.writeBytes(new Uint8Array([9, 9])))
      )
    );
    const deadSyncWs = makeSock({ id: "t-dead", readOnly: false, epoch: null, person: { id: "cal", name: "Cal" }, events: false });
    socks.add(deadSyncWs);
    await Effect.runPromise(
      participants.message(
        deadSyncWs,
        roomMessage(MSG_SYNC, (w) => writeUpdate(w, new Uint8Array([0])))
      )
    );
    // Closed tab with presence clears presence on closed().
    const tempPresWs = makeSock({ id: "t-tmp", readOnly: false, epoch: null, person: { id: "bob", name: "Bob" }, events: false });
    socks.add(tempPresWs);
    await Effect.runPromise(participants.message(tempPresWs, encAw(222, 1, { user: { name: "Bob" } })));
    participants.closed(tempPresWs);
    socks.delete(tempPresWs);
    const closedCleanupOk =
      badAwWs.closedCode === 4400 && deadSyncWs.closedCode === 4404 && Object.keys(tempPresWs.tab.presence ?? {}).length === 0;

    // tabsOf & commentsChanged & tell routing
    participants.commentsChanged();
    const commentsOk =
      adaWs.sent.some((m) => typeof m === "string" && m.startsWith("{") && JSON.parse(m).type === "comments") &&
      !bobWs.sent.some((m) => typeof m === "string" && m.startsWith("{") && JSON.parse(m).type === "comments") &&
      participants.tabsOf("ada").length === 2;

    // 3. Open room -> attach (including stale epoch 4409), shell title rename (writable ok, readonly ignored, bad JSON ignored), watch while open, during/undo/redo/undoTurn, permissionsChanged, last-editor left(), detach().
    const storeData = new Map<string, Uint8Array>([["index.html", new TextEncoder().encode("<p>hi</p>")]]);
    const fileLayer = Layer.succeed(FileStore, {
      list: Effect.sync(() => [...storeData.keys()]),
      read: (p) => Effect.sync(() => storeData.get(p) ?? null),
      write: (p, text) => Effect.sync(() => void storeData.set(p, new TextEncoder().encode(text))),
      remove: (p) => Effect.sync(() => void storeData.delete(p)),
    });
    const scope = Effect.runSync(Scope.make());
    try {
      const room = await Effect.runPromise(
        Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
          Effect.provide(StateStore.none.pipe(Layer.provideMerge(fileLayer))),
          Scope.provide(scope)
        )
      );
      open = true;
      reopenOk = true;
      participants.opened(room, null);
      const staleWs = makeSock({ id: "t-stale", readOnly: false, epoch: "wrong-epoch", person: { id: "ada", name: "Ada" }, events: false });
      socks.add(staleWs);
      participants.attach();
      const staleClosed4409 = staleWs.closedCode === 4409;

      // Shell title message (writable acks true, readonly ignored, invalid JSON ignored)
      await Effect.runPromise(participants.message(shellWs, "{not json"));
      await Effect.runPromise(participants.message(roShellWs, JSON.stringify({ type: "title", id: 2, title: "No" })));
      await Effect.runPromise(participants.message(shellWs, JSON.stringify({ type: "title", id: 7, title: "New Title" })));
      const shellTitleOk =
        lastTitle === "New Title" &&
        shellWs.sent.some(
          (m) => typeof m === "string" && JSON.parse(m).type === "title-ack" && JSON.parse(m).id === 7 && JSON.parse(m).ok === true
        ) &&
        !roShellWs.sent.some((m) => typeof m === "string" && JSON.parse(m).type === "title-ack");

      // Open watch sends greet
      const openWatchSock = await Effect.runPromise(participants.watch(watchTab, () => makeSock(watchTab)));
      const openWatchOk = openWatchSock != null && openWatchSock.sent.some((m) => typeof m === "string" && JSON.parse(m).ver === "v-open");

      // Open-room during(), workspace(), edited(), working(), undoable(), replay(undo/redo), undoTurn()
      const adaAgent = participants.of({ id: "ada", name: "Ada" }, "their agent", true);
      let workingInside = false;
      await participants.during(adaAgent, { turn: "turn-1", activity: "editing index.html", changes: true }, async () => {
        workingInside = participants.working();
        const ws = participants.workspace(adaAgent);
        await Effect.runPromise(ws.write("index.html", "<p>v2</p>"));
        participants.edited(adaAgent, "index.html", 5);
      });
      await participants.during(adaAgent, { turn: "turn-1", activity: "editing again", changes: true }, async () => {
        const ws = participants.workspace(adaAgent);
        await Effect.runPromise(ws.write("index.html", "<p>v3</p>"));
        participants.edited(adaAgent, "index.html", 5);
      });
      const u1 = participants.undoable("ada");
      const undone1 = participants.replay("ada", "undo");
      const afterUndo1 = room.text("index.html");
      const uAfterUndo1 = participants.undoable("ada");
      if (uAfterUndo1.count !== 1 || uAfterUndo1.redo !== 1) {
        throw new Error(`undo must move step to redo stack (got count=${uAfterUndo1.count}, redo=${uAfterUndo1.redo})`);
      }
      const redone1 = participants.replay("ada", "redo");
      const afterRedo1 = room.text("index.html");
      const turnUndoneCount = participants.undoTurn("ada");
      const afterUndoTurn = room.text("index.html");
      const emptyUndo = participants.replay("ada", "undo");

      // Read-only participant refused by during({ changes: true })
      const roAgent = participants.of({ id: "ro", name: "Ro" }, "their agent", false);
      let roRefused = false;
      try {
        await participants.during(roAgent, { turn: null, activity: "edit", changes: true }, async () => {});
      } catch {
        roRefused = true;
      }

      const undoWorkflowOk =
        workingInside &&
        u1.count === 2 &&
        u1.turn?.changes === 2 &&
        u1.turn.files.includes("index.html") &&
        undone1.ok &&
        afterUndo1 === "<p>v2</p>" &&
        redone1.ok &&
        afterRedo1 === "<p>v3</p>" &&
        turnUndoneCount === 2 &&
        afterUndoTurn === "<p>hi</p>" &&
        !emptyUndo.ok &&
        roRefused;

      // permissionsChanged updates Entry.canEdit() & closes downgraded socket; done() cuts version when resting.
      const boWs = makeSock({
        id: "t-bo",
        readOnly: false,
        epoch: null,
        person: { id: "bo", name: "Bo" },
        events: true,
        who: { login: "bo" },
      });
      socks.add(boWs);
      participants.join(boWs, boWs.tab);
      const boEntry = participants.of({ id: "bo", name: "Bo" });
      const boAgent = participants.of({ id: "bo", name: "Bo" }, "their agent");
      const newRole: Role | null = plan.newRole === "none" ? null : "viewer";
      // Two who may comment, and hear when the comments change: cy loses the role with bo, di keeps it. And ed, who
      // only reads and hears of no comments, before and after.
      const [cyWs, diWs, edWs] = ["cy", "di", "ed"].map((id) =>
        makeSock({
          id: `t-${id}`,
          readOnly: true,
          epoch: null,
          person: { id, name: id },
          events: true,
          ...(id == "ed" ? {} : { comments: true }),
          who: { login: id },
        })
      );
      for (const ws of [cyWs!, diWs!, edWs!]) {
        socks.add(ws);
        participants.join(ws, ws.tab);
      }
      // And fy's page that only watches (it joins no room), which asked for the comments too: it goes as cy's does.
      const fyWs = makeSock({
        id: "t-fy",
        readOnly: true,
        epoch: null,
        person: { id: "fy", name: "fy" },
        events: true,
        watch: true,
        comments: true,
        who: { login: "fy" },
      });
      socks.add(fyWs);
      await participants.permissionsChanged(async (w) =>
        w.login === "bo" || w.login === "cy" || w.login === "fy"
          ? newRole
          : w.login === "di"
            ? "commenter"
            : w.login === "ed"
              ? "viewer"
              : "owner"
      );
      const cutsBeforeDone = cutCalls;
      participants.done(boAgent);
      await participants.lastTurn(boAgent);

      // Closing non-last editable socket does NOT call left(); closing last editable socket DOES call left().
      const leftBefore = leftCalls;
      participants.closed(boWs);
      participants.closed(bobWs);
      const leftAfterNotLast = leftCalls;
      participants.closed(adaWs);
      const leftAfterLast = leftCalls;
      participants.detach();
      if (plan.newRole === "viewer" && plan.spoofNull) {
        await checkParticipantsBoundaries();
      }

      observe("out", {
        bobBlocked,
        shellBinaryCount,
        shellHasAdaOnly,
        socketClosedCode: boWs.closedCode,
        // One who may no longer comment joins again, to hear of the comments no more; one who still may stays.
        commenterClosedCode: cyWs!.closedCode,
        keptCommenterClosedCode: diWs!.closedCode,
        viewerClosedCode: edWs!.closedCode,
        watcherClosedCode: fyWs.closedCode,
        entryCanEdit: boEntry.canEdit(),
        agentCanEdit: boAgent.canEdit(),
        doneCutVersion: cutCalls === cutsBeforeDone + 1,
        extraOk:
          watchClosedOk &&
          pongOk &&
          closedCleanupOk &&
          commentsOk &&
          staleClosed4409 &&
          shellTitleOk &&
          openWatchOk &&
          undoWorkflowOk &&
          leftAfterNotLast === leftBefore &&
          leftAfterLast === leftBefore + 1 &&
          joinedCalls >= 1 &&
          activities >= 1,
      });
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
};

defineOracle<
  ParticipantsOps,
  ParticipantsOps,
  {
    bobBlocked: boolean;
    shellBinaryCount: number;
    shellHasAdaOnly: boolean;
    socketClosedCode: number;
    entryCanEdit: boolean;
    agentCanEdit: boolean;
    doneCutVersion: boolean;
    extraOk: boolean;
  }
>({
  id: "room.participants-permissions-presence-and-done",
  owns: ["document/room/participants.ts"],
  law: {
    id: "room.participants-permissions-presence-and-done",
    statement:
      "Participants handles closed/open watch, closed presence anti-spoof and shell JSON presence, stale-epoch 4409, shell title rename, during/undo/redo/undoTurn, permissionsChanged revocation, done() version cuts, and last-editor left().",
    authority: "document/room/participants.ts",
  },
  arbitrary: Arbitrary.schema(ParticipantsOpsSchema),
  histories: {
    fixedSeeds: [0],
    runs: 8,
    fixed: [
      { name: "downgrade-viewer-and-null-spoof", history: { newRole: "viewer", spoofNull: true } },
      { name: "revoke-none-and-overwrite-spoof", history: { newRole: "none", spoofNull: false } },
    ],
  },
  targets: [realParticipantsTarget],
  model: (plan) => ({
    bobBlocked: true,
    shellBinaryCount: 0,
    shellHasAdaOnly: true,
    socketClosedCode: plan.newRole === "none" ? 4403 : 4408,
    commenterClosedCode: plan.newRole === "none" ? 4403 : 4408,
    keptCommenterClosedCode: null,
    viewerClosedCode: null,
    watcherClosedCode: plan.newRole === "none" ? 4403 : 4408,
    entryCanEdit: false,
    agentCanEdit: false,
    doneCutVersion: true,
    extraOk: true,
  }),
  check: (_p, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "out")?.value;
    if (!got) return violation("room.participants-permissions-presence-and-done", "out", "missing observation");
    return differs("room.participants-permissions-presence-and-done", "out", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-stale-canEdit-after-downgrade",
      law: "room.participants-permissions-presence-and-done",
      history: "downgrade-viewer-and-null-spoof",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), entryCanEdit: true } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 1b. A tab whose sign-in has ended (`Tab.ends`): nothing more to it, nothing more from it, and it closes.
//     An agent's tab: the server is asked for its token's end now, and a renewed one keeps the tab.
// ============================================================================

const SignInEndSchema = Schema.Struct({
  /** The tab's sign-in: with no end, or an end one hour after the tab opens. */
  ends: Schema.Boolean,
  /** The clock at what happens next, from the sign-in's end (ms). */
  at: Schema.Literals([-1, 0, 1]),
  kind: Schema.Literals(["room", "shell", "watch"]),
  how: Schema.Literals(["says", "edit", "event", "tell", "comments", "presence", "wakes"]),
  /** The tab is an agent's, opened with a token, and what the server says of that token at the end the tab knew. */
  agent: Schema.Literals(["no", "renewed", "ended", "fails"]),
});
type SignInEnd = typeof SignInEndSchema.Type;
interface SignInEndOut {
  /** Whether the tab heard anything from then on: of what happened, or of the event for every tab that follows it. */
  heard: boolean;
  /** Its answers (to "are you there?") and the events for every tab that it heard from then on, in order. */
  events: string[];
  /** Its close code and reason. */
  closed: string | null;
  /** How often the server was asked for its token's end. */
  asked: 0 | 1 | "more";
  /** The end kept with the tab, and whether the tab is else as it was. */
  end: number | null;
  same: boolean;
  /** An hour on, at a renewed token's end: whether it hears the event then, and its close code and reason. */
  later: { heard: boolean; closed: string | null };
  /** A tab of the same room with no end: it hears the event, and stays. */
  otherFine: boolean;
}

const realSignInEndTarget: OracleTarget<SignInEnd> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    interface FakeSock extends TabSocket {
      tab: Tab;
      closedCode: string | null;
      sent: (string | Uint8Array)[];
    }
    const socks = new Set<FakeSock>();
    const makeSock = (tab: Tab): FakeSock => ({
      tab,
      closedCode: null,
      sent: [],
      send(m) {
        this.sent.push(m);
      },
      close(code, reason) {
        this.closedCode = `${code} ${reason}`;
        socks.delete(this);
      },
    });
    const participants = new Participants<FakeSock>(
      { all: () => [...socks], tabOf: (s) => s.tab, keep: (s, t) => void (s.tab = t) },
      {
        isOpen: () => true,
        reopen: () => Effect.succeed(true),
        activity: () => {},
        viewed: () => Effect.succeed({ ver: "v" }),
        greet: (tell) => tell({ ver: "v-open" }),
        avatarOf: () => undefined,
        // The token of Bo's agent: renewed for one hour more, ended, or the server does not answer (no renewal then).
        grantEnds: async (login, grant) => {
          asked++;
          if (plan.agent == "fails") throw new Error("no database");
          return plan.agent == "renewed" && login == "bo" && grant == "g1" && clock < END + HOUR ? END + HOUR : null;
        },
        hello: async () => ({ type: "hello" }),
        joined: (send) => send({ type: "uploads", files: {} }),
        left: () => {},
        cutVersion: async () => "v1",
        setTitle: async () => true,
      }
    );
    const storeData = new Map<string, Uint8Array>([["index.html", new TextEncoder().encode("<p>hi</p>")]]);
    const fileLayer = Layer.succeed(FileStore, {
      list: Effect.sync(() => [...storeData.keys()]),
      read: (p) => Effect.sync(() => storeData.get(p) ?? null),
      write: (p, text) => Effect.sync(() => void storeData.set(p, new TextEncoder().encode(text))),
      remove: (p) => Effect.sync(() => void storeData.delete(p)),
    });
    const END = 1_800_000_000_000;
    const HOUR = 3_600_000;
    let asked = 0;
    const realNow = Date.now;
    let clock = END - HOUR;
    Date.now = () => clock;
    const scope = Effect.runSync(Scope.make());
    // The close waits for the work at hand (a microtask), and a hello and the server's answer for their promises.
    const settled = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    try {
      const room = await Effect.runPromise(
        Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
          Effect.provide(StateStore.none.pipe(Layer.provideMerge(fileLayer))),
          Scope.provide(scope)
        )
      );
      participants.opened(room, null);
      const bo = { id: "bo", name: "Bo" };
      const other = makeSock({
        id: "t-ada",
        readOnly: false,
        epoch: null,
        person: { id: "ada", name: "Ada" },
        events: true,
        comments: true,
      });
      socks.add(other);
      participants.join(other, other.tab);
      const subject = makeSock({
        id: "t-bo",
        readOnly: plan.kind == "watch",
        epoch: null,
        person: bo,
        events: true,
        comments: true,
        ...(plan.kind == "shell" ? { shell: true } : plan.kind == "watch" ? { watch: true } : {}),
        ...(plan.ends ? { ends: END } : {}),
        ...(plan.agent != "no" ? { via: "their agent", grant: "g1", who: { login: "Bo" } } : {}),
      });
      socks.add(subject);
      // It opens an hour before its sign-in's end, but one that sleeps through it: that one joins as the document wakes.
      if (plan.how != "wakes") participants.join(subject, subject.tab);
      await settled();
      const before = subject.sent.length;
      // (A tab that joins as the document wakes holds its history from then.)
      const rest = (tab: Tab) => JSON.stringify({ ...tab, ends: 0, ...(plan.how == "wakes" ? { epoch: null } : {}) });
      const was = rest(subject.tab);
      const otherBefore = other.sent.length;
      clock = END + plan.at;
      if (plan.how == "says") await Effect.runPromise(participants.message(subject, PING));
      else if (plan.how == "edit") {
        const agent = participants.of({ id: "ada", name: "Ada" }, "their agent", true);
        await participants.during(agent, { turn: null, activity: "editing", changes: true }, async () => {
          await Effect.runPromise(participants.workspace(agent).write("index.html", "<p>v2</p>"));
        });
      } else if (plan.how == "event") participants.tellAll({ type: "news" });
      else if (plan.how == "tell") participants.tell("bo", { type: "yours" });
      else if (plan.how == "comments") participants.commentsChanged();
      else if (plan.how == "presence") {
        const e = new Encoder();
        e.writeUint(1);
        e.writeUint(111);
        e.writeUint(1);
        e.writeString(JSON.stringify({ user: { name: "Ada" } }));
        await Effect.runPromise(
          participants.message(
            other,
            roomMessage(MSG_AWARENESS, (w) => w.writeBytes(e.toBytes()))
          )
        );
      } else participants.attach();
      // The next event comes while the server is asked, and one more after its answer.
      participants.tellAll({ type: "after" });
      await settled();
      participants.tellAll({ type: "after2" });
      await settled();
      const events = () =>
        subject.sent.flatMap((m) => {
          const type = typeof m != "string" ? "" : m.startsWith("{") ? String(JSON.parse(m).type) : m;
          return /^after|^late/.test(type) || m == PONG ? [type] : [];
        });
      const out = {
        heard: subject.sent.length > before,
        events: events(),
        closed: subject.closedCode,
        asked: asked > 1 ? ("more" as const) : (asked as 0 | 1),
        end: subject.tab.ends ?? null,
        same: rest(subject.tab) == was,
      };
      clock = END + HOUR;
      participants.tellAll({ type: "late" });
      await settled();
      observe("out", {
        ...out,
        later: { heard: events().includes("late"), closed: subject.closedCode },
        otherFine:
          other.closedCode == null &&
          other.sent.length > otherBefore &&
          other.sent.some((m) => typeof m == "string" && JSON.parse(m).type == "after"),
      } satisfies SignInEndOut);
    } finally {
      Date.now = realNow;
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
};

defineOracle<SignInEnd, SignInEnd, SignInEndOut>({
  id: "room.participants-sign-in-end",
  owns: ["document/room/participants.ts", "document/room/ends.ts"],
  law: {
    id: "room.participants-sign-in-end",
    statement:
      "A tab whose sign-in has ended (Tab.ends, at its very millisecond) hears nothing more of the room (an edit, presence, an event, its user's own, the comments, a hello as the document wakes) and says nothing more to it: it closes with 4401, no final code. A tab with no end, or whose end is to come, hears and says as before, and every other tab stays. An agent's tab past the end it knew: the server is asked one time for its token's end now, and what the room has for the tab waits for the answer. A renewed token keeps the tab, which hears all of it in order and is kept with the new end, until that end; an ended token closes it with 4403, and it heard nothing; an answer that fails is no renewal, and closes it the same. A browser's tab asks nothing.",
    authority: "document/room/ends.ts",
  },
  arbitrary: Arbitrary.schema(SignInEndSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      { name: "ended-room-tab-hears-no-edit", history: { ends: true, at: 0, kind: "room", how: "edit", agent: "no" } },
      { name: "ended-tab-says-nothing", history: { ends: true, at: 1, kind: "room", how: "says", agent: "no" } },
      {
        name: "a-millisecond-before-its-end-a-tab-hears-the-edit",
        history: { ends: true, at: -1, kind: "room", how: "edit", agent: "no" },
      },
      { name: "ended-shell-hears-no-presence", history: { ends: true, at: 0, kind: "shell", how: "presence", agent: "no" } },
      { name: "ended-viewer-hears-no-event", history: { ends: true, at: 1, kind: "watch", how: "event", agent: "no" } },
      { name: "ended-tab-joins-no-room-as-the-document-wakes", history: { ends: true, at: 0, kind: "room", how: "wakes", agent: "no" } },
      { name: "a-tab-with-no-end-stays", history: { ends: false, at: 1, kind: "shell", how: "tell", agent: "no" } },
      { name: "an-agent-whose-token-ended-hears-no-edit", history: { ends: true, at: 0, kind: "room", how: "edit", agent: "ended" } },
      { name: "an-agent-that-only-listens-hears-no-event", history: { ends: true, at: 1, kind: "room", how: "event", agent: "ended" } },
      { name: "an-agent-whose-token-was-renewed-hears-on", history: { ends: true, at: 0, kind: "room", how: "event", agent: "renewed" } },
      {
        name: "an-agent-whose-token-was-renewed-hears-the-edit",
        history: { ends: true, at: 0, kind: "room", how: "edit", agent: "renewed" },
      },
      { name: "an-agent-whose-token-was-renewed-says-on", history: { ends: true, at: 1, kind: "room", how: "says", agent: "renewed" } },
      {
        name: "an-agents-tab-closes-when-the-server-does-not-answer",
        history: { ends: true, at: 0, kind: "room", how: "event", agent: "fails" },
      },
      { name: "an-agent-before-its-end-asks-nothing", history: { ends: true, at: -1, kind: "watch", how: "event", agent: "renewed" } },
    ],
  },
  targets: [realSignInEndTarget],
  model: (plan) => {
    const END = 1_800_000_000_000;
    const over = plan.ends && plan.at >= 0;
    const asks = over && plan.agent != "no";
    const stays = !over || plan.agent == "renewed";
    const closed = stays ? null : plan.agent == "no" ? "4401 sign-in ended" : "4403 revoked";
    // An hour on every end has come, a renewed one too.
    const later = !plan.ends ? null : plan.agent == "no" ? "4401 sign-in ended" : "4403 revoked";
    return {
      heard: stays,
      events: !stays ? [] : plan.how == "says" ? [PONG, "after", "after2"] : ["after", "after2"],
      closed,
      asked: asks ? 1 : 0,
      end: !plan.ends ? null : asks && plan.agent == "renewed" ? END + 3_600_000 : END,
      same: true,
      later: { heard: later == null, closed: later },
      otherFine: true,
    };
  },
  check: (_p, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "out")?.value;
    if (!got) return violation("room.participants-sign-in-end", "out", "missing observation");
    return differs("room.participants-sign-in-end", "out", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-an-ended-tab-that-still-hears",
      law: "room.participants-sign-in-end",
      history: "ended-room-tab-hears-no-edit",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), heard: true, closed: null } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 2. Participant work state machine (`document/room/participants.ts#step`)
// ============================================================================

const WorkEventSchema = Schema.Union([
  Schema.Struct({ on: Schema.Literal("call"), turn: Schema.NullOr(Schema.Literals(["t1", "t2"])) }),
  Schema.Struct({ on: Schema.Literal("answered") }),
  Schema.Struct({ on: Schema.Literal("idle") }),
  Schema.Struct({ on: Schema.Literal("done") }),
]);
const WorkHistorySchema = Schema.Array(WorkEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16));
type WorkHistory = typeof WorkHistorySchema.Type;

function driveWork(stepFn: typeof workStep, workingFn: typeof working, plan: WorkHistory, observe: (c: string, v: unknown) => void): void {
  let w: Work = RESTING;
  for (let i = 0; i < plan.length; i++) {
    const e = plan[i]! as WorkEvent;
    const prev = w;
    const r = stepFn(w, e);
    w = r.work;
    if (r.effects.includes("mark")) observe("reach", "turn-marked");
    if (r.effects.includes("wait")) observe("reach", "idle-wait-started");
    if (r.effects.includes("stop") && e.on === "call") observe("reach", "wait-cancelled-by-call");
    if (r.effects.includes("ended") && e.on === "idle") observe("reach", "ended-by-idle");
    if (r.effects.includes("ended") && e.on === "done") observe("reach", "ended-by-done");
    if (e.on === "done" && !prev.waiting) observe("reach", "done-ignored-not-waiting");
    observe(`step:${i}`, { work: w, effects: r.effects, working: workingFn(w) });
  }
}

const realWorkTarget: OracleTarget<WorkHistory> = { name: "real", kind: "real", drive: (p, o) => driveWork(workStep, working, p, o) };
const toyWorkTarget: OracleTarget<WorkHistory> = { name: "toy", kind: "toy", drive: (p, o) => driveWork(toyWorkStep, toyWorking, p, o) };

defineOracle<WorkHistory, WorkHistory, Observation[]>({
  id: "room.participant-work",
  owns: ["document/room/participants.ts"],
  law: {
    id: "room.participant-work",
    statement:
      "Participants.step marks each new non-null turn once, tracks concurrent call depth, starts/stops idle wait around calls, and emits ended iff transitioning out of waiting.",
    authority: "document/room/participants.ts#step,#working",
  },
  arbitrary: Arbitrary.schema(WorkHistorySchema),
  states: ["turn-marked", "idle-wait-started", "wait-cancelled-by-call", "ended-by-idle", "ended-by-done", "done-ignored-not-waiting"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "turn-lifecycle-and-overlapping-calls",
        enters: [
          "turn-marked",
          "idle-wait-started",
          "wait-cancelled-by-call",
          "ended-by-idle",
          "ended-by-done",
          "done-ignored-not-waiting",
        ],
        build: () => [
          { on: "done" },
          { on: "call", turn: "t1" },
          { on: "call", turn: "t1" },
          { on: "done" },
          { on: "answered" },
          { on: "answered" },
          { on: "call", turn: null },
          { on: "answered" },
          { on: "idle" },
          { on: "call", turn: "t2" },
          { on: "answered" },
          { on: "done" },
        ],
      },
    ],
  },
  targets: [realWorkTarget, toyWorkTarget],
  model: (plan) => runSyncModel(toyWorkTarget, plan),
  check: (_p, trace, expected) =>
    differs("room.participant-work", "trace", publicTrace(trace), expected, "participant work trace differs from toy") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-missed-mark",
      law: "room.participant-work",
      history: "turn-lifecycle-and-overlapping-calls",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "step:1" ? { ...o, value: { ...(o.value as object), effects: [] } } : o)),
    },
  ],
  determinism: true,
});
