// Erga Oracles for Registry Verification & the Shared Audit Core:
//   - deploy/deployer/registry.ts
//   - deploy/deployer/source.ts
//   - deploy/audit.ts (imported from pipeline-and-audit.ts)
//
// Survivors: 64 of the 77 faults that gaps.ts plants in deploy/deployer/registry.ts are caught.
//   - `return yield*` of a refusal as `return undefined` (8): the refusal ends the call before the return has a value,
//     so the fault never runs.
//   - ghcrUrl's "blob" as "" (1): any name but "token" and "manifest" gives the blob's address.
//   - the catch around unpackRelease (4): unpackRelease refused each bad bundle that was tried (not JSON, no
//     release.json, missing fields, a missing or unreadable file, bad base64) with a DeployError, which passes through
//     as it is or as a new one with the same message; no bundle was found that makes it fail with another error.

import { Arbitrary, Effect, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { type Fetch } from "../../../deploy/deployer/http.ts";
import { TryLater } from "../../../deploy/deployer/github.ts";
import { fetchRelease, releaseState } from "../../../deploy/deployer/registry.ts";
import {
  ghcrUrl,
  githubUrl,
  MAX_BYTES,
  packageOf,
  RELEASE_TYPE,
  releaseAddress,
  releaseLayer,
  sha256Hex,
} from "../../../deploy/deployer/source.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import "./pipeline-and-audit.ts";

// ================================================================ 2. Registry & Source Verification

const COMMIT_OK = "0123456789abcdef0123456789abcdef01234567";
const COMMIT_OTHER = "fedcba9876543210fedcba9876543210fedcba98";

const RegistryHistorySchema = Schema.Struct({
  branch: Schema.Literals(["main", "verify"]),
  commitKind: Schema.Literals(["valid", "short", "upper"]),
  // A status is the registry's answer. "drops": the call fails with an Error; "drops-text": with a text; "not-json":
  // it answers 200 with a body that is not JSON.
  tokenStatus: Schema.Literals([200, 404, 401, 403, 429, 500, 400, "drops", "drops-text", "not-json"]),
  manifestStatus: Schema.Literals([200, 404, 503, "not-json"]),
  manifestShape: Schema.Literals([
    "valid",
    "wrong-type",
    "bad-digest",
    "two-layers",
    "non-array-layers",
    "string-size",
    "float-size",
    "zero-size",
    "over-max-size",
  ]),
  // "wrong-digest": another release of the same commit, of the same size; "stops": the bundle's bytes end in a fault.
  blobKind: Schema.Literals(["valid", "404", "wrong-digest", "wrong-size-only", "wrong-version", "short-version", "corrupt-json", "stops"]),
});
type RegistryHistory = typeof RegistryHistorySchema.Type;

const happy: RegistryHistory = {
  branch: "main",
  commitKind: "valid",
  tokenStatus: 200,
  manifestStatus: 200,
  manifestShape: "valid",
  blobKind: "valid",
};

defineOracle({
  id: "deploy-registry-integrity",
  owns: ["deploy/deployer/registry.ts", "deploy/deployer/source.ts"],
  law: {
    id: "registry-digest-and-manifest-integrity",
    statement:
      "releaseLayer rejects every non-conformant manifest without throwing; releaseState and fetchRelease distinguish none, TryLater, and DeployError strictly and refuse digest, size, or commit mismatches.",
    authority: "deploy/deployer/registry.ts, deploy/deployer/source.ts",
  },
  arbitrary: Arbitrary.schema(RegistryHistorySchema),
  histories: {
    fixedSeeds: [333, 444],
    runs: 35,
    fixed: [
      {
        name: "happy-main-release",
        enters: ["fetch:ok", "state:released"],
        history: {
          branch: "main",
          commitKind: "valid",
          tokenStatus: 200,
          manifestStatus: 200,
          manifestShape: "valid",
          blobKind: "valid",
        },
      },
      {
        name: "non-array-layers-refused",
        enters: ["state:refused", "fetch:deploy-error"],
        history: {
          branch: "verify",
          commitKind: "valid",
          tokenStatus: 200,
          manifestStatus: 200,
          manifestShape: "non-array-layers",
          blobKind: "valid",
        },
      },
      {
        name: "string-size-refused",
        enters: ["state:refused", "fetch:deploy-error"],
        history: {
          branch: "main",
          commitKind: "valid",
          tokenStatus: 200,
          manifestStatus: 200,
          manifestShape: "string-size",
          blobKind: "valid",
        },
      },
      {
        name: "float-size-refused",
        enters: ["state:refused", "fetch:deploy-error"],
        history: {
          branch: "main",
          commitKind: "valid",
          tokenStatus: 200,
          manifestStatus: 200,
          manifestShape: "float-size",
          blobKind: "valid",
        },
      },
      {
        name: "blob-digest-tampered",
        enters: ["state:released", "fetch:deploy-error"],
        history: {
          branch: "main",
          commitKind: "valid",
          tokenStatus: 200,
          manifestStatus: 200,
          manifestShape: "valid",
          blobKind: "wrong-digest",
        },
      },
      {
        name: "rate-limited-try-later",
        enters: ["state:try-later", "fetch:try-later"],
        history: {
          branch: "main",
          commitKind: "valid",
          tokenStatus: 429,
          manifestStatus: 200,
          manifestShape: "valid",
          blobKind: "valid",
        },
      },
      {
        name: "missing-manifest-none",
        enters: ["state:none", "fetch:null"],
        history: {
          branch: "main",
          commitKind: "valid",
          tokenStatus: 200,
          manifestStatus: 404,
          manifestShape: "valid",
          blobKind: "valid",
        },
      },
      { name: "bundle-gone", enters: ["state:released", "fetch:deploy-error"], history: { ...happy, blobKind: "404" } },
      {
        name: "bundle-of-another-size",
        enters: ["state:released", "fetch:deploy-error"],
        history: { ...happy, blobKind: "wrong-size-only" },
      },
      { name: "bundle-not-a-release", enters: ["state:released", "fetch:deploy-error"], history: { ...happy, blobKind: "corrupt-json" } },
      {
        name: "bundle-of-another-commit",
        enters: ["state:released", "fetch:deploy-error"],
        history: { ...happy, blobKind: "wrong-version" },
      },
      {
        name: "bundle-with-a-short-version",
        enters: ["state:released", "fetch:deploy-error"],
        history: { ...happy, blobKind: "short-version" },
      },
      { name: "bundle-stops", enters: ["state:released", "fetch:try-later"], history: { ...happy, branch: "verify", blobKind: "stops" } },
      { name: "token-call-drops", enters: ["state:try-later", "fetch:try-later"], history: { ...happy, tokenStatus: "drops" } },
      {
        name: "token-call-drops-with-text",
        enters: ["state:try-later", "fetch:try-later"],
        history: { ...happy, tokenStatus: "drops-text" },
      },
      { name: "token-not-json", enters: ["state:try-later", "fetch:try-later"], history: { ...happy, tokenStatus: "not-json" } },
      { name: "manifest-not-json", enters: ["state:try-later", "fetch:try-later"], history: { ...happy, manifestStatus: "not-json" } },
    ],
  },
  states: [
    "fetch:ok",
    "fetch:null",
    "fetch:deploy-error",
    "fetch:try-later",
    "state:released",
    "state:none",
    "state:refused",
    "state:try-later",
  ],
  measured: ["state:deploy-error"],
  model: (h: RegistryHistory) => {
    // What a person reads when the registry gave no answer to use: the release's address, and why.
    const said = (why: string) =>
      `GitHub's registry did not give the release ghcr.io/example/erga${h.branch == "verify" ? "-verify" : ""}:${COMMIT_OK}: ${why}. Try again in a moment.`;
    const later = (why: string) => ({ state: "try-later", fetch: "try-later", later: said(why) });
    if (h.commitKind !== "valid") return { state: "deploy-error", fetch: "deploy-error" };
    if (h.tokenStatus === "drops") return later("connection reset");
    if (h.tokenStatus === "drops-text") return later("no route");
    if (h.tokenStatus === 404) return { state: "none", fetch: "null" };
    if (h.tokenStatus === "not-json") return later("its token stopped");
    if (h.tokenStatus === 429 || h.tokenStatus >= 500) return later(`it answered ${h.tokenStatus}`);
    if (h.tokenStatus !== 200) return { state: "deploy-error", fetch: "deploy-error" };
    if (h.manifestStatus === 404) return { state: "none", fetch: "null" };
    if (h.manifestStatus === "not-json") return later("its manifest stopped");
    if (h.manifestStatus >= 500) return later(`it answered ${h.manifestStatus}`);
    if (h.manifestShape !== "valid") return { state: "refused", fetch: "deploy-error" };
    if (h.blobKind === "valid") return { state: "released", fetch: "ok" };
    if (h.blobKind === "stops") return { state: "released", fetch: "try-later", later: said("its bundle stopped") };
    return { state: "released", fetch: "deploy-error" };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: RegistryHistory, observe) => {
        const spec = { repo: "github.com/Example/Erga", branch: h.branch };
        const commit = h.commitKind === "valid" ? COMMIT_OK : h.commitKind === "short" ? COMMIT_OK.slice(0, 12) : COMMIT_OK.toUpperCase();

        // Check URL helpers + releaseLayer boundary & null probes
        const pkg = packageOf(spec);
        observe("urls", {
          pkg,
          addr: releaseAddress(spec, COMMIT_OK),
          refs: githubUrl(spec, "refs"),
          commits: githubUrl(spec, "commits"),
          tok: ghcrUrl(pkg, "token"),
          man: ghcrUrl(pkg, "manifest", COMMIT_OK),
          blb: ghcrUrl(pkg, "blob", "sha256:" + "a".repeat(64)),
          layerBoundariesOk:
            releaseLayer(null) === null &&
            releaseLayer(42) === null &&
            releaseLayer({ layers: [null] }) === null &&
            releaseLayer({ layers: [{ mediaType: RELEASE_TYPE, digest: `sha256:${"a".repeat(64)}`, size: MAX_BYTES }] }) !== null,
        });

        const bundleVersion =
          h.blobKind === "wrong-version"
            ? COMMIT_OTHER.slice(0, 12)
            : h.blobKind === "short-version"
              ? COMMIT_OK.slice(0, 8)
              : COMMIT_OK.slice(0, 12);
        const bundleBuilt = (built: string) =>
          new TextEncoder().encode(
            JSON.stringify({
              index: {
                version: bundleVersion,
                built,
                worker: { name: "erga", compatibilityDate: "2026-11-01", env: {} },
                mainModule: "index.js",
                modules: ["index.js"],
                assets: [],
                migrations: [],
              },
              files: { "bundle/index.js": Base64.encode(new TextEncoder().encode("export default {}")) },
            })
          );
        const goodBundleBytes = bundleBuilt("2026-12-01T00:00:00Z");
        const blobBytes =
          h.blobKind === "corrupt-json"
            ? new TextEncoder().encode("{bad")
            : h.blobKind === "wrong-digest"
              ? bundleBuilt("2026-12-02T00:00:00Z")
              : goodBundleBytes;
        const manifestBytes = h.blobKind === "wrong-digest" ? goodBundleBytes : blobBytes;
        const goodDigest = `sha256:${await sha256Hex(manifestBytes)}`;

        let manifestBody: unknown;
        const declaredSize = h.blobKind === "wrong-size-only" ? manifestBytes.byteLength + 1 : manifestBytes.byteLength;
        const goodLayer = { mediaType: RELEASE_TYPE, digest: goodDigest, size: declaredSize };
        switch (h.manifestShape) {
          case "valid":
            manifestBody = { layers: [goodLayer] };
            break;
          case "wrong-type":
            manifestBody = { layers: [{ ...goodLayer, mediaType: "application/octet-stream" }] };
            break;
          case "bad-digest":
            manifestBody = { layers: [{ ...goodLayer, digest: "sha256:nothex" }] };
            break;
          case "two-layers":
            manifestBody = { layers: [goodLayer, goodLayer] };
            break;
          case "non-array-layers":
            manifestBody = { layers: 12345 };
            break;
          case "string-size":
            manifestBody = { layers: [{ ...goodLayer, size: String(manifestBytes.byteLength) }] };
            break;
          case "float-size":
            manifestBody = { layers: [{ ...goodLayer, size: 12.5 }] };
            break;
          case "zero-size":
            manifestBody = { layers: [{ ...goodLayer, size: 0 }] };
            break;
          case "over-max-size":
            manifestBody = { layers: [{ ...goodLayer, size: MAX_BYTES + 1 }] };
            break;
        }

        // Direct releaseLayer probe must never throw
        let layerResult: "valid" | "null" | "threw";
        try {
          layerResult = releaseLayer(manifestBody) ? "valid" : "null";
        } catch {
          layerResult = "threw";
        }
        observe("layer_probe", layerResult);

        const mockFetch: Fetch = async (input) => {
          const url = String(input);
          if (url.includes("/token?")) {
            if (h.tokenStatus === "drops") throw new Error("connection reset");
            if (h.tokenStatus === "drops-text") return Promise.reject("no route");
            if (h.tokenStatus === "not-json") return new Response("<html>busy</html>", { status: 200 });
            return h.tokenStatus === 200 ? Response.json({ token: "tok-1" }) : new Response("err", { status: h.tokenStatus });
          }
          if (url.includes("/manifests/")) {
            if (h.manifestStatus === "not-json") return new Response("<html>busy</html>", { status: 200 });
            return h.manifestStatus === 200 ? Response.json(manifestBody) : new Response("err", { status: h.manifestStatus });
          }
          if (url.includes("/blobs/")) {
            if (h.blobKind === "404") return new Response("missing", { status: 404 });
            if (h.blobKind === "stops") {
              const cut = new ReadableStream({ start: (c) => c.error(new Error("cut")) });
              return new Response(cut, { status: 200 });
            }
            return new Response(blobBytes, { status: 200 });
          }
          return new Response("unexpected", { status: 404 });
        };

        const stRes = await Effect.runPromise(Effect.result(releaseState(mockFetch, spec, commit)));
        const stTag = stRes._tag === "Success" ? stRes.success : stRes.failure instanceof TryLater ? "try-later" : "deploy-error";
        observe("reach", `state:${stTag}`);

        const fetchRes = await Effect.runPromise(Effect.result(fetchRelease(mockFetch, spec, commit)));
        const fetchTag =
          fetchRes._tag === "Success"
            ? fetchRes.success === null
              ? "null"
              : fetchRes.success.version === COMMIT_OK.slice(0, 12)
                ? "ok"
                : "bad-release"
            : fetchRes.failure instanceof TryLater
              ? "try-later"
              : "deploy-error";
        observe("reach", `fetch:${fetchTag}`);
        const errMsg = fetchRes._tag === "Failure" ? fetchRes.failure.message : "";
        observe("err_checks", {
          authHintOk: !(h.commitKind === "valid" && (h.tokenStatus === 401 || h.tokenStatus === 403)) || errMsg.includes("must be public"),
          blob404Ok:
            !(
              h.commitKind === "valid" &&
              h.tokenStatus === 200 &&
              h.manifestStatus === 200 &&
              h.manifestShape === "valid" &&
              h.blobKind === "404"
            ) || errMsg.includes("not its bundle"),
        });

        observe("outcome", { state: stTag, fetch: fetchTag, ...(fetchTag == "try-later" ? { later: errMsg } : {}) });
      },
    },
  ],
  check: (h, trace, expected) => {
    const urls = trace.find((o) => o.checkpoint === "urls")?.value as Record<string, unknown>;
    const wantPkg = h.branch === "verify" ? "example/erga-verify" : "example/erga";
    if (
      urls.pkg !== wantPkg ||
      urls.refs !== "https://github.com/Example/Erga.git/info/refs?service=git-upload-pack" ||
      urls.commits !== `https://github.com/Example/Erga/commits/${h.branch}.atom` ||
      urls.tok !== `https://ghcr.io/token?service=ghcr.io&scope=repository:${wantPkg}:pull` ||
      urls.man !== `https://ghcr.io/v2/${wantPkg}/manifests/${COMMIT_OK}` ||
      urls.blb !== `https://ghcr.io/v2/${wantPkg}/blobs/sha256:${"a".repeat(64)}` ||
      urls.layerBoundariesOk !== true
    ) {
      return violation("registry-digest-and-manifest-integrity", "urls", "source URL or releaseLayer boundary mismatch", {
        actual: urls,
        expected: wantPkg,
      });
    }
    const errChecks = trace.find((o) => o.checkpoint === "err_checks")?.value as { authHintOk: boolean; blob404Ok: boolean };
    if (!errChecks.authHintOk || !errChecks.blob404Ok) {
      return violation("registry-digest-and-manifest-integrity", "err_checks", "registry error classification mismatch", {
        actual: errChecks,
        expected: true,
      });
    }
    const layer = trace.find((o) => o.checkpoint === "layer_probe")?.value;
    const wantLayer = h.manifestShape === "valid" ? "valid" : "null";
    if (layer !== wantLayer) {
      return violation(
        "registry-digest-and-manifest-integrity",
        "layer_probe",
        `releaseLayer(${h.manifestShape}) must return ${wantLayer}`,
        {
          actual: layer,
          expected: wantLayer,
        }
      );
    }
    const out = trace.find((o) => o.checkpoint === "outcome")?.value;
    return differs("registry-digest-and-manifest-integrity", "outcome", out, expected) ?? pass;
  },
  calibrations: [
    {
      name: "tampered-blob-accepted-caught",
      law: "registry-digest-and-manifest-integrity",
      history: "blob-digest-tampered",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "outcome" ? { ...o, value: { state: "released", fetch: "ok" } } : o)),
    },
  ],
});
