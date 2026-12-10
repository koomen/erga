// Erga Oracles for Shared Pure Logic (Part 2): attribution, bytes.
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
import { defineOracle, differs, pass } from "../index.ts";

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
