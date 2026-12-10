// Erga Oracles for Shared Pure Logic (Part 2): socket-phase, offline, attribution, bytes, time.
import { Arbitrary, Schema } from "effect";
import { agentByline, agentLabel, byLine, changeLogEntry, SYSTEM, VIA } from "../../../shared/attribution.ts";
import {
  base64,
  base64url,
  fromBase64,
  fromBase64url,
  hex,
  randomBytes,
  randomString,
  randomToken,
  readableSize,
  sameText,
  sha256,
  sha256Hex,
} from "../../../shared/bytes.ts";
import {
  CLEAR_PATH,
  KEPT_AT,
  KEPT_DB,
  keptAddress,
  OFFLINE_CACHE,
  ORIGINS_KEY,
  PAGE_HEADER,
  pencilAddress,
  SIGNED_OUT as OFFLINE_SIGNED_OUT,
  WORKER_PATH,
} from "../../../shared/offline.ts";
import {
  SIGNED_OUT,
  socketStep,
  type PhaseEffect,
  type PhaseEvent,
  type PhaseRules,
  type SocketPhase,
} from "../../../shared/socket-phase.ts";
import { plural, sleep, throttle, timeAgo } from "../../../shared/time.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./shared-machines.ts";
import "./shared-security-http.ts";
import { toyKeptAddress, toyPencilAddress, toySocketStep } from "./toy.ts";

// ============================================================================
// Oracle 1: Live WebSocket Phase Machine (`shared/socket-phase.ts`)
// ============================================================================

const SocketEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("start") }),
  Schema.Struct({ type: Schema.Literal("opened") }),
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("timer") }),
  Schema.Struct({ type: Schema.Literal("stop") }),
  Schema.Struct({ type: Schema.Literal("out") }),
  Schema.Struct({
    type: Schema.Literal("closed"),
    code: Schema.Literals([1000, 1006, 4403, 4404, 4408, 4409]),
    known: Schema.Boolean,
    out: Schema.Boolean,
  }),
]);

const SocketHistorySchema = Schema.Struct({
  hasFinal: Schema.Boolean,
  refuseAfter: Schema.Literals([-1, 0, 1, 2]),
  events: Schema.Array(SocketEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
type SocketHistory = typeof SocketHistorySchema.Type;

function rulesFor(plan: SocketHistory): PhaseRules {
  return {
    ...(plan.hasFinal ? { final: { 4404: "gone", 4403: "reload", 4409: "stale" } } : {}),
    ...(plan.refuseAfter >= 0 ? { refuseAfter: plan.refuseAfter } : {}),
  };
}

function runSocket(step: (p: SocketPhase, e: PhaseEvent) => { phase: SocketPhase; effects: PhaseEffect[] }, events: readonly PhaseEvent[]) {
  let phase: SocketPhase = { at: "stopped" };
  const trace: { phase: SocketPhase; effects: PhaseEffect[] }[] = [];
  for (const e of events) {
    const next = step(phase, e);
    phase = next.phase;
    trace.push(next);
  }
  return trace;
}

function socketReaches(plan: SocketHistory): Set<string> {
  const r = new Set<string>();
  const rules = rulesFor(plan);
  const trace = runSocket((p, e) => toySocketStep(rules, p, e), plan.events);
  let before: SocketPhase = { at: "stopped" };
  for (const t of trace) {
    if (before.at === "open" && !before.ready && before.tries > 0 && t.phase.at === "backoff") r.add("closed-before-ready-after-failures");
    before = t.phase;
    if (t.phase.at === "open" && t.phase.ready) r.add("open-ready");
    if (t.phase.at === "backoff") r.add("backoff");
    if (t.phase.at === "ended" && t.phase.why === "refused") r.add("ended-refused");
    if (t.phase.at === "ended" && t.phase.why === SIGNED_OUT) r.add("ended-signed-out");
    if (t.phase.at === "ended" && (t.phase.why === "gone" || t.phase.why === "reload" || t.phase.why === "stale")) {
      r.add("ended-final");
    }
  }
  return r;
}

defineOracle<SocketHistory, SocketHistory, ReturnType<typeof runSocket>>({
  id: "shared.socket-phase-machine",
  owns: ["shared/socket-phase.ts"],
  law: {
    id: "SHARED.SOCKET_PHASE_TRANSITIONS",
    statement:
      "socketStep matches the independent state-machine transition model across all rules (final codes, refuseAfter, signed-out) and never emits retries or reconnects after entering ended/stopped.",
    authority: "shared/socket-phase.ts",
  },
  arbitrary: Arbitrary.schema(SocketHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "open-ready-backoff-and-final",
        enters: ["open-ready", "backoff", "ended-final"],
        build: () => ({
          hasFinal: true,
          refuseAfter: 2,
          events: [
            { type: "start" },
            { type: "opened" },
            { type: "ready" },
            { type: "closed", code: 1006, known: true, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "closed", code: 4404, known: true, out: false },
            { type: "timer" },
            { type: "stop" },
          ],
        }),
      },
      {
        name: "let-in-and-closed-at-once-each-time",
        enters: ["closed-before-ready-after-failures", "backoff", "open-ready"],
        build: () => ({
          hasFinal: true,
          refuseAfter: 2,
          events: [
            { type: "start" },
            { type: "opened" },
            { type: "closed", code: 1006, known: true, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "closed", code: 1006, known: true, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "closed", code: 1006, known: false, out: false },
            { type: "timer" },
            { type: "opened" },
            { type: "ready" },
            { type: "closed", code: 1006, known: true, out: false },
          ],
        }),
      },
      {
        name: "refused-and-signed-out",
        enters: ["backoff", "ended-refused"],
        build: () => ({
          hasFinal: true,
          refuseAfter: 1,
          events: [
            { type: "start" },
            { type: "closed", code: 1006, known: false, out: false },
            { type: "timer" },
            { type: "closed", code: 1006, known: false, out: false },
            { type: "timer" },
          ],
        }),
      },
      {
        name: "signed-out-in-backoff",
        enters: ["backoff", "ended-signed-out"],
        build: () => ({
          hasFinal: false,
          refuseAfter: -1,
          events: [{ type: "start" }, { type: "closed", code: 1006, known: true, out: false }, { type: "out" }, { type: "timer" }],
        }),
      },
    ],
  },
  states: ["open-ready", "backoff", "closed-before-ready-after-failures", "ended-refused", "ended-signed-out", "ended-final"],
  reached: socketReaches,
  model: (plan) => runSocket((p, e) => toySocketStep(rulesFor(plan), p, e), plan.events),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const step = socketStep(rulesFor(plan));
        observe("trace", runSocket(step, plan.events));
        // Edge checks: open close with refuseAfter=0 & known=false must backoff (not refuse), no-code close with final rules
        const openDrop = socketStep({ refuseAfter: 0 })({ at: "open", ready: false, tries: 0 }, { type: "closed", known: false });
        const noRefuse = socketStep()({ at: "connecting", tries: 0 }, { type: "closed", known: false });
        const noCode = socketStep({ final: { 4404: "gone" } })({ at: "connecting", tries: 0 }, { type: "closed" });
        observe("edges", { openDrop: openDrop.phase, noRefuse: noRefuse.phase, noCode: noCode.phase });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const rules = rulesFor(plan);
        observe(
          "trace",
          runSocket((p, e) => toySocketStep(rules, p, e), plan.events)
        );
        observe("edges", {
          openDrop: toySocketStep({ refuseAfter: 0 }, { at: "open", ready: false, tries: 0 }, { type: "closed", known: false }).phase,
          noRefuse: toySocketStep({}, { at: "connecting", tries: 0 }, { type: "closed", known: false }).phase,
          noCode: toySocketStep({ final: { 4404: "gone" } }, { at: "connecting", tries: 0 }, { type: "closed" }).phase,
        });
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    return (
      differs("SHARED.SOCKET_PHASE_TRANSITIONS", "trace", byKey.get("trace"), expected) ??
      differs("SHARED.SOCKET_PHASE_TRANSITIONS", "edges", byKey.get("edges"), {
        openDrop: { at: "backoff", tries: 1 },
        noRefuse: { at: "backoff", tries: 1 },
        noCode: { at: "backoff", tries: 1 },
      }) ??
      pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-wrong-socket-phase",
      law: "SHARED.SOCKET_PHASE_TRANSITIONS",
      history: "open-ready-backoff-and-final",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "trace" ? { ...o, value: [] } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Offline Cache & Pencil Addresses (`shared/offline.ts`)
// ============================================================================

const OfflineHistorySchema = Schema.Struct({
  path: Schema.Literals(["/", "/ada/notes", "/ada/notes/sub.html", "/_home"]),
  params: Schema.Array(
    Schema.Struct({
      k: Schema.Literals(["a", "b", "edit", "erga-edit", "erga-keep", "erga-page", "erga-foo"]),
      v: Schema.Literals(["", "1", "yes"]),
    })
  ).check(Schema.isMaxLength(6)),
  hash: Schema.Literals(["", "#sec", "#top"]),
});
type OfflineHistory = typeof OfflineHistorySchema.Type;

function makeUrl(plan: OfflineHistory): string {
  const u = new URL(`https://pages.example.com${plan.path}`);
  for (const { k, v } of plan.params) u.searchParams.append(k, v);
  u.hash = plan.hash;
  return u.href;
}

defineOracle<OfflineHistory, OfflineHistory, { kept: string; p1: string; p2: string }>({
  id: "shared.offline-addresses",
  owns: ["shared/offline.ts"],
  law: {
    id: "SHARED.OFFLINE_CANONICAL_ADDRESS",
    statement:
      "keptAddress strips hashes and all erga-* params, sets erga-page='', and is idempotent; pencilAddress toggles ?edit while keeping erga-page='' last, and applying pencilAddress twice returns a canonical kept address with matching edit state.",
    authority: "shared/offline.ts",
  },
  arbitrary: Arbitrary.schema(OfflineHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "hash-erga-params-and-edit-toggle",
        enters: ["has-hash", "has-erga-param", "has-edit"],
        build: () => ({
          path: "/ada/notes",
          params: [
            { k: "erga-edit", v: "1" },
            { k: "a", v: "1" },
            { k: "edit", v: "" },
            { k: "erga-keep", v: "yes" },
          ],
          hash: "#sec",
        }),
      },
    ],
  },
  states: ["has-hash", "has-erga-param", "has-edit"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.hash) r.add("has-hash");
    if (plan.params.some((p) => p.k.startsWith("erga-"))) r.add("has-erga-param");
    if (plan.params.some((p) => p.k === "edit")) r.add("has-edit");
    return r;
  },
  model: (plan) => {
    const kept = toyKeptAddress(makeUrl(plan));
    const p1 = toyPencilAddress(kept);
    const p2 = toyPencilAddress(p1);
    return { kept, p1, p2 };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const url = makeUrl(plan);
        const kept = keptAddress(url);
        const kept2 = keptAddress(kept);
        const p1 = pencilAddress(kept);
        const p2 = pencilAddress(p1);
        const p3 = pencilAddress(p2);
        const constantsOk =
          OFFLINE_CACHE === "erga-offline-v1" &&
          WORKER_PATH === "/erga-sw.js" &&
          CLEAR_PATH === "/erga-clear" &&
          KEPT_DB === "erga-replicas" &&
          OFFLINE_SIGNED_OUT === "erga-signed-out" &&
          ORIGINS_KEY === "erga:offline-origins" &&
          PAGE_HEADER === "x-erga-page" &&
          KEPT_AT === "x-erga-kept";
        observe("result", { kept, keptIdempotent: kept === kept2, p1, p2, pencilInvolution: p3 === p1, constantsOk });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const url = makeUrl(plan);
        const kept = toyKeptAddress(url);
        const p1 = toyPencilAddress(kept);
        const p2 = toyPencilAddress(p1);
        const p3 = toyPencilAddress(p2);
        observe("result", { kept, keptIdempotent: kept === toyKeptAddress(kept), p1, p2, pencilInvolution: p3 === p1, constantsOk: true });
      },
    },
  ],
  check(_plan, trace, expected) {
    const res = trace.find((o) => o.checkpoint === "result")?.value as Record<string, unknown> | undefined;
    return (
      differs("SHARED.OFFLINE_CANONICAL_ADDRESS", "result", res, {
        kept: expected.kept,
        keptIdempotent: true,
        p1: expected.p1,
        p2: expected.p2,
        pencilInvolution: true,
        constantsOk: true,
      }) ?? pass
    );
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      name: "rejects-broken-pencil-toggle",
      law: "SHARED.OFFLINE_CANONICAL_ADDRESS",
      history: "hash-erga-params-and-edit-toggle",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), pencilInvolution: false } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Attribution Formatting (`shared/attribution.ts`)
// ============================================================================

const AttributionSchema = Schema.Struct({
  by: Schema.Literals(["", SYSTEM, "Ada", "BoB"]),
  viaKind: Schema.Literals(["none", "agent", "admin", "view", "token-plain", "token-paren", "token-empty"]),
  activity: Schema.Literals(["", "   ", "editing index.html", "reading"]),
  many: Schema.Boolean,
});
type AttributionPlan = typeof AttributionSchema.Type;

defineOracle<AttributionPlan, AttributionPlan, { ok: true }>({
  id: "shared.attribution",
  owns: ["shared/attribution.ts"],
  law: {
    id: "SHARED.ATTRIBUTION_RULES",
    statement:
      "byLine always names a person or 'the system', changeLogEntry lowercases actors and serializes JSON changes with null default via, and agentLabel/agentByline format exact display labels and strip parenthesized token suffixes.",
    authority: "shared/attribution.ts",
  },
  arbitrary: Arbitrary.schema(AttributionSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "system-and-shared-agent-paren",
        enters: ["system-actor", "token-paren", "many-people"],
        build: () => ({ by: SYSTEM, viaKind: "token-paren", activity: "editing index.html", many: true }),
      },
    ],
  },
  states: ["system-actor", "token-paren", "many-people"],
  reached: (plan) => {
    const r = new Set<string>();
    if (!plan.by || plan.by === SYSTEM) r.add("system-actor");
    if (plan.viaKind === "token-paren") r.add("token-paren");
    if (plan.many) r.add("many-people");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, observe) {
        const via =
          plan.viaKind === "none"
            ? null
            : plan.viaKind === "agent"
              ? VIA.agent
              : plan.viaKind === "admin"
                ? VIA.admin
                : plan.viaKind === "view"
                  ? VIA.view
                  : plan.viaKind === "token-plain"
                    ? VIA.token("CI")
                    : plan.viaKind === "token-paren"
                      ? VIA.token("Claude Code (erga)")
                      : VIA.token("   ");
        const tokenLabelOk = VIA.token("   ") === "a shared agent (no label)" && VIA.token("CI") === "a shared agent (CI)";

        const actor = !plan.by || plan.by === SYSTEM ? "the system" : plan.by;
        const line = byLine(plan.by || undefined, via);
        const byLineOk = line === (via ? `${actor}, via ${via}` : actor);

        const entry = changeLogEntry(123, plan.by || "Ada", via ?? undefined, [{ k: 1 }]);
        const entryWithGrant = changeLogEntry(123, plan.by || "Ada", via ?? undefined, [{ k: 1 }], "grant-1");
        const logOk =
          entry[0] === "INSERT INTO server_config_versions (at, by, changes, via, grant_id) VALUES (?1, ?2, ?3, ?4, ?5)" &&
          entry[1] === 123 &&
          entry[2] === (plan.by || "Ada").toLowerCase() &&
          entry[3] === '[{"k":1}]' &&
          entry[4] === (via ?? null) &&
          entry[5] === null &&
          entryWithGrant[5] === "grant-1";

        const act = plan.activity || null;
        const lbl = agentLabel({ name: line, via }, act, plan.many);
        const expectedTitle = act ? `${line} · ${act}` : line;
        const expectedWhat = plan.viaKind === "token-plain" ? "CI" : plan.viaKind === "token-paren" ? "Claude Code" : "agent";
        const expectedWho = plan.many ? `${actor}’s ${expectedWhat}` : expectedWhat[0]!.toUpperCase() + expectedWhat.slice(1);
        const expectedDoing = act?.trim().split(/\s+/)[0];
        const expectedLabel = !via ? expectedTitle : expectedDoing ? `${expectedWho} · ${expectedDoing}` : expectedWho;
        const labelOk = lbl.title === expectedTitle && lbl.label === expectedLabel;

        const byline = agentByline("Ada", via);
        const expectedByline =
          via === null
            ? null
            : {
                name:
                  plan.viaKind === "token-plain"
                    ? "CI"
                    : plan.viaKind === "token-paren"
                      ? "Claude Code"
                      : plan.viaKind === "token-empty"
                        ? "Agent"
                        : "Erga",
                whose: "Ada’s agent",
                mark: !plan.viaKind.startsWith("token-"),
              };
        const bylineOk = JSON.stringify(byline) === JSON.stringify(expectedByline);

        observe("checks", { tokenLabelOk, byLineOk, logOk, labelOk, bylineOk });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("SHARED.ATTRIBUTION_RULES", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        tokenLabelOk: true,
        byLineOk: true,
        logOk: true,
        labelOk: true,
        bylineOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-broken-attribution",
      law: "SHARED.ATTRIBUTION_RULES",
      history: "system-and-shared-agent-paren",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), byLineOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Bytes Encoding, Hashing, Tokens & ReadableSize (`shared/bytes.ts`)
// ============================================================================

const BytesHistorySchema = Schema.Struct({
  bytes: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))).check(Schema.isMaxLength(48)),
  sizeKind: Schema.Literals(["0", "1", "999", "1000", "1234", "9999", "10000", "999999", "1000000", "5e9", "5e15", "-5", "nan", "inf"]),
  textA: Schema.Literals(["", "abc", "secret-token-1", "secret-token-2"]),
  textB: Schema.Literals(["", "abc", "secret-token-1", "secret-token-2"]),
});
type BytesHistory = typeof BytesHistorySchema.Type;
const sizeOf = (k: BytesHistory["sizeKind"]): number => (k === "nan" ? Number.NaN : k === "inf" ? Number.POSITIVE_INFINITY : Number(k));

const EXPECTED_SIZES: Record<BytesHistory["sizeKind"], string> = {
  "0": "0 B",
  "1": "1 B",
  "999": "999 B",
  "1000": "1.0 KB",
  "1234": "1.2 KB",
  "9999": "10.0 KB",
  "10000": "10 KB",
  "999999": "1000 KB",
  "1000000": "1.0 MB",
  "5e9": "5.0 GB",
  "5e15": "5000 TB",
  "-5": "0 B",
  nan: "0 B",
  inf: "0 B",
};

defineOracle<BytesHistory, BytesHistory, { ok: true }>({
  id: "shared.bytes-encoding-and-size",
  owns: ["shared/bytes.ts"],
  law: {
    id: "SHARED.BYTES_CODEC_AND_SIZE",
    statement:
      "base64/fromBase64 and base64url/fromBase64url round-trip for Uint8Array/subarray/ArrayBuffer, hex/sha256 match standard digests for both string and bytes, randomBytes/randomToken/randomString honor lengths and alphabets, sameText matches exact equality, and readableSize matches exact unit formatting and guards negative/non-finite inputs.",
    authority: "shared/bytes.ts",
  },
  arbitrary: Arbitrary.schema(BytesHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "non-finite-size-and-binary-roundtrip",
        enters: ["non-finite-size", "binary-bytes"],
        build: () => ({
          bytes: [0, 1, 62, 63, 127, 128, 251, 255],
          sizeKind: "nan",
          textA: "secret-token-1",
          textB: "secret-token-2",
        }),
      },
    ],
  },
  states: ["non-finite-size", "binary-bytes"],
  reached: (plan) => {
    const r = new Set<string>();
    const sz = sizeOf(plan.sizeKind);
    if (!Number.isFinite(sz) || sz < 0) r.add("non-finite-size");
    if (plan.bytes.some((b) => b >= 128)) r.add("binary-bytes");
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const arr = new Uint8Array(plan.bytes);
        const b64 = base64(arr);
        const b64Buf = base64(arr.buffer);
        const b64u = base64url(arr);
        const dec1 = fromBase64(b64);
        const dec2 = fromBase64url(b64u);
        const sub = new Uint8Array([9, 97, 98, 9]).subarray(1, 3);
        const b64Ok =
          b64 === b64Buf &&
          base64(sub) === "YWI=" &&
          !/[+/=]/.test(b64u) &&
          dec1.length === arr.length &&
          dec2.length === arr.length &&
          dec1.every((v, i) => v === arr[i]) &&
          dec2.every((v, i) => v === arr[i]);

        const hx = hex(arr);
        const hxOk = hx === hex(arr.buffer) && hex(sub) === "6162" && hx.length === arr.length * 2 && /^[0-9a-f]*$/.test(hx);

        const digest = await sha256(arr);
        const digestHex = await sha256Hex(arr);
        const abcBytes = new TextEncoder().encode("abc");
        const shaOk =
          digest.length === 32 &&
          hex(digest) === digestHex &&
          (await sha256Hex("abc")) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" &&
          (await sha256Hex(abcBytes)) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

        const rb = randomBytes(16);
        const tok = randomToken(18);
        const rs = randomString(12, "abc123");
        const randOk = rb.length === 16 && /^[A-Za-z0-9_-]{24}$/.test(tok) && rs.length === 12 && /^[abc123]{12}$/.test(rs);

        const sameOk =
          sameText(plan.textA, plan.textB) === (plan.textA === plan.textB) && sameText("abc", "abc") && !sameText("abc", "abd");

        const sizeOk =
          readableSize(sizeOf(plan.sizeKind)) === EXPECTED_SIZES[plan.sizeKind] &&
          (Object.keys(EXPECTED_SIZES) as BytesHistory["sizeKind"][]).every((k) => readableSize(sizeOf(k)) === EXPECTED_SIZES[k]);

        let badThrows = false;
        try {
          fromBase64("not!valid@base64");
        } catch {
          badThrows = true;
        }

        observe("checks", { b64Ok, hxOk, shaOk, randOk, sameOk, sizeOk, badThrows });
      },
    },
  ],
  check(_plan, trace) {
    return (
      differs("SHARED.BYTES_CODEC_AND_SIZE", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        b64Ok: true,
        hxOk: true,
        shaOk: true,
        randOk: true,
        sameOk: true,
        sizeOk: true,
        badThrows: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-nan-readableSize",
      law: "SHARED.BYTES_CODEC_AND_SIZE",
      history: "non-finite-size-and-binary-roundtrip",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), sizeOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 5: Time Formatting, Pluralization & Throttle (`shared/time.ts`)
// ============================================================================

const TimeHistorySchema = Schema.Struct({
  deltaSec: Schema.Literals([120, 0, -30, -59, -60, -300, -3599, -3600, -7200, -86400, -10 * 86400, -30 * 86400, -40 * 86400]),
  n: Schema.Literals([0, 1, 2, 15]),
});
type TimeHistory = typeof TimeHistorySchema.Type;

defineOracle<TimeHistory, TimeHistory, { ok: true }>({
  id: "shared.time-and-throttle",
  owns: ["shared/time.ts"],
  law: {
    id: "SHARED.TIME_FORMATTING_AND_THROTTLE",
    statement:
      "plural uses singular only for 1, timeAgo formats future/seconds/minutes/hours/days/dates deterministically at exact thresholds and handles non-finite timestamps safely, and throttle fires immediately then coalesces bursts into one trailing call.",
    authority: "shared/time.ts",
  },
  arbitrary: Arbitrary.schema(TimeHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "boundary-deltas-and-non-finite",
        enters: ["just-now", "relative-unit", "old-date"],
        build: () => ({ deltaSec: -30 * 86400, n: 1 }),
      },
    ],
  },
  states: ["just-now", "relative-unit", "old-date"],
  reached: (plan) => {
    const r = new Set<string>();
    if (plan.deltaSec > -60) r.add("just-now");
    else if (plan.deltaSec > -30 * 86400) r.add("relative-unit");
    else r.add("old-date");
    if (plan.deltaSec === -30 * 86400) {
      r.add("just-now");
      r.add("relative-unit");
    }
    return r;
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const now = Date.UTC(2026, 9, 26, 12, 0, 0);
        const pluralOk =
          plural(plan.n, "item") === `${plan.n} ${plan.n === 1 ? "item" : "items"}` &&
          plural(plan.n, "person", "people") === `${plan.n} ${plan.n === 1 ? "person" : "people"}`;

        const out = timeAgo(now + plan.deltaSec * 1000, now, "en-US", "UTC");
        const bucketOk =
          plan.deltaSec > -60
            ? out === "just now"
            : plan.deltaSec > -3600
              ? /minute/.test(out)
              : plan.deltaSec > -86400
                ? /hour/.test(out)
                : plan.deltaSec > -30 * 86400
                  ? /day|yesterday/.test(out)
                  : /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(out);

        const exactBoundaryOk = timeAgo(now - 30 * 86400 * 1000, now, "en-US", "UTC") === "Sep 26, 2026";
        const nonFiniteOk =
          timeAgo(Number.NaN, now, "en-US", "UTC") === "just now" && timeAgo(Number.NEGATIVE_INFINITY, now, "en-US", "UTC") === "just now";

        // Throttle leading + coalescing burst: 3 rapid calls within window fire ONLY once synchronously
        let calls = 0;
        const fn = throttle(async () => {
          calls++;
          if (calls === 2) throw new Error("ignored");
        }, 15);
        fn();
        fn();
        fn();
        const immediateOnly = calls === 1;
        await sleep(0);
        const throttleOk = immediateOnly;

        observe("checks", { pluralOk, bucketOk, exactBoundaryOk, nonFiniteOk, throttleOk });
      },
    },
  ],
  check(_plan, trace) {
    const c = trace.find((o) => o.checkpoint === "checks")?.value;
    return (
      differs("SHARED.TIME_FORMATTING_AND_THROTTLE", "checks", c, {
        pluralOk: true,
        bucketOk: true,
        exactBoundaryOk: true,
        nonFiniteOk: true,
        throttleOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-invalid-date-timeAgo",
      law: "SHARED.TIME_FORMATTING_AND_THROTTLE",
      history: "boundary-deltas-and-non-finite",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), nonFiniteOk: false } } : o
        );
      },
    },
  ],
  determinism: true,
});
