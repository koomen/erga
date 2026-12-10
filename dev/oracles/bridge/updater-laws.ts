// Dual-target Erga Oracle for the Bridge Auto-Updater (`bridge/core/updater.ts`):
//   - Turn-safe lifecycle (pending_restart preservation, single download, terminal ready, busy deferral)
//   - Pinned origin normalization, strict HTTPS/localhost HTTP scheme gate, SHA-256 verification
//   - downloadAndSwap path traversal confinement & SHA-256 mismatch rejection

import { Arbitrary, Schema } from "effect";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  bridgeDir,
  downloadAndSwap,
  fetchUpdateManifest,
  markCurrentHealthy,
  normalizeUpdateSource,
  pinnedUrl,
  readPinnedOrigin,
  sha256Hex,
  type UpdateEffect,
  type UpdateEvent,
  type UpdateState,
  updateStep,
  writePinnedOrigin,
} from "../../../bridge/core/updater.ts";
import { BRIDGE_BUNDLE, BRIDGE_LATEST } from "../../../shared/bridge-install.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { withFetchStub, withTempDir } from "./helpers.ts";
import { mkPinned, type PinnedCase, PinnedCaseSchema, type UpdaterHistory, UpdaterHistorySchema } from "./schemas.ts";
import { toyNormalizeUpdateSource, toyPinnedUrl, toySha256Hex, toyUpdateStep } from "./toy.ts";

// ================================================================ 1. Turn-safe auto-updater lifecycle

type UpdaterStepFn = (state: UpdateState, ev: UpdateEvent) => { state: UpdateState; effects: UpdateEffect[] };

interface UpdaterStepObs {
  readonly op: string;
  readonly beforeAt: UpdateState["at"];
  readonly beforeNextVersion: string | null;
  readonly manifestVer: string | null;
  readonly afterAt: UpdateState["at"];
  readonly version: string;
  readonly effects: readonly UpdateEffect[];
}

function driveUpdater(stepFn: UpdaterStepFn, h: UpdaterHistory, observe: (cp: string, val: unknown) => void): void {
  let state: UpdateState = { at: "idle", version: h.initialVersion };
  const log: UpdaterStepObs[] = [];
  let restarts = 0;

  const dispatch = (before: UpdateState, op: string, ev: UpdateEvent): UpdateState => {
    const res = stepFn(before, ev);
    const after = res.state;

    if (before.at === "ready") {
      observe("reach", "post-ready-noop");
    } else if (ev.on === "check") {
      observe("reach", before.at === "idle" || before.at === "error" ? "idle-to-checking" : "check-ignored-busy-phase");
    } else if (ev.on === "manifest") {
      if (before.at === "downloading") observe("reach", "manifest-ignored-downloading");
      else if (!ev.manifest.version || !ev.manifest.sha256)
        observe("reach", before.at === "pending_restart" ? "pending-restart-preserved" : "manifest-empty-field");
      else if (ev.manifest.version === before.version)
        observe("reach", before.at === "pending_restart" ? "pending-restart-preserved" : "manifest-same-version");
      else if (before.at === "pending_restart" && before.nextVersion === ev.manifest.version)
        observe("reach", "manifest-dedup-pending-restart");
      else if (before.at === "pending_restart") observe("reach", "manifest-upgrade-pending-restart");
      else observe("reach", "manifest-start-download");
    } else if (ev.on === "up_to_date") {
      observe("reach", before.at === "pending_restart" ? "pending-restart-preserved" : "up-to-date");
    } else if (ev.on === "swapped") observe("reach", ev.busy ? "swapped-busy-defer" : "swapped-idle-restart");
    else if (ev.on === "turn_idle") observe("reach", before.at === "pending_restart" ? "turn-idle-restart" : "turn-idle-noop");
    else if (ev.on === "fail") observe("reach", before.at === "pending_restart" ? "pending-restart-preserved" : "fail-to-error");

    for (const fx of res.effects) if (fx.do === "restart") restarts++;
    log.push({
      op,
      beforeAt: before.at,
      beforeNextVersion: before.at === "pending_restart" || before.at === "ready" ? before.nextVersion : null,
      manifestVer: ev.on === "manifest" ? ev.manifest.version : null,
      afterAt: after.at,
      version: after.version,
      effects: res.effects,
    });
    return after;
  };

  for (const item of h.ops) {
    switch (item.op) {
      case "check":
        state = dispatch(state, "check", { on: "check" });
        break;
      case "manifest_same":
        state = dispatch(state, "manifest_same", { on: "manifest", manifest: { version: h.initialVersion, sha256: "abc" } });
        break;
      case "manifest_empty_ver":
        state = dispatch(state, "manifest_empty_ver", { on: "manifest", manifest: { version: "", sha256: "abc" } });
        break;
      case "manifest_empty_sha":
        state = dispatch(state, "manifest_empty_sha", { on: "manifest", manifest: { version: "v2", sha256: "" } });
        break;
      case "manifest_new":
        state = dispatch(state, `manifest_new:${item.ver}`, { on: "manifest", manifest: { version: item.ver, sha256: item.sha } });
        break;
      case "up_to_date":
        state = dispatch(state, "up_to_date", { on: "up_to_date" });
        break;
      case "swapped":
        if (state.at !== "downloading") continue;
        state = dispatch(state, `swapped:${String(item.busy)}`, {
          on: "swapped",
          nextVersion: state.target.version,
          bundlePath: `/bridge/versions/${state.target.version}/bridge.js`,
          ...(item.busy !== undefined ? { busy: item.busy } : {}),
        });
        break;
      case "turn_idle":
        state = dispatch(state, "turn_idle", { on: "turn_idle" });
        break;
      case "fail":
        if (state.at === "idle" || state.at === "error") continue;
        state = dispatch(state, "fail", { on: "fail", message: item.msg });
        break;
    }
  }

  observe("steps", log);
  observe("summary", { finalAt: state.at, version: state.version, restarts });
}

defineOracle({
  id: "bridge-updater-lifecycle",
  owns: ["bridge/core/updater.ts"],
  law: {
    id: "bridge.updater.lifecycle",
    statement:
      "updateStep preserves running version, treats ready as terminal, rejects concurrent downloads while downloading, preserves pending_restart across stale/empty manifests, up_to_date, and fail, never restarts while busy, and recovers from error via check.",
    authority: "bridge/core/updater.ts",
  },
  arbitrary: Arbitrary.schema(UpdaterHistorySchema),
  states: [
    "idle-to-checking",
    "check-ignored-busy-phase",
    "manifest-same-version",
    "manifest-empty-field",
    "manifest-start-download",
    "manifest-ignored-downloading",
    "manifest-dedup-pending-restart",
    "manifest-upgrade-pending-restart",
    "pending-restart-preserved",
    "up-to-date",
    "swapped-idle-restart",
    "swapped-busy-defer",
    "turn-idle-restart",
    "turn-idle-noop",
    "fail-to-error",
    "post-ready-noop",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "busy-swap-deferred-preserved-upgraded-and-terminal-ready",
        enters: [
          "idle-to-checking",
          "check-ignored-busy-phase",
          "manifest-start-download",
          "manifest-ignored-downloading",
          "swapped-busy-defer",
          "pending-restart-preserved",
          "manifest-dedup-pending-restart",
          "manifest-upgrade-pending-restart",
          "turn-idle-restart",
          "post-ready-noop",
        ],
        build: (): UpdaterHistory => ({
          initialVersion: "v1",
          ops: [
            { op: "check" },
            { op: "check" },
            { op: "manifest_new", ver: "v2", sha: "aaa111" },
            { op: "manifest_new", ver: "v3", sha: "bbb222" },
            { op: "check" },
            { op: "swapped", busy: true },
            { op: "check" },
            { op: "manifest_same" },
            { op: "manifest_empty_ver" },
            { op: "up_to_date" },
            { op: "fail", msg: "network" },
            { op: "manifest_new", ver: "v2", sha: "aaa111" },
            { op: "manifest_new", ver: "v3", sha: "bbb222" },
            { op: "swapped", busy: true },
            { op: "turn_idle" },
            { op: "check" },
            { op: "manifest_new", ver: "v2", sha: "aaa111" },
            { op: "up_to_date" },
          ],
        }),
      },
      {
        name: "same-empty-up-to-date-fail-recover-and-idle-swap",
        enters: [
          "idle-to-checking",
          "manifest-same-version",
          "manifest-empty-field",
          "up-to-date",
          "fail-to-error",
          "turn-idle-noop",
          "swapped-idle-restart",
        ],
        build: (): UpdaterHistory => ({
          initialVersion: "v1",
          ops: [
            { op: "turn_idle" },
            { op: "check" },
            { op: "manifest_same" },
            { op: "check" },
            { op: "manifest_empty_ver" },
            { op: "check" },
            { op: "manifest_empty_sha" },
            { op: "check" },
            { op: "up_to_date" },
            { op: "check" },
            { op: "fail", msg: "network" },
            { op: "turn_idle" },
            { op: "check" },
            { op: "manifest_new", ver: "v2", sha: "aaa111" },
            { op: "swapped", busy: false },
          ],
        }),
      },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => driveUpdater(updateStep, h, obs) },
    { name: "toy", kind: "toy", drive: (h, obs) => driveUpdater(toyUpdateStep, h, obs) },
  ],
  model: () => null,
  check: (h, trace) => {
    const fail = (cp: string, msg: string, actual: unknown, expected: unknown) =>
      violation("bridge.updater.lifecycle", cp, msg, { actual, expected });
    const steps = trace.find((o) => o.checkpoint === "steps")?.value as UpdaterStepObs[];
    const summary = trace.find((o) => o.checkpoint === "summary")?.value as { restarts: number };

    if (summary.restarts > 1) return fail("single-restart", "at most one restart may fire", summary.restarts, "<= 1");
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]!;
      if (s.version !== h.initialVersion) return fail(`step[${i}].version`, "version must not mutate", s.version, h.initialVersion);
      if (s.beforeAt === "ready") {
        if (s.afterAt !== "ready" || s.effects.length !== 0) {
          return fail(`step[${i}].ready-terminal`, "ready is terminal", s, "ready/[]");
        }
        continue;
      }
      if (s.op === "swapped:true" && (s.afterAt !== "pending_restart" || s.effects.length !== 0)) {
        return fail(`step[${i}].busy-swap`, "busy swap must defer to pending_restart", s, "pending_restart/[]");
      }
      if ((s.op === "swapped:false" || s.op === "swapped:undefined") && (s.afterAt !== "ready" || s.effects[0]?.do !== "restart")) {
        return fail(`step[${i}].idle-swap`, "idle swap must emit restart", s, "ready/restart");
      }
      if (s.op === "turn_idle") {
        if (s.beforeAt === "pending_restart" && (s.afterAt !== "ready" || s.effects[0]?.do !== "restart")) {
          return fail(`step[${i}].turn-idle`, "turn_idle in pending_restart must restart", s, "ready/restart");
        }
        if (s.beforeAt !== "pending_restart" && (s.afterAt !== s.beforeAt || s.effects.length !== 0)) {
          return fail(`step[${i}].turn-idle-noop`, "turn_idle outside pending_restart must be noop", s, s.beforeAt);
        }
      }
      if (s.op === "check") {
        const busyPhase = s.beforeAt === "checking" || s.beforeAt === "downloading" || s.beforeAt === "pending_restart";
        if (busyPhase && (s.afterAt !== s.beforeAt || s.effects.length !== 0)) {
          return fail(`step[${i}].check-dedup`, "check during active phase must be noop", s, s.beforeAt);
        }
        if (!busyPhase && (s.afterAt !== "checking" || s.effects[0]?.do !== "fetch_manifest")) {
          return fail(`step[${i}].check-start`, "check from idle/error must fetch_manifest", s, "checking/fetch_manifest");
        }
      }
      if (s.op === "manifest_same" || s.op === "manifest_empty_ver" || s.op === "manifest_empty_sha") {
        const expectAt = s.beforeAt === "downloading" || s.beforeAt === "pending_restart" ? s.beforeAt : "idle";
        if (s.afterAt !== expectAt || s.effects.length !== 0) {
          return fail(`step[${i}].no-update`, "same/empty manifest must preserve downloading/pending_restart or idle", s, `${expectAt}/[]`);
        }
      }
      if (s.op === "up_to_date") {
        const expectAt = s.beforeAt === "pending_restart" ? "pending_restart" : "idle";
        if (s.afterAt !== expectAt || s.effects.length !== 0) {
          return fail(`step[${i}].up-to-date`, "up_to_date must preserve pending_restart or idle", s, `${expectAt}/[]`);
        }
      }
      if (s.op.startsWith("manifest_new:")) {
        if (s.beforeAt === "downloading") {
          if (s.afterAt !== "downloading" || s.effects.length !== 0) {
            return fail(`step[${i}].single-download`, "downloading must not emit concurrent download", s, "downloading/[]");
          }
        } else if (s.beforeAt === "pending_restart" && s.beforeNextVersion === s.manifestVer) {
          if (s.afterAt !== "pending_restart" || s.effects.length !== 0) {
            return fail(`step[${i}].manifest-dedup`, "duplicate pending_restart target must be noop", s, "pending_restart/[]");
          }
        } else if (s.afterAt !== "downloading" || s.effects[0]?.do !== "download_and_swap") {
          return fail(`step[${i}].manifest-download`, "new manifest must download_and_swap", s, "downloading/download_and_swap");
        }
      }
      if (s.op === "fail") {
        const expectAt = s.beforeAt === "pending_restart" ? "pending_restart" : "error";
        if (s.afterAt !== expectAt || s.effects.length !== 0) {
          return fail(`step[${i}].fail`, "fail must enter error (or preserve pending_restart) with no effects", s, `${expectAt}/[]`);
        }
      }
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  determinism: true,
  calibrations: [
    {
      name: "rejects-restart-while-busy",
      law: "bridge.updater.lifecycle",
      history: "busy-swap-deferred-preserved-upgraded-and-terminal-ready",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps"
            ? {
                ...o,
                value: (o.value as UpdaterStepObs[]).map((s) =>
                  s.op === "swapped:true" ? { ...s, afterAt: "ready", effects: [{ do: "restart", nextVersion: "v2" }] } : s
                ),
              }
            : o
        ),
    },
    {
      name: "rejects-escaped-ready",
      law: "bridge.updater.lifecycle",
      history: "busy-swap-deferred-preserved-upgraded-and-terminal-ready",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps"
            ? {
                ...o,
                value: (o.value as UpdaterStepObs[]).map((s) => (s.beforeAt === "ready" ? { ...s, afterAt: "checking" } : s)),
              }
            : o
        ),
    },
  ],
});

// ================================================================ 2. Pinned update origin & scheme gate

interface PinnedOps {
  readonly normalize: (raw: string) => string;
  readonly pinnedUrl: (origin: string, path: string) => string;
  readonly sha256: (bytes: Uint8Array) => string;
}

function drivePinned(ops: PinnedOps, c: PinnedCase, observe: (cp: string, val: unknown) => void): void {
  const rawOrigin = `${c.scheme}://${c.host}${c.port}${c.basePath}${c.query}`;
  const normalized = ops.normalize(rawOrigin);
  if (c.basePath.endsWith("/") && c.basePath.length > 0) observe("reach", "trailing-slashes-stripped");

  const isLocal = c.host === "localhost" || c.host === "127.0.0.1" || c.host === "[::1]";
  let outcome: { ok: true; url: string } | { ok: false; err: string };
  try {
    const url = ops.pinnedUrl(rawOrigin, c.targetPath);
    outcome = { ok: true, url };
    if (c.scheme === "http") {
      observe(
        "reach",
        c.host === "localhost" ? "http-localhost-allowed" : c.host === "127.0.0.1" ? "http-127-allowed" : "http-ipv6-allowed"
      );
    } else if (c.targetPath === BRIDGE_LATEST) {
      observe("reach", normalized.length > new URL(normalized).origin.length ? "https-release-path-latest" : "https-origin-latest");
    } else if (c.targetPath === BRIDGE_BUNDLE) {
      observe("reach", normalized.length > new URL(normalized).origin.length ? "https-release-path-bundle" : "https-origin-bundle");
    } else {
      observe("reach", "https-custom-path");
    }
  } catch (e) {
    outcome = { ok: false, err: e instanceof Error ? e.message : String(e) };
    if (c.scheme === "http" && !isLocal) observe("reach", "http-remote-refused");
    else if (c.scheme !== "https" && c.scheme !== "http") observe("reach", "non-http-scheme-refused");
  }

  const digest = ops.sha256(new TextEncoder().encode(c.payload));
  observe("reach", "sha256-digest");
  observe("result", { normalized, outcome, digest });
}

defineOracle({
  id: "bridge-updater-pinned-url",
  owns: ["bridge/core/updater.ts"],
  law: {
    id: "bridge.updater.pinned_url",
    statement:
      "normalizeUpdateSource strips trailing slashes/query/fragment; pinnedUrl permits https: anywhere and http: only on localhost/127.0.0.1/[::1] (refusing ftp:/ws: even on localhost); sha256Hex returns lowercase 64-char hex.",
    authority: "bridge/core/updater.ts",
  },
  arbitrary: Arbitrary.schema(PinnedCaseSchema),
  states: [
    "https-origin-latest",
    "https-origin-bundle",
    "https-release-path-latest",
    "https-release-path-bundle",
    "https-custom-path",
    "http-localhost-allowed",
    "http-127-allowed",
    "http-ipv6-allowed",
    "http-remote-refused",
    "non-http-scheme-refused",
    "trailing-slashes-stripped",
    "sha256-digest",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "https-origin-latest",
        enters: ["https-origin-latest", "trailing-slashes-stripped", "sha256-digest"],
        build: (): PinnedCase =>
          mkPinned({ basePath: "/", query: "?ref=main#top", targetPath: BRIDGE_LATEST, payload: "bridge-bundle-v1" }),
      },
      {
        name: "https-origin-bundle",
        enters: ["https-origin-bundle", "sha256-digest"],
        build: (): PinnedCase => mkPinned({ port: ":8443" }),
      },
      {
        name: "https-release-path-latest",
        enters: ["https-release-path-latest", "trailing-slashes-stripped", "sha256-digest"],
        build: (): PinnedCase =>
          mkPinned({ host: "github.example.com", basePath: "/rel///", targetPath: BRIDGE_LATEST, payload: "hello\nworld" }),
      },
      {
        name: "https-release-path-bundle",
        enters: ["https-release-path-bundle", "sha256-digest"],
        build: (): PinnedCase =>
          mkPinned({ host: "github.example.com", basePath: "/org/repo/releases/download/bridge-latest", payload: "bridge-bundle-v1" }),
      },
      {
        name: "https-custom-path",
        enters: ["https-custom-path", "sha256-digest"],
        build: (): PinnedCase =>
          mkPinned({ basePath: "/org/repo/releases/download/bridge-latest", targetPath: "/custom/asset.txt", payload: "bridge-bundle-v1" }),
      },
      {
        name: "http-localhost-allowed",
        enters: ["http-localhost-allowed", "sha256-digest"],
        build: (): PinnedCase => mkPinned({ scheme: "http", host: "localhost", port: ":4400" }),
      },
      {
        name: "http-127-allowed",
        enters: ["http-127-allowed", "sha256-digest"],
        build: (): PinnedCase => mkPinned({ scheme: "http", host: "127.0.0.1", port: ":4400", targetPath: BRIDGE_LATEST }),
      },
      {
        name: "http-ipv6-allowed",
        enters: ["http-ipv6-allowed", "sha256-digest"],
        build: (): PinnedCase => mkPinned({ scheme: "http", host: "[::1]", port: ":4400" }),
      },
      {
        name: "http-remote-refused",
        enters: ["http-remote-refused", "sha256-digest"],
        build: (): PinnedCase => mkPinned({ scheme: "http" }),
      },
      {
        name: "ftp-localhost-refused",
        enters: ["non-http-scheme-refused", "sha256-digest"],
        build: (): PinnedCase => mkPinned({ scheme: "ftp", host: "localhost" }),
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (c, obs) => drivePinned({ normalize: normalizeUpdateSource, pinnedUrl, sha256: sha256Hex }, c, obs),
    },
    {
      name: "toy",
      kind: "toy",
      drive: (c, obs) => drivePinned({ normalize: toyNormalizeUpdateSource, pinnedUrl: toyPinnedUrl, sha256: toySha256Hex }, c, obs),
    },
  ],
  model: (c) => {
    const raw = `${c.scheme}://${c.host}${c.port}${c.basePath}${c.query}`;
    const u = new URL(raw);
    const trimmedPath = u.pathname.replace(/\/+$/, "");
    const normalized = trimmedPath && trimmedPath !== "/" ? `${u.origin}${trimmedPath}` : u.origin;
    const isLocal = c.host === "localhost" || c.host === "127.0.0.1" || c.host === "[::1]";
    const allowed = c.scheme === "https" || (c.scheme === "http" && isLocal);
    const asset = c.targetPath === BRIDGE_LATEST ? "latest.json" : c.targetPath === BRIDGE_BUNDLE ? "bridge.js" : null;
    const expectedUrl = asset
      ? trimmedPath && trimmedPath !== "/"
        ? `${normalized}/${asset}`
        : `${u.origin}/bridge/${asset}`
      : `${u.origin}${c.targetPath}`;
    return { normalized, allowed, expectedUrl, expectedDigest: toySha256Hex(new TextEncoder().encode(c.payload)) };
  },
  check: (_c, trace, expected) => {
    const res = trace.find((o) => o.checkpoint === "result")?.value as {
      normalized: string;
      outcome: { ok: true; url: string } | { ok: false; err: string };
      digest: string;
    };
    const normDiff = differs("bridge.updater.pinned_url", "normalized", res.normalized, expected.normalized);
    if (normDiff) return normDiff;
    if (expected.allowed) {
      if (!res.outcome.ok) {
        return violation("bridge.updater.pinned_url", "allowed-origin", "expected allowed origin to resolve", {
          actual: res.outcome,
          expected: { ok: true, url: expected.expectedUrl },
        });
      }
      const urlDiff = differs("bridge.updater.pinned_url", "url", res.outcome.url, expected.expectedUrl);
      if (urlDiff) return urlDiff;
    } else if (res.outcome.ok) {
      return violation("bridge.updater.pinned_url", "refused-origin", "forbidden scheme or remote http origin must be refused", {
        actual: res.outcome,
        expected: { ok: false },
      });
    }
    if (!/^[0-9a-f]{64}$/.test(res.digest) || res.digest !== expected.expectedDigest) {
      return violation("bridge.updater.pinned_url", "sha256", "digest must match 64-char lowercase SHA-256", {
        actual: res.digest,
        expected: expected.expectedDigest,
      });
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  determinism: true,
  calibrations: [
    {
      name: "rejects-allowed-http-remote",
      law: "bridge.updater.pinned_url",
      history: "http-remote-refused",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: { ...(o.value as Record<string, unknown>), outcome: { ok: true, url: "http://erga.example.com/bridge/bridge.js" } },
              }
            : o
        ),
    },
    {
      name: "rejects-allowed-ftp-localhost",
      law: "bridge.updater.pinned_url",
      history: "ftp-localhost-refused",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: { ...(o.value as Record<string, unknown>), outcome: { ok: true, url: "ftp://localhost/bridge/bridge.js" } },
              }
            : o
        ),
    },
  ],
});

// ================================================================ 3. downloadAndSwap path confinement & SHA-256 gate

const SwapVersionSchema = Schema.Struct({
  version: Schema.Literals(["", "..", ".", "v1.2.3", "../escape", "v2/evil"]),
  badSha: Schema.Boolean,
  httpError: Schema.Boolean,
});

type SwapVersionCase = typeof SwapVersionSchema.Type;

defineOracle({
  id: "bridge-updater-download-confinement",
  owns: ["bridge/core/updater.ts"],
  law: {
    id: "bridge.updater.download_confinement",
    statement:
      "downloadAndSwap must reject empty/'.'/'..' version traversal, sanitize version chars with '_', reject HTTP errors and SHA-256 mismatches, accept case-insensitive SHA-256, keep every swapped bundle strictly under <home>/bridge/versions/, clear stale .healthy, and preserve previous symlink target without self-pointing on same-version re-install.",
    authority: "bridge/core/updater.ts",
  },
  arbitrary: Arbitrary.schema(SwapVersionSchema),
  states: ["rejected-traversal", "rejected-http", "rejected-sha-mismatch", "swapped-inside-versions"],
  histories: {
    fixedSeeds: [0],
    runs: 12,
    fixed: [
      { name: "empty-version", history: { version: "", badSha: false, httpError: false }, enters: ["rejected-traversal"] },
      { name: "dotdot-traversal", history: { version: "..", badSha: false, httpError: false }, enters: ["rejected-traversal"] },
      { name: "dot-traversal", history: { version: ".", badSha: false, httpError: false }, enters: ["rejected-traversal"] },
      { name: "http-500", history: { version: "v1.2.3", badSha: false, httpError: true }, enters: ["rejected-http"] },
      { name: "sha-mismatch", history: { version: "v1.2.3", badSha: true, httpError: false }, enters: ["rejected-sha-mismatch"] },
      { name: "sanitized-slash", history: { version: "v2/evil", badSha: false, httpError: false }, enters: ["swapped-inside-versions"] },
      { name: "valid-swap", history: { version: "v1.2.3", badSha: false, httpError: false }, enters: ["swapped-inside-versions"] },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (c: SwapVersionCase, observe) => {
        const bytes = new TextEncoder().encode("console.log('bridge');");
        const bytes2 = new TextEncoder().encode("console.log('bridge-next');");
        const sha = c.badSha ? "0".repeat(64) : sha256Hex(bytes);
        await withTempDir("erga-upd-", async (home) => {
          let call = 0;
          await withFetchStub(
            () => {
              call++;
              if (c.httpError) return new Response("err", { status: 500 });
              return new Response(call === 1 ? bytes : bytes2, { status: 200 });
            },
            async () => {
              const versionsRoot = `${resolve(join(home, "bridge", "versions"))}/`;
              try {
                const res = await downloadAndSwap("https://erga.example.com", { version: c.version, sha256: sha }, home);
                const inside = resolve(res.bundlePath).startsWith(versionsRoot);
                const curPath = join(home, "bridge", "current");
                const prevPath = join(home, "bridge", "previous");
                const v1Dir = resolve(join(home, "bridge", "versions", res.version));
                let prevIsSymlink = !existsSync(prevPath) && lstatSync(curPath).isSymbolicLink() && readlinkSync(curPath) === v1Dir;
                if (c.version === "v1.2.3") {
                  const sha2 = sha256Hex(bytes2);
                  await downloadAndSwap("https://erga.example.com", { version: "v1.2.4", sha256: sha2 }, home);
                  const v2Dir = resolve(join(home, "bridge", "versions", "v1.2.4"));
                  // Upgrade points previous -> v1.2.3 and current -> v1.2.4
                  const upgOk =
                    existsSync(prevPath) &&
                    lstatSync(prevPath).isSymbolicLink() &&
                    readlinkSync(prevPath) === v1Dir &&
                    readlinkSync(curPath) === v2Dir;
                  // Mark v1.2.4 healthy, then re-install SAME v1.2.4 with uppercase SHA-256: clears .healthy & keeps previous -> v1.2.3!
                  markCurrentHealthy(home);
                  const markedHealthy = existsSync(join(v2Dir, ".healthy"));
                  await downloadAndSwap("https://erga.example.com", { version: "v1.2.4", sha256: sha2.toUpperCase() }, home);
                  const sameVerOk = !existsSync(join(v2Dir, ".healthy")) && readlinkSync(prevPath) === v1Dir;
                  prevIsSymlink = prevIsSymlink && upgOk && markedHealthy && sameVerOk;
                }
                observe("reach", "swapped-inside-versions");
                observe("result", { ok: true, inside, prevIsSymlink, version: res.version, errMsg: "" });
              } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                observe(
                  "reach",
                  msg.includes("SHA-256")
                    ? "rejected-sha-mismatch"
                    : msg.includes("download failed")
                      ? "rejected-http"
                      : "rejected-traversal"
                );
                observe("result", { ok: false, inside: true, prevIsSymlink: true, version: "", errMsg: msg });
              }
            }
          );
        });
      },
    },
  ],
  model: (c) => {
    const safeVer = c.version.replace(/[^a-zA-Z0-9._-]+/g, "_");
    const invalidVer = !safeVer || safeVer === "." || safeVer === "..";
    return { shouldSucceed: !invalidVer && !c.badSha && !c.httpError, safeVer, invalidVer };
  },
  check: (_c, trace, expected) => {
    const r = trace.find((o) => o.checkpoint === "result")?.value as {
      ok: boolean;
      inside: boolean;
      prevIsSymlink: boolean;
      version: string;
      errMsg: string;
    };
    if (!r.inside) {
      return violation("bridge.updater.download_confinement", "escape", "bundle escaped <home>/bridge/versions/", {
        actual: r,
        expected: { ok: expected.shouldSucceed, inside: true, prevIsSymlink: true },
      });
    }
    if (!r.prevIsSymlink) {
      return violation("bridge.updater.download_confinement", "previous-link", "upgrade must record previous symlink accurately", {
        actual: r,
        expected: { prevIsSymlink: true },
      });
    }
    if (expected.shouldSucceed && r.version !== expected.safeVer) {
      return differs("bridge.updater.download_confinement", "version", r.version, expected.safeVer)!;
    }
    if (expected.invalidVer && r.errMsg !== "Invalid bridge update version.") {
      return differs("bridge.updater.download_confinement", "invalid-ver-msg", r.errMsg, "Invalid bridge update version.")!;
    }
    return differs("bridge.updater.download_confinement", "outcome", r.ok, expected.shouldSucceed) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-escaped-bundle-path",
      law: "bridge.updater.download_confinement",
      history: "valid-swap",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ok: true, inside: false, prevIsSymlink: true, version: "v1.2.3", errMsg: "" } } : o
        ),
    },
  ],
});

// ================================================================ 4. Pinned origin IO, manifest fetch, markCurrentHealthy, non-symlink current fallback

defineOracle({
  id: "bridge-updater-io-contracts",
  owns: ["bridge/core/updater.ts"],
  law: {
    id: "bridge.updater.io_contracts",
    statement:
      "readPinnedOrigin/writePinnedOrigin normalize and persist the pinned origin (null on missing/invalid); fetchUpdateManifest enforces HTTPS/ok/required fields; markCurrentHealthy writes .healthy only when current exists; downloadAndSwap preserves non-symlink current as previous.",
    authority: "bridge/core/updater.ts",
  },
  states: ["io-all"],
  histories: {
    fixed: [{ name: "updater-io-all", history: "run", enters: ["io-all"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        const checks: Record<string, boolean> = {};
        await withTempDir("erga-upd-io-", async (home) => {
          // 1. bridgeDir, readPinnedOrigin missing/corrupt, writePinnedOrigin round-trip
          checks.bridgeDir = bridgeDir(home) === join(home, "bridge");
          checks.missingOrigin = readPinnedOrigin(home) === null;
          writePinnedOrigin("https://erga.example.com/rel///?x=1", home);
          checks.roundTripOrigin =
            readPinnedOrigin(home) === "https://erga.example.com/rel" &&
            readFileSync(join(home, "bridge", "origin"), "utf8") === "https://erga.example.com/rel\n";
          writeFileSync(join(home, "bridge", "origin"), "not-a-url\n");
          checks.corruptOrigin = readPinnedOrigin(home) === null;

          // 2. markCurrentHealthy: no-op when current missing, writes numeric timestamp + newline when current exists
          markCurrentHealthy(home);
          checks.noHealthyWithoutCurrent = !existsSync(join(home, "bridge", "current", ".healthy"));
          mkdirSync(join(home, "bridge", "current"), { recursive: true });
          markCurrentHealthy(home);
          const hContent = readFileSync(join(home, "bridge", "current", ".healthy"), "utf8");
          checks.healthyWritten = /^\d+\n$/.test(hContent);

          // 3. fetchUpdateManifest: valid, HTTP 500, missing version, missing sha256, non-HTTPS refused
          let mode: "ok" | "500" | "no-ver" | "no-sha" = "ok";
          let lastUrl = "";
          await withFetchStub(
            (input) => {
              lastUrl = String(input);
              if (mode === "500") return new Response("fail", { status: 500 });
              if (mode === "no-ver") return Response.json({ sha256: "abc" });
              if (mode === "no-sha") return Response.json({ version: "2.0.0" });
              return Response.json({ version: "2.0.0", sha256: "deadbeef" });
            },
            async () => {
              const m = await fetchUpdateManifest("https://erga.example.com");
              checks.manifestOk =
                lastUrl === "https://erga.example.com/bridge/latest.json" && m.version === "2.0.0" && m.sha256 === "deadbeef";
              const catchMsg = async (fn: () => Promise<unknown>) => {
                try {
                  await fn();
                  return "";
                } catch (e) {
                  return e instanceof Error ? e.message : String(e);
                }
              };
              mode = "500";
              checks.manifest500 =
                (await catchMsg(() => fetchUpdateManifest("https://erga.example.com"))) === "Update manifest failed (500)";
              mode = "no-ver";
              checks.manifestNoVer =
                (await catchMsg(() => fetchUpdateManifest("https://erga.example.com"))) === "Incomplete bridge update manifest.";
              mode = "no-sha";
              checks.manifestNoSha =
                (await catchMsg(() => fetchUpdateManifest("https://erga.example.com"))) === "Incomplete bridge update manifest.";
              checks.manifestNonHttps = (await catchMsg(() => fetchUpdateManifest("http://erga.example.com"))).includes(
                "Refusing non-HTTPS"
              );
            }
          );

          // 4. downloadAndSwap when `current` is a non-symlink regular file: previous symlink points to currentLink!
          await withTempDir("erga-upd-nonsym-", async (home2) => {
            const bytes = new TextEncoder().encode("// non-sym\n");
            mkdirSync(join(home2, "bridge"), { recursive: true });
            const curFile = join(home2, "bridge", "current");
            writeFileSync(curFile, "legacy");
            await withFetchStub(
              () => new Response(bytes, { status: 200 }),
              async () => {
                await downloadAndSwap("https://erga.example.com", { version: "v9", sha256: sha256Hex(bytes) }, home2);
                const prevLink = join(home2, "bridge", "previous");
                checks.nonSymlinkPrev =
                  lstatSync(prevLink).isSymbolicLink() &&
                  readlinkSync(prevLink) === curFile &&
                  lstatSync(curFile).isSymbolicLink() &&
                  readlinkSync(curFile) === resolve(join(home2, "bridge", "versions", "v9"));
              }
            );
          });
        });
        observe("reach", "io-all");
        observe("checks", checks);
      },
    },
  ],
  model: () => ({
    bridgeDir: true,
    missingOrigin: true,
    roundTripOrigin: true,
    corruptOrigin: true,
    noHealthyWithoutCurrent: true,
    healthyWritten: true,
    manifestOk: true,
    manifest500: true,
    manifestNoVer: true,
    manifestNoSha: true,
    manifestNonHttps: true,
    nonSymlinkPrev: true,
  }),
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("bridge.updater.io_contracts", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-broken-manifest-validation",
      law: "bridge.updater.io_contracts",
      history: "updater-io-all",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), manifestNoSha: false } } : o
        ),
    },
  ],
});
