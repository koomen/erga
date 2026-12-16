// Oracles for Room wire codecs, Awareness protocol, minimal change alignment, and DocumentView / docFile serving.
// Owned modules: contracts/room/{yjs,socket}.ts, document/room/minimal.ts, document/api/view.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { decodeStart, encodeStart } from "../../../contracts/room/socket.ts";
import {
  Awareness,
  Decoder,
  Encoder,
  SYNC_STEP1,
  SYNC_STEP2,
  SYNC_UPDATE,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  mapAwarenessUpdate,
  readSyncMessage,
  readVector,
  removeAwarenessStates,
  roomMessage,
  writeSyncStep1,
  writeUpdate,
  writeVector,
} from "../../../contracts/room/yjs.ts";
import { docFile, DocumentView, MIME, mimeOf, typeOf } from "../../../document/api/view.ts";
import { DocSet, putAsset, putText } from "../../../document/model/content.ts";
import { aligned, type Change } from "../../../document/room/minimal.ts";
import { MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass, violation, type OracleTarget } from "../index.ts";
import {
  checkMinimalAlignmentBoundaries,
  checkViewAndDocFileBoundaries,
  checkWireAndAwarenessBoundaries,
  held,
} from "./room-wire-checks.ts";

// ============================================================================
// 1. Minimal change alignment (`document/room/minimal.ts`)
// ============================================================================

const BASE_HTMLS = [
  "<p>Hello &amp; world</p>",
  '<div class="a"><span>one</span> <b>two</b></div>',
  '<section><h1 id="t">Title &lt;1&gt;</h1><p>Alpha beta &nbsp; gamma</p></section>',
  "plain text without tags",
] as const;

const AlignPlanSchema = Schema.Struct({
  baseIdx: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: BASE_HTMLS.length - 1 })),
  from1: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 })),
  len1: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 })),
  ins1: Schema.Literals(["", "X", "<span>X</span>", '<div class="a">', "Hello", "&amp;", "world", "<em>new</em>"]),
  hasSecond: Schema.Boolean,
  gap: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
  len2: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
  ins2: Schema.Literals(["", "Y", "</b>", "&lt;", "two"]),
});
type AlignPlan = typeof AlignPlanSchema.Type;

function applyChangeList(text: string, changes: readonly Change[]): string {
  let out = "";
  let pos = 0;
  for (const c of changes) {
    out += text.slice(pos, c.from) + c.insert;
    pos = c.to;
  }
  return out + text.slice(pos);
}

function insideTagOrEntity(text: string, p: number): boolean {
  if (p <= 0 || p >= text.length) return false;
  const lt = text.lastIndexOf("<", p - 1);
  if (lt >= 0 && lt > text.lastIndexOf(">", p - 1) && /[a-zA-Z/!?]/.test(text[lt + 1] ?? "")) {
    return text.indexOf(">", p) >= 0;
  }
  const amp = /&[#a-zA-Z0-9]*$/.exec(text.slice(Math.max(0, p - 12), p));
  const rest = /^[#a-zA-Z0-9]*;?/.exec(text.slice(p))![0];
  return Boolean(amp && rest);
}

const realAlignTarget: OracleTarget<AlignPlan> = {
  name: "real",
  kind: "real",
  drive(plan, observe) {
    const text = BASE_HTMLS[plan.baseIdx]!;
    const f1 = Math.min(plan.from1, text.length);
    const t1 = Math.min(f1 + plan.len1, text.length);
    const changes: Change[] = [{ from: f1, to: t1, insert: plan.ins1 }];
    if (plan.hasSecond && t1 < text.length) {
      const f2 = Math.min(t1 + plan.gap, text.length);
      const t2 = Math.min(f2 + plan.len2, text.length);
      changes.push({ from: f2, to: t2, insert: plan.ins2 });
    }
    const result = aligned(text, changes);
    const exactResult = applyChangeList(text, result) === applyChangeList(text, changes);
    const nonEmpty = result.every((c) => c.from < c.to || c.insert.length > 0);
    const orderedDisjoint = result.every((c, i) => c.from <= c.to && (i === 0 || result[i - 1]!.to <= c.from));
    const boundariesClean = result.every((c) => !insideTagOrEntity(text, c.from) && !insideTagOrEntity(text, c.to));
    // Verify trimming, tag/entity expansion, touching merge, unclosed tag, and no-op behavior on canonical cases.
    const trimmed = aligned("<p>Hello world</p>", [{ from: 0, to: 18, insert: "<p>Hello there</p>" }]);
    const tagWhole = aligned('<div class="a">x</div>', [{ from: 0, to: 22, insert: '<div class="b">x</div>' }]);
    const tailTag = aligned("hi<b>x</b>", [{ from: 0, to: 10, insert: "hi<b>y</b>" }]);
    const tailTagCut = aligned("hi<b class='x'>a</b>", [{ from: 0, to: 20, insert: "hi<b class='y'>a</b>" }]);
    const unclosedTag = aligned("a<div id='x'", [{ from: 5, to: 10, insert: "y" }]);
    const mergedTouch = aligned("<span>ab</span>", [
      { from: 2, to: 3, insert: "e" },
      { from: 4, to: 5, insert: "m" },
    ]);
    const emptyInTag = aligned("<p>a</p>", [{ from: 1, to: 1, insert: "" }]);
    const noopInAttr = aligned('<div class="a">x</div>', [{ from: 5, to: 14, insert: 'class="a"' }]);
    const growMid = aligned("xx<p>abc</p>", [{ from: 2, to: 12, insert: "<p>abXYZc</p>" }]);
    const shrinkMid = aligned("xx<p>abXYZc</p>", [{ from: 2, to: 15, insert: "<p>abc</p>" }]);
    const entityExp = aligned("a &amp; b", [{ from: 3, to: 5, insert: "x" }]);
    const nonEntity = aligned("a & b", [{ from: 3, to: 4, insert: "x" }]);
    const nonTagLt = aligned("a < 5", [{ from: 3, to: 4, insert: "6" }]);
    // (A text put in where a stretch starts that the change before takes out, as a page's edit that takes an element
    // out and puts another after the one before it: the stretch goes all the same. Seen 2026-12-13: it stayed.)
    const putAtStart = aligned("<p>a</p><p>b</p>", [
      { from: 0, to: 8, insert: "" },
      { from: 0, to: 0, insert: "<h1>c</h1>" },
    ]);
    const minimalOk =
      putAtStart.length === 1 &&
      putAtStart[0]!.from === 0 &&
      putAtStart[0]!.to === 8 &&
      putAtStart[0]!.insert === "<h1>c</h1>" &&
      trimmed.length === 1 &&
      trimmed[0]!.from === 9 &&
      trimmed[0]!.to === 14 &&
      trimmed[0]!.insert === "there" &&
      tagWhole.length === 1 &&
      tagWhole[0]!.from === 0 &&
      tagWhole[0]!.to === 15 &&
      tagWhole[0]!.insert === '<div class="b">' &&
      tailTag.length === 1 &&
      tailTag[0]!.from === 5 &&
      tailTag[0]!.to === 6 &&
      tailTag[0]!.insert === "y" &&
      tailTagCut.length === 1 &&
      tailTagCut[0]!.from === 2 &&
      tailTagCut[0]!.to === 15 &&
      unclosedTag.length === 1 &&
      unclosedTag[0]!.from === 1 &&
      unclosedTag[0]!.to === 12 &&
      mergedTouch.length === 1 &&
      mergedTouch[0]!.from === 0 &&
      mergedTouch[0]!.to === 6 &&
      mergedTouch[0]!.insert === "<seam>" &&
      emptyInTag.length === 0 &&
      noopInAttr.length === 0 &&
      growMid.length === 1 &&
      growMid[0]!.from === 7 &&
      growMid[0]!.to === 7 &&
      growMid[0]!.insert === "XYZ" &&
      shrinkMid.length === 1 &&
      shrinkMid[0]!.from === 7 &&
      shrinkMid[0]!.to === 10 &&
      shrinkMid[0]!.insert === "" &&
      entityExp.length === 1 &&
      entityExp[0]!.from === 2 &&
      entityExp[0]!.to === 7 &&
      entityExp[0]!.insert === "&xp;" &&
      nonEntity.length === 1 &&
      nonEntity[0]!.from === 3 &&
      nonEntity[0]!.to === 4 &&
      nonEntity[0]!.insert === "x" &&
      nonTagLt.length === 1 &&
      nonTagLt[0]!.from === 3 &&
      nonTagLt[0]!.to === 4 &&
      nonTagLt[0]!.insert === "6";
    if (plan.baseIdx === 0 && plan.hasSecond) {
      const minErr = checkMinimalAlignmentBoundaries();
      if (minErr) throw new Error(`minimal boundaries: ${minErr}`);
    }
    observe("out", { exactResult, nonEmpty, orderedDisjoint, boundariesClean, minimalOk });
  },
};

defineOracle<
  AlignPlan,
  AlignPlan,
  { exactResult: boolean; nonEmpty: boolean; orderedDisjoint: boolean; boundariesClean: boolean; minimalOk: boolean }
>({
  id: "room.minimal-alignment",
  owns: ["document/room/minimal.ts"],
  law: {
    id: "room.minimal-alignment",
    statement:
      "aligned(text, changes) produces ordered non-overlapping minimal non-empty changes that yield the exact same resulting text while never starting or ending inside an HTML tag or entity.",
    authority: "document/room/minimal.ts",
  },
  arbitrary: Arbitrary.schema(AlignPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 60,
    fixed: [
      {
        name: "inside-tag-and-entity-merge",
        history: { baseIdx: 0, from1: 1, len1: 2, ins1: "X", hasSecond: true, gap: 6, len2: 2, ins2: "Y" },
      },
      {
        name: "noop-identity",
        history: { baseIdx: 1, from1: 0, len1: 15, ins1: '<div class="a">', hasSecond: false, gap: 0, len2: 0, ins2: "" },
      },
    ],
  },
  targets: [realAlignTarget],
  model: () => ({ exactResult: true, nonEmpty: true, orderedDisjoint: true, boundariesClean: true, minimalOk: true }),
  check: (_p, trace, expected) =>
    differs("room.minimal-alignment", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-split-tag-boundary",
      law: "room.minimal-alignment",
      history: "inside-tag-and-entity-merge",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), boundariesClean: false } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 2. Wire codecs & Awareness protocol (`contracts/room/{yjs,socket}.ts`)
// ============================================================================

const WirePlanSchema = Schema.Struct({
  nums: Schema.Array(Schema.Literals([0, 1, 127, 128, 300, 16384, 2 ** 32 - 1])).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  str: Schema.Literals(["", "hello", "é—あ", JSON.stringify({ a: 1, b: "ok" })]),
  payload: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))).check(
    Schema.isMinLength(0),
    Schema.isMaxLength(8)
  ),
  syncText: Schema.Literals(["", "alpha", "hello world"]),
  updateFreshFirst: Schema.Boolean,
  removeAfter: Schema.Boolean,
});
type WirePlan = typeof WirePlanSchema.Type;

const realWireTarget: OracleTarget<WirePlan> = {
  name: "real",
  kind: "real",
  drive(plan, observe) {
    // 1. Varint/string/bytes/vector round-trip + peekUint + buffer growth + overflow/truncation rejection
    const e = new Encoder();
    for (const n of plan.nums) e.writeUint(n);
    e.writeString(plan.str);
    const bytes = new Uint8Array(plan.payload);
    e.writeBytes(bytes);
    const big = new Uint8Array(130).fill(0xab);
    e.writeBytes(big);
    const vec = new Map<number, number>(plan.nums.map((n, i) => [i + 1, n]));
    writeVector(e, vec);
    const d = new Decoder(e.toBytes());
    const peeked = d.peekUint();
    const gotNums = plan.nums.map(() => d.readUint());
    const gotStr = d.readString();
    const gotBytes = [...d.readBytes()];
    const gotBig = d.readBytes();
    const gotVec = readVector(d);
    let truncatedThrew = false;
    try {
      new Decoder(new Uint8Array([5, 1, 2])).readBytes();
    } catch {
      try {
        new Decoder(new Uint8Array([])).readUint();
      } catch {
        try {
          new Decoder(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])).readUint();
        } catch {
          truncatedThrew = true;
        }
      }
    }
    const enc127 = new Encoder();
    enc127.writeUint(127);
    const enc128 = new Encoder();
    enc128.writeUint(128);
    const varintBoundaryOk = enc127.toBytes().length === 1 && enc128.toBytes().length === 2;

    // 2. encodeStart / decodeStart round-trip + roomMessage tag
    const hello = { type: "hello", str: plan.str, nums: plan.nums };
    const decodedStart = decodeStart<typeof hello>(encodeStart(hello, ["", bytes]));
    const tagged = roomMessage(7, (enc) => enc.writeUint(9));
    const roomMsgOk = tagged[0] === 7 && tagged[1] === 9;

    // 3. Yjs sync step1/step2/update round-trip + return kinds
    const d1 = new Y.Doc();
    const d2 = new Y.Doc();
    d1.getText("t").insert(0, plan.syncText);
    const step1 = new Encoder();
    writeSyncStep1(step1, d2);
    const step2 = new Encoder();
    const k1 = readSyncMessage(new Decoder(step1.toBytes()), step2, d1, "s1");
    const k2 = readSyncMessage(new Decoder(step2.toBytes()), new Encoder(), d2, "s2");
    const updEnc = new Encoder();
    d1.getText("t").insert(plan.syncText.length, "!");
    writeUpdate(updEnc, Y.encodeStateAsUpdate(d1));
    const k3 = readSyncMessage(new Decoder(updEnc.toBytes()), new Encoder(), d2, "s3");
    const syncMatches = d2.getText("t").toString() === plan.syncText + "!" && k1 === SYNC_STEP1 && k2 === SYNC_STEP2 && k3 === SYNC_UPDATE;

    // 4. Awareness: fresh clock=0 accepted; change vs update; same() edge cases; off(); null local; same-clock removal; filter undefined; invalid rejected.
    const awDoc1 = new Y.Doc();
    const awDoc2 = new Y.Doc();
    const aw1 = new Awareness(awDoc1);
    const aw2 = new Awareness(awDoc2);
    let changeEvents = 0;
    let updateEvents = 0;
    let offCount = 0;
    const lastChange: { added: number[]; updated: number[]; removed: number[] }[] = [];
    const onChange = (c: { added: number[]; updated: number[]; removed: number[] }) => {
      changeEvents++;
      lastChange.push(c);
    };
    const onUpdate = () => updateEvents++;
    const onTemp = () => offCount++;
    aw2.on("change", onChange);
    aw2.on("update", onUpdate);
    aw2.on("change", onTemp);
    aw2.off("change", onTemp);
    if (plan.updateFreshFirst) aw1.setLocalStateField("user", { name: plan.str, tags: [1, 2], extra: null });
    const wire1 = encodeAwarenessUpdate(aw1, [aw1.clientID]);
    const filteredOut = mapAwarenessUpdate(wire1, () => undefined);
    const mapped = mapAwarenessUpdate(wire1, (_cid, st) => (st ? { ...st, tagged: true } : st));
    applyAwarenessUpdate(aw2, filteredOut, "net");
    const filteredEmpty = !aw2.getStates().has(aw1.clientID);
    applyAwarenessUpdate(aw2, mapped, "net");
    const updBeforeDup = updateEvents;
    applyAwarenessUpdate(aw2, mapped, "net");
    const dupIgnored = updateEvents === updBeforeDup;
    // Same deep object -> update only, no change.
    aw1.setLocalState(JSON.parse(JSON.stringify(aw1.getLocalState())));
    const chgBeforeSame = changeEvents;
    const updBeforeSame = updateEvents;
    applyAwarenessUpdate(
      aw2,
      mapAwarenessUpdate(encodeAwarenessUpdate(aw1, [aw1.clientID]), (_c, st) => (st ? { ...st, tagged: true } : st)),
      "net"
    );
    const sameStateOnlyUpdated = changeEvents === chgBeforeSame && updateEvents === updBeforeSame + 1;
    // Different structure (array vs object, extra key, null vs object) -> change fires!
    aw1.setLocalState({ user: [1, 2] });
    const chgBeforeDiff = changeEvents;
    applyAwarenessUpdate(aw2, encodeAwarenessUpdate(aw1, [aw1.clientID]), "net");
    const diffChanged = changeEvents === chgBeforeDiff + 1;
    // Unknown client null update does not emit removed; same-clock null removes known client.
    const chgBeforeGhost = changeEvents;
    const ghostNull = new Encoder();
    ghostNull.writeUint(1);
    ghostNull.writeUint(999999);
    ghostNull.writeUint(1);
    ghostNull.writeString("null");
    applyAwarenessUpdate(aw2, ghostNull.toBytes(), "net");
    const ghostNoChange = changeEvents === chgBeforeGhost;
    const localClockBefore = aw2.meta.get(aw2.clientID)!.clock;
    const killSelf = new Encoder();
    killSelf.writeUint(1);
    killSelf.writeUint(aw2.clientID);
    killSelf.writeUint(localClockBefore + 1);
    killSelf.writeString("null");
    applyAwarenessUpdate(aw2, killSelf.toBytes(), "net");
    const localSurvivedNull = aw2.getLocalState() !== null && aw2.meta.get(aw2.clientID)!.clock === localClockBefore + 2;
    // removeAwarenessStates on unknown client is a no-op; on local client increments clock and clears local state; setLocalStateField on null is no-op.
    const chgBeforeNoopRem = changeEvents;
    removeAwarenessStates(aw2, [888888], "noop");
    const noopRemOk = changeEvents === chgBeforeNoopRem;
    let invalidRejected = false;
    try {
      const badAw = new Encoder();
      badAw.writeUint(1);
      badAw.writeUint(1);
      badAw.writeUint(1);
      badAw.writeString("123");
      mapAwarenessUpdate(badAw.toBytes(), (_c, s) => s);
    } catch {
      try {
        const badSync = new Encoder();
        badSync.writeUint(99);
        readSyncMessage(new Decoder(badSync.toBytes()), new Encoder(), d2, "bad");
      } catch {
        invalidRejected = true;
      }
    }
    const peerSawInitial =
      filteredEmpty &&
      offCount === 0 &&
      lastChange[0]?.added.includes(aw1.clientID) === true &&
      lastChange[1]?.updated.includes(aw1.clientID) === true &&
      aw2.getStates().has(aw1.clientID) &&
      dupIgnored &&
      sameStateOnlyUpdated &&
      diffChanged &&
      ghostNoChange &&
      localSurvivedNull &&
      noopRemOk &&
      invalidRejected;
    let removedCleanly = true;
    if (plan.removeAfter) {
      // Test same-clock null removal as well as removeAwarenessStates on local client.
      const aw1Clock = aw1.meta.get(aw1.clientID)!.clock;
      const sameClockKill = new Encoder();
      sameClockKill.writeUint(1);
      sameClockKill.writeUint(aw1.clientID);
      sameClockKill.writeUint(aw1Clock);
      sameClockKill.writeString("null");
      applyAwarenessUpdate(aw2, sameClockKill.toBytes(), "net");
      removeAwarenessStates(aw1, [aw1.clientID], "left");
      aw1.setLocalStateField("ignored", 1);
      removedCleanly =
        !aw2.getStates().has(aw1.clientID) && aw1.getLocalState() === null && aw1.meta.get(aw1.clientID)!.clock === aw1Clock + 1;
    }
    awDoc1.destroy();
    aw2.destroy();
    if (!plan.updateFreshFirst && plan.removeAfter) {
      const wireErr = checkWireAndAwarenessBoundaries();
      if (wireErr) throw new Error(`wire boundaries: ${wireErr}`);
    }

    observe("out", {
      peekMatchesFirst: peeked === plan.nums[0],
      numsRoundTrip: gotNums.every((n, i) => n === plan.nums[i]) && varintBoundaryOk && roomMsgOk,
      strRoundTrip: gotStr === plan.str,
      bytesRoundTrip:
        gotBytes.length === plan.payload.length &&
        gotBytes.every((b, i) => b === plan.payload[i]) &&
        gotBig.length === 130 &&
        gotBig[129] === 0xab,
      vecRoundTrip: gotVec.size === vec.size && [...vec].every(([k, v]) => gotVec.get(k) === v),
      truncatedThrew,
      // An empty state comes back as no part, anything else as one part, byte for byte.
      startRoundTrip:
        JSON.stringify(decodedStart.hello) === JSON.stringify(hello) &&
        JSON.stringify(decodedStart.parts.map(([key, part]) => [key, String(part)])) ===
          JSON.stringify(bytes.length ? [["", String(bytes)]] : []),
      syncMatches,
      peerSawInitial,
      removedCleanly,
    });
  },
};

defineOracle<
  WirePlan,
  WirePlan,
  {
    peekMatchesFirst: boolean;
    numsRoundTrip: boolean;
    strRoundTrip: boolean;
    bytesRoundTrip: boolean;
    vecRoundTrip: boolean;
    truncatedThrew: boolean;
    startRoundTrip: boolean;
    syncMatches: boolean;
    peerSawInitial: boolean;
    removedCleanly: boolean;
  }
>({
  id: "room.wire-codecs-and-awareness",
  owns: ["contracts/room/yjs.ts", "contracts/room/socket.ts"],
  law: {
    id: "room.wire-codecs-and-awareness",
    statement:
      "Encoder/Decoder, state vectors, encodeStart/decodeStart, readSyncMessage, mapAwarenessUpdate, and Awareness (including fresh clock=0 initial sync and client removal) round-trip faithfully and reject truncated/invalid frames.",
    authority: "contracts/room/yjs.ts, contracts/room/socket.ts",
  },
  arbitrary: Arbitrary.schema(WirePlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      {
        name: "fresh-clock-zero-awareness-sync",
        history: {
          nums: [0, 128, 2 ** 32 - 1],
          str: "é—あ",
          payload: [1, 2, 3],
          syncText: "alpha",
          updateFreshFirst: false,
          removeAfter: true,
        },
      },
    ],
  },
  targets: [realWireTarget],
  model: () => ({
    peekMatchesFirst: true,
    numsRoundTrip: true,
    strRoundTrip: true,
    bytesRoundTrip: true,
    vecRoundTrip: true,
    truncatedThrew: true,
    startRoundTrip: true,
    syncMatches: true,
    peerSawInitial: true,
    removedCleanly: true,
  }),
  check: (_p, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "out")?.value;
    if (!got) return violation("room.wire-codecs-and-awareness", "out", "missing observation");
    return differs("room.wire-codecs-and-awareness", "out", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-dropped-clock-zero-awareness",
      law: "room.wire-codecs-and-awareness",
      history: "fresh-clock-zero-awareness-sync",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), peerSawInitial: false } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 3. DocumentView & docFile serving (`document/api/view.ts`)
// ============================================================================

const ViewPlanSchema = Schema.Struct({
  rel: Schema.Literals(["index.html", "style.css", "pic.png", "notes.txt", "data.bin"]),
  bodyText: Schema.Literals(["<h1>Hello</h1>", "0123456789", "abc"]),
  rangeKind: Schema.Literals(["none", "valid", "unsatisfiable", "invalid"]),
  inmMatch: Schema.Literals(["none", "exact", "weak", "mismatch"]),
});
type ViewPlan = typeof ViewPlanSchema.Type;

const realViewTarget: OracleTarget<ViewPlan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const bytes = new TextEncoder().encode(plan.bodyText);
    const full = docFile(plan.rel, bytes);
    const etag = full.headers.ETag!;
    const inm =
      plan.inmMatch === "exact" ? etag : plan.inmMatch === "weak" ? `W/${etag}` : plan.inmMatch === "mismatch" ? '"deadbeef"' : null;
    const range =
      plan.rangeKind === "valid"
        ? "bytes=0-1"
        : plan.rangeKind === "unsatisfiable"
          ? `bytes=${bytes.length + 5}-`
          : plan.rangeKind === "invalid"
            ? "items=0-1"
            : null;
    const res = docFile(plan.rel, bytes, inm, range, "stored");

    const ext = /\.[^./]+$/.exec(plan.rel.toLowerCase())?.[0] ?? "";
    const expectedType = MIME[ext] ?? (plan.rel.endsWith(".txt") ? "text/plain; charset=utf-8" : "application/octet-stream");
    const expectedStatus =
      plan.inmMatch === "exact" || plan.inmMatch === "weak"
        ? 304
        : plan.rangeKind === "valid"
          ? 206
          : plan.rangeKind === "unsatisfiable"
            ? 416
            : 200;

    const st = new MemoryStorage();
    const ydoc = new DocSet();
    const t = new Y.Text();
    t.insert(0, "<!doctype html><head><title>T1</title></head><body>hi</body>");
    putText(ydoc, "index.html", t);
    putText(ydoc, "plain.html", new Y.Text("<p>no head</p>"));
    putAsset(ydoc, "pic.png", "asset-digest-1");
    let open = false;
    let docNull = false;
    let quietNotices = 0;
    const told: { ver: string; paths?: string[]; digests?: Record<string, string | null> }[] = [];
    const view = new DocumentView({
      storage: st,
      isOpen: () => open,
      closing: async () => {},
      doc: () => Effect.succeed(held(docNull ? null : ydoc)),
      changedAfterQuiet: () => quietNotices++,
      info: async () => (docNull ? null : { index: "index.html" }),
      tell: (ver, paths, digests) => told.push({ ver, paths, digests }),
      log: () => {},
    });
    const a1 = await Effect.runPromise(view.answer({ index: "index.html" }, "viewer", null, ""));
    const ver1 = a1.ver!;
    // Cold cache hit from storage when closed & not disk, and bypass when disk.
    const viewCold = new DocumentView({
      storage: st,
      isOpen: () => false,
      closing: async () => {},
      doc: () => Effect.succeed(null),
      info: async () => ({ index: "index.html" }),
      tell: () => {},
      log: () => {},
    });
    const coldHit = await Effect.runPromise(viewCold.answer({ index: "index.html" }, "viewer", null, ""));
    const coldHitOk = coldHit.ver === ver1 && coldHit.quiet === true;
    // Different index invalidates latest cache and disk does not persist VIEW.
    const altAns = await Effect.runPromise(view.answer({ index: "plain.html", disk: true }, "viewer", null, ""));
    const altOk = altAns.file === "plain.html" && altAns.head === undefined && altAns.ver !== ver1;
    const stamped = await view.stamp(
      new Request("https://example.com/doc/index.html", { headers: { "x-erga-ver": ver1 } }),
      new Response("ok", { status: 200 })
    );
    const stamped304 = await view.stamp(
      new Request("https://example.com/doc/index.html", { headers: { "x-erga-ver": ver1 } }),
      new Response(null, { status: 304 })
    );
    const unstampedPost = await view.stamp(
      new Request("https://example.com/doc/index.html", { method: "POST", headers: { "x-erga-ver": ver1 } }),
      new Response("ok", { status: 200 })
    );
    const unstamped404 = await view.stamp(
      new Request("https://example.com/doc/index.html", { headers: { "x-erga-ver": ver1 } }),
      new Response("no", { status: 404 })
    );
    const missingPageAns = await Effect.runPromise(view.answer({ index: "index.html" }, "viewer", null, "nope"));
    open = true;
    t.insert(t.length, "!");
    // Deleting a file named "toString" must produce digest null (not Object.prototype.toString).
    view.changed(["index.html", "toString"]);
    // Flush microtasks so throttled `news()` leading edge fires.
    await new Promise((r) => setTimeout(r, 0));
    const a2 = await Effect.runPromise(view.answer({ index: "index.html" }, "viewer", null, ""));
    const toldOk =
      told.length >= 1 &&
      told[0]!.ver === a2.ver &&
      told[0]!.paths?.includes("index.html") === true &&
      told[0]!.digests?.["toString"] === null &&
      typeof told[0]!.digests?.["index.html"] === "string" &&
      a2.quiet === false &&
      quietNotices === 1;
    view.forget();
    const greeted: { ver: string; digests?: Record<string, string> }[] = [];
    view.greet((m) => greeted.push(m));
    const greet = await view.currentGreet();
    await Promise.resolve();
    docNull = true;
    const nullVer = await view.current();
    const nullGreet = await view.currentGreet();
    docNull = false;
    const yamlTypeOk = typeOf("config.yaml") === "text/plain; charset=utf-8" && typeOf("README") === "application/octet-stream";
    // Range edge cases: open-ended, suffix, and invalid range header.
    const rOpen = docFile("a.txt", new TextEncoder().encode("012345"), undefined, "bytes=2-", "room");
    const rSuffix = docFile("a.txt", new TextEncoder().encode("012345"), undefined, "bytes=-2", "room");
    const rBad = docFile("a.txt", new TextEncoder().encode("012345"), undefined, "bytes=nope", "room");
    const rangesOk =
      rOpen.status === 206 &&
      rOpen.headers["Content-Range"] === "bytes 2-5/6" &&
      rOpen.body?.length === 4 &&
      rSuffix.status === 206 &&
      rSuffix.headers["Content-Range"] === "bytes 4-5/6" &&
      rSuffix.body?.length === 2 &&
      rBad.status === 200 &&
      rBad.body?.length === 6;
    // Overflow paths (>100 touched) omits `paths` in view notice; custom `tellEveryMs` overrides default `TELL_EVERY_MS`.
    const bigTold: { ver: string; paths?: string[] }[] = [];
    const checkThrottle = plan.rel === "index.html" && plan.inmMatch === "none";
    const viewOver = new DocumentView({
      storage: new MemoryStorage(),
      isOpen: () => true,
      closing: async () => {},
      doc: () => Effect.succeed(held(ydoc)),
      info: async () => ({ index: "index.html" }),
      tell: (ver, paths) => bigTold.push({ ver, paths }),
      log: () => {},
      tellEveryMs: 2,
    });
    await viewOver.current();
    viewOver.changed(Array.from({ length: 105 }, (_, i) => `f${i}.txt`));
    await new Promise((r) => setTimeout(r, 0));
    let overflowOmittedPaths = bigTold.length >= 1 && bigTold[0]!.paths === undefined;
    let defaultThrottled = true;
    if (checkThrottle) {
      t.insert(t.length, "?");
      viewOver.changed(["index.html"]);
      t.insert(t.length, ".");
      view.changed(["index.html"]);
      await new Promise((r) => setTimeout(r, 8));
      overflowOmittedPaths = overflowOmittedPaths && bigTold.length >= 2;
      defaultThrottled = told.length === 1;
    }
    // >200 files omits digests in currentGreet.
    const manyDoc = new DocSet();
    for (let i = 0; i < 205; i++) putText(manyDoc, `f${i}.txt`, new Y.Text("x"));
    const viewMany = new DocumentView({
      storage: new MemoryStorage(),
      isOpen: () => true,
      closing: async () => {},
      doc: () => Effect.succeed(held(manyDoc)),
      info: async () => ({ index: "f0.txt" }),
      tell: () => {},
      log: () => {},
    });
    const manyGreet = await viewMany.currentGreet();
    const manyOmittedDigests = manyGreet != null && manyGreet.digests === undefined;
    const headersOk =
      yamlTypeOk &&
      rangesOk &&
      overflowOmittedPaths &&
      defaultThrottled &&
      manyOmittedDigests &&
      res.headers["Cache-Control"] === "no-cache" &&
      res.headers["Accept-Ranges"] === "bytes" &&
      res.headers.ETag === etag &&
      Boolean(res.headers["Server-Timing"]?.includes("stored")) &&
      (expectedStatus === 304 ? Boolean(res.headers["Server-Timing"]?.includes("not modified")) : true) &&
      (expectedStatus === 206
        ? res.headers["Content-Range"] === `bytes 0-${Math.min(1, bytes.length - 1)}/${bytes.length}`
        : expectedStatus === 416
          ? res.headers["Content-Range"] === `bytes */${bytes.length}`
          : true);

    if (checkThrottle) {
      const viewErr = await checkViewAndDocFileBoundaries();
      if (viewErr) throw new Error(`view boundaries: ${viewErr}`);
    }

    observe("out", {
      mimeMatches: mimeOf(plan.rel) === MIME[ext] && typeOf(plan.rel) === expectedType,
      statusMatches: res.status === expectedStatus && headersOk,
      bodyLenMatches:
        expectedStatus === 304
          ? res.body === null
          : expectedStatus === 206
            ? res.body?.length === Math.min(2, bytes.length)
            : expectedStatus === 416
              ? res.body?.length === 0
              : res.body?.length === bytes.length,
      stampedVerMatches:
        stamped.headers.get("x-erga-ver") === ver1 &&
        stamped304.headers.get("x-erga-ver") === ver1 &&
        unstampedPost.headers.get("x-erga-ver") === null &&
        unstamped404.headers.get("x-erga-ver") === null,
      viewChangedVersion:
        a2.ver !== ver1 &&
        a2.ver!.startsWith("l") &&
        greet?.ver === a2.ver &&
        greet?.digests?.["pic.png"] === "asset-digest-1" &&
        greeted[0]?.ver === a2.ver &&
        coldHitOk &&
        altOk &&
        toldOk &&
        nullVer === null &&
        nullGreet === null &&
        a1.head?.title === "T1" &&
        missingPageAns.file === null &&
        missingPageAns.canonical === null,
    });
  },
};

defineOracle<
  ViewPlan,
  ViewPlan,
  { mimeMatches: boolean; statusMatches: boolean; bodyLenMatches: boolean; stampedVerMatches: boolean; viewChangedVersion: boolean }
>({
  id: "room.view-and-docfile",
  owns: ["document/api/view.ts"],
  law: {
    id: "room.view-and-docfile",
    statement:
      "docFile serves 200/206/304/416 with exact MIME/ETag/Content-Range; DocumentView computes deterministic content-hash versions, stamps x-erga-ver, extracts page heads, and invalidates on changed().",
    authority: "document/api/view.ts",
  },
  arbitrary: Arbitrary.schema(ViewPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "partial-206-and-view-invalidation",
        history: { rel: "index.html", bodyText: "0123456789", rangeKind: "valid", inmMatch: "none" },
      },
      { name: "weak-etag-304", history: { rel: "data.bin", bodyText: "abc", rangeKind: "valid", inmMatch: "weak" } },
      { name: "unsatisfiable-416", history: { rel: "style.css", bodyText: "abc", rangeKind: "unsatisfiable", inmMatch: "mismatch" } },
    ],
  },
  targets: [realViewTarget],
  model: () => ({
    mimeMatches: true,
    statusMatches: true,
    bodyLenMatches: true,
    stampedVerMatches: true,
    viewChangedVersion: true,
  }),
  check: (_p, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "out")?.value;
    if (!got) return violation("room.view-and-docfile", "out", "missing observation");
    return differs("room.view-and-docfile", "out", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-wrong-http-status",
      law: "room.view-and-docfile",
      history: "weak-etag-304",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), statusMatches: false } } : o)),
    },
  ],
  determinism: true,
});
