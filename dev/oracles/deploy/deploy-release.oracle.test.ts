// Erga Oracles for Release Format, Registry Verification, Shared Audit Core & Build Pipelines:
//   - deploy/deployer/release-format.ts
//   - deploy/deployer/registry.ts
//   - deploy/deployer/source.ts
//   - deploy/audit.ts (imported from pipeline-and-audit.ts)
//   - deploy/pipeline/bridge-release.ts (imported from pipeline-and-audit.ts)
//   - deploy/pipeline/build.ts (imported from pipeline-and-audit.ts)

import { Arbitrary, Effect, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { DeployError, type Fetch } from "../../../deploy/deployer/http.ts";
import { TryLater } from "../../../deploy/deployer/github.ts";
import { STATIC_MAX } from "../../../deploy/deployer/large.ts";
import { fetchRelease, releaseState } from "../../../deploy/deployer/registry.ts";
import { loadRelease, type ReleaseIndex, unpackRelease } from "../../../deploy/deployer/release-format.ts";
import {
  DEPLOYER_MODULE,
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
import "./deployer-http-github.ts";
import "./pipeline-and-audit.ts";

// ================================================================ 1. Release Format & Tampered Bundles

const BundleHistorySchema = Schema.Struct({
  version: Schema.Literals(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]),
  overrideVersion: Schema.Union([Schema.Undefined, Schema.Literals(["cccccccccccc"])]),
  modules: Schema.Array(Schema.Literals(["index.js", "chunk/a.js", "sub/b.js"])).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  assets: Schema.Array(Schema.Literals(["page.js", "_erga/style-1.css"])).check(Schema.isMaxLength(2)),
  migrations: Schema.Array(Schema.Literals(["0001_erga.sql", "0002_next.sql"])).check(Schema.isMaxLength(2)),
  withCelld: Schema.Boolean,
  withDeployer: Schema.Boolean,
  withGate: Schema.Boolean,
  withLarge: Schema.Boolean,
  tamper: Schema.Literals([
    "none",
    "bad-json",
    "no-index",
    "null-index",
    "array-index",
    "primitive-files",
    "non-string-file",
    "bad-base64",
    "missing-module",
    "traversal-dotdot",
    "traversal-abs",
    "traversal-dot",
    "traversal-empty-seg",
    "traversal-backslash",
    "traversal-nullbyte",
    "proto-key",
    "missing-built",
    "missing-main",
    "bad-worker",
    "bad-assets-list",
    "bad-migrations-list",
    "non-string-module-name",
    "empty-module-name",
    "duplicate-module",
  ]),
});
type BundleHistory = typeof BundleHistorySchema.Type;

function makeValidBundle(h: BundleHistory): { index: ReleaseIndex; files: Record<string, string> } {
  const uniq = (xs: readonly string[]) => [...new Set(xs)];
  const modules = uniq(h.modules);
  const assets = uniq(h.assets);
  const migrations = uniq(h.migrations);
  const files: Record<string, string> = {};
  const enc = (s: string) => Base64.encode(new TextEncoder().encode(s));
  for (const m of modules) files[`bundle/${m}`] = enc(`mod:${m}`);
  for (const a of assets) files[`assets/${a}`] = enc(`asset:${a}`);
  for (const g of migrations) files[`migrations/${g}`] = enc(`-- ${g}`);
  if (h.withCelld) files["celld/index.js"] = enc("celld-bytes");
  if (h.withDeployer) files[DEPLOYER_MODULE] = enc("deployer-bytes");
  const index: ReleaseIndex = {
    version: h.version,
    built: "2026-12-01T00:00:00Z",
    worker: { name: "erga", compatibilityDate: "2026-11-01", env: {} },
    mainModule: modules[0]!,
    modules,
    assets,
    migrations,
    ...(h.withGate ? { gate: "1".repeat(64) } : {}),
    ...(h.withLarge
      ? {
          large: [
            {
              path: `/_erga/shared/${"2".repeat(64)}/engine.wasm`,
              sha256: "2".repeat(64),
              size: STATIC_MAX + 1,
              source: "templates/shared/engine/engine.wasm",
            },
          ],
        }
      : {}),
  };
  return { index, files };
}

defineOracle({
  id: "deploy-release-format",
  owns: ["deploy/deployer/release-format.ts"],
  law: {
    id: "release-format-integrity",
    statement:
      "loadRelease and unpackRelease round-trip valid bundles faithfully and reject every malformed, tampered, path-traversing, or prototype-key bundle with DeployError.",
    authority: "deploy/deployer/release-format.ts",
  },
  arbitrary: Arbitrary.schema(BundleHistorySchema),
  histories: {
    fixedSeeds: [111, 222],
    runs: 35,
    fixed: [
      {
        name: "valid-full-bundle",
        enters: ["unpack:ok", "load:null-empty"],
        history: {
          version: "aaaaaaaaaaaa",
          overrideVersion: "cccccccccccc",
          modules: ["index.js", "chunk/a.js"],
          assets: ["page.js", "_erga/style-1.css"],
          migrations: ["0001_erga.sql"],
          withCelld: true,
          withDeployer: true,
          withGate: true,
          withLarge: true,
          tamper: "none",
        },
      },
      {
        name: "tamper-traversal-dotdot",
        enters: ["unpack:deploy-error"],
        history: {
          version: "aaaaaaaaaaaa",
          overrideVersion: undefined,
          modules: ["index.js"],
          assets: [],
          migrations: [],
          withCelld: false,
          withDeployer: false,
          withGate: false,
          withLarge: false,
          tamper: "traversal-dotdot",
        },
      },
      {
        name: "tamper-proto-key",
        enters: ["unpack:deploy-error"],
        history: {
          version: "aaaaaaaaaaaa",
          overrideVersion: undefined,
          modules: ["index.js"],
          assets: [],
          migrations: [],
          withCelld: false,
          withDeployer: false,
          withGate: false,
          withLarge: false,
          tamper: "proto-key",
        },
      },
      {
        name: "tamper-bad-base64",
        enters: ["unpack:deploy-error"],
        history: {
          version: "aaaaaaaaaaaa",
          overrideVersion: undefined,
          modules: ["index.js"],
          assets: [],
          migrations: [],
          withCelld: false,
          withDeployer: false,
          withGate: false,
          withLarge: false,
          tamper: "bad-base64",
        },
      },
      {
        name: "tamper-primitive-files",
        enters: ["unpack:deploy-error"],
        history: {
          version: "aaaaaaaaaaaa",
          overrideVersion: undefined,
          modules: ["index.js"],
          assets: [],
          migrations: [],
          withCelld: false,
          withDeployer: false,
          withGate: false,
          withLarge: false,
          tamper: "primitive-files",
        },
      },
      {
        name: "tamper-duplicate-module",
        enters: ["unpack:ok"],
        history: {
          version: "aaaaaaaaaaaa",
          overrideVersion: undefined,
          modules: ["index.js"],
          assets: [],
          migrations: [],
          withCelld: false,
          withDeployer: false,
          withGate: false,
          withLarge: false,
          tamper: "duplicate-module",
        },
      },
    ],
  },
  states: ["unpack:ok", "unpack:deploy-error", "load:null-empty"],
  measured: ["unpack:raw-crash"],
  model: (h) => ({
    shouldSucceed: h.tamper === "none" || h.tamper === "duplicate-module",
    expectedVersion: h.overrideVersion ?? h.version,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const emptyLoad = await loadRelease(async () => null);
        if (emptyLoad === null) observe("reach", "load:null-empty");
        const badJsonLoad = await loadRelease(async () => new TextEncoder().encode("{bad")).then(
          () => false,
          (e) => e instanceof DeployError && e.message.length > 0
        );
        observe("empty_load", { isNull: emptyLoad === null, badJsonLoad });

        const base = makeValidBundle(h);
        let raw: string;
        if (h.tamper === "bad-json") raw = "{not-json";
        else if (h.tamper === "no-index") raw = JSON.stringify({ files: base.files });
        else if (h.tamper === "null-index") raw = JSON.stringify({ index: null, files: base.files });
        else if (h.tamper === "array-index") raw = JSON.stringify({ index: [], files: base.files });
        else if (h.tamper === "primitive-files") raw = JSON.stringify({ index: base.index, files: "not-an-object" });
        else if (h.tamper === "non-string-file")
          raw = JSON.stringify({ index: base.index, files: { ...base.files, [`bundle/${base.index.modules[0]}`]: 12345 } });
        else if (h.tamper === "bad-base64")
          raw = JSON.stringify({ index: base.index, files: { ...base.files, [`bundle/${base.index.modules[0]}`]: "%%%not-base64%%%" } });
        else if (h.tamper === "missing-module") {
          const files = { ...base.files };
          delete files[`bundle/${base.index.modules[0]}`];
          raw = JSON.stringify({ index: base.index, files });
        } else if (h.tamper === "traversal-dotdot")
          raw = JSON.stringify({ index: { ...base.index, modules: ["../secret.txt"] }, files: { "bundle/../secret.txt": "eA==" } });
        else if (h.tamper === "traversal-abs")
          raw = JSON.stringify({
            index: { ...base.index, assets: ["/etc/passwd"] },
            files: { ...base.files, "assets//etc/passwd": "eA==" },
          });
        else if (h.tamper === "traversal-dot")
          raw = JSON.stringify({ index: { ...base.index, modules: ["./index.js"] }, files: { "bundle/./index.js": "eA==" } });
        else if (h.tamper === "traversal-empty-seg")
          raw = JSON.stringify({ index: { ...base.index, modules: ["a//b.js"] }, files: { "bundle/a//b.js": "eA==" } });
        else if (h.tamper === "traversal-backslash")
          raw = JSON.stringify({ index: { ...base.index, modules: ["a\\b.js"] }, files: { "bundle/a\\b.js": "eA==" } });
        else if (h.tamper === "traversal-nullbyte")
          raw = JSON.stringify({ index: { ...base.index, modules: ["a\0b.js"] }, files: { "bundle/a\0b.js": "eA==" } });
        else if (h.tamper === "proto-key")
          raw = JSON.stringify({ index: { ...base.index, modules: ["__proto__"] }, files: { "bundle/__proto__": "eA==" } });
        else if (h.tamper === "missing-built") raw = JSON.stringify({ index: { ...base.index, built: 123 }, files: base.files });
        else if (h.tamper === "missing-main") raw = JSON.stringify({ index: { ...base.index, mainModule: null }, files: base.files });
        else if (h.tamper === "bad-worker") raw = JSON.stringify({ index: { ...base.index, worker: [] }, files: base.files });
        else if (h.tamper === "bad-assets-list") raw = JSON.stringify({ index: { ...base.index, assets: "nope" }, files: base.files });
        else if (h.tamper === "bad-migrations-list") raw = JSON.stringify({ index: { ...base.index, migrations: {} }, files: base.files });
        else if (h.tamper === "non-string-module-name")
          raw = JSON.stringify({ index: { ...base.index, modules: [42] }, files: base.files });
        else if (h.tamper === "empty-module-name")
          raw = JSON.stringify({ index: { ...base.index, modules: [""] }, files: { "bundle/": "eA==" } });
        else if (h.tamper === "duplicate-module") {
          const m0 = base.index.modules[0]!;
          raw = JSON.stringify({ index: { ...base.index, modules: [m0, m0] }, files: base.files });
        } else {
          raw = JSON.stringify(base);
        }

        try {
          const rel = await unpackRelease(new TextEncoder().encode(raw), h.overrideVersion);
          observe("reach", "unpack:ok");
          const dec = new TextDecoder();
          observe("outcome", {
            ok: true,
            version: rel.version,
            moduleTexts: Object.fromEntries(Object.entries(rel.modules).map(([k, v]) => [k, dec.decode(v)])),
            assetKeys: Object.keys(rel.assets).sort(),
            migrations: rel.migrations,
            celldText: rel.celld ? dec.decode(rel.celld) : null,
            deployerText: rel.deployer ? dec.decode(rel.deployer) : null,
            hasGate: Boolean(rel.gate),
            hasLarge: Boolean(rel.large?.length),
          });
        } catch (e) {
          const isDeployError = e instanceof DeployError;
          observe("reach", isDeployError ? "unpack:deploy-error" : "unpack:raw-crash");
          observe("outcome", {
            ok: false,
            isDeployError,
            nonEmptyMsg: e instanceof Error && e.message.length > 0,
            name: e instanceof Error ? e.name : typeof e,
          });
        }
      },
    },
  ],
  check: (h, trace, expected) => {
    const empty = trace.find((o) => o.checkpoint === "empty_load")?.value as { isNull: boolean; badJsonLoad: boolean };
    if (!empty.isNull || !empty.badJsonLoad)
      return violation("release-format-integrity", "empty_load", "loadRelease empty/bad-json contract failed");
    const out = trace.find((o) => o.checkpoint === "outcome")?.value as Record<string, unknown>;
    if (expected.shouldSucceed) {
      if (!out.ok) {
        return violation("release-format-integrity", "outcome", `valid bundle (${h.tamper}) should unpack cleanly`, {
          actual: out,
          expected: { ok: true },
        });
      }
      if (out.version !== expected.expectedVersion) {
        return violation("release-format-integrity", "outcome", "unpacked version mismatch", {
          actual: out.version,
          expected: expected.expectedVersion,
        });
      }
      const migrations = out.migrations as Record<string, string>;
      for (const m of new Set(h.migrations)) {
        if (migrations[m] !== `-- ${m}`) return violation("release-format-integrity", "outcome", `migration ${m} content mismatch`);
      }
      if (h.withCelld && out.celldText !== "celld-bytes") return violation("release-format-integrity", "outcome", "celld bytes mismatch");
      if (h.withDeployer && out.deployerText !== "deployer-bytes")
        return violation("release-format-integrity", "outcome", "deployer bytes mismatch");
      const assetKeys = out.assetKeys as string[];
      if (assetKeys.some((k) => !k.startsWith("/") || k.startsWith("//"))) {
        return violation("release-format-integrity", "outcome", "asset keys must have single leading slash", {
          actual: assetKeys,
          expected: "single leading /",
        });
      }
      return pass;
    }
    if (out.ok || !out.isDeployError || !out.nonEmptyMsg) {
      return violation("release-format-integrity", "outcome", `tampered bundle (${h.tamper}) must fail with non-empty DeployError`, {
        actual: out,
        expected: { ok: false, isDeployError: true, nonEmptyMsg: true },
      });
    }
    return pass;
  },
  calibrations: [
    {
      name: "accepted-traversal-caught",
      law: "release-format-integrity",
      history: "tamper-traversal-dotdot",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "outcome" ? { ...o, value: { ok: true, version: "aaaaaaaaaaaa" } } : o)),
    },
  ],
});

// ================================================================ 2. Registry & Source Verification

const COMMIT_OK = "0123456789abcdef0123456789abcdef01234567";
const COMMIT_OTHER = "fedcba9876543210fedcba9876543210fedcba98";

const RegistryHistorySchema = Schema.Struct({
  branch: Schema.Literals(["main", "verify"]),
  commitKind: Schema.Literals(["valid", "short", "upper"]),
  tokenStatus: Schema.Literals([200, 404, 401, 403, 429, 500, 400]),
  manifestStatus: Schema.Literals([200, 404, 503]),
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
  blobKind: Schema.Literals(["valid", "404", "wrong-digest", "wrong-size-only", "wrong-version", "short-version", "corrupt-json"]),
});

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
  model: (h) => {
    if (h.commitKind !== "valid") return { state: "deploy-error", fetch: "deploy-error" };
    if (h.tokenStatus === 404) return { state: "none", fetch: "null" };
    if (h.tokenStatus === 429 || h.tokenStatus >= 500) return { state: "try-later", fetch: "try-later" };
    if (h.tokenStatus !== 200) return { state: "deploy-error", fetch: "deploy-error" };
    if (h.manifestStatus === 404) return { state: "none", fetch: "null" };
    if (h.manifestStatus >= 500) return { state: "try-later", fetch: "try-later" };
    if (h.manifestShape !== "valid") return { state: "refused", fetch: "deploy-error" };
    if (h.blobKind === "valid") return { state: "released", fetch: "ok" };
    return { state: "released", fetch: "deploy-error" };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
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
        const goodBundleBytes = new TextEncoder().encode(
          JSON.stringify({
            index: {
              version: bundleVersion,
              built: "2026-12-01T00:00:00Z",
              worker: { name: "erga", compatibilityDate: "2026-11-01", env: {} },
              mainModule: "index.js",
              modules: ["index.js"],
              assets: [],
              migrations: [],
            },
            files: { "bundle/index.js": Base64.encode(new TextEncoder().encode("export default {}")) },
          })
        );
        const blobBytes =
          h.blobKind === "corrupt-json"
            ? new TextEncoder().encode("{bad")
            : h.blobKind === "wrong-digest"
              ? new Uint8Array(goodBundleBytes.map((b, i) => (i === 0 ? b ^ 1 : b)))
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
            return h.tokenStatus === 200 ? Response.json({ token: "tok-1" }) : new Response("err", { status: h.tokenStatus });
          }
          if (url.includes("/manifests/")) {
            return h.manifestStatus === 200 ? Response.json(manifestBody) : new Response("err", { status: h.manifestStatus });
          }
          if (url.includes("/blobs/")) {
            if (h.blobKind === "404") return new Response("missing", { status: 404 });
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

        observe("outcome", { state: stTag, fetch: fetchTag });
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
