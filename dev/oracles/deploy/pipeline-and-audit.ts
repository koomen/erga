// Erga Oracles for Shared Audit Core & Deploy Build/Bridge Pipelines:
//   - deploy/audit.ts
//   - deploy/pipeline/bridge-release.ts
//   - deploy/pipeline/build.ts
// Imported by dev/oracles/deploy/deploy-release.oracle.test.ts.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import {
  canonical,
  fact,
  factsText,
  fileList,
  githubBuild,
  parseJson,
  SECRET_NAMES,
  SECRETS_REQUIRED,
  settingFacts,
  sha256,
  shown,
  UNREAD,
  writeEvidenceFiles,
} from "../../../deploy/audit.ts";
import { packBridgeRelease } from "../../../deploy/pipeline/bridge-release.ts";
import { buildHere, buildIn, packRelease, spawnRunner } from "../../../deploy/pipeline/build.ts";
import { GIT_BIN, scratchRoot } from "../../../deploy/root.ts";
import { defineOracle, differs, pass } from "../index.ts";

let sharedRepo: { dir: string; head: string } | null = null;
function getScratchRepo(): { dir: string; head: string } {
  if (sharedRepo) return sharedRepo;
  const dir = mkdtempSync(join(scratchRoot(), "erga-pipe-repo-"));
  Bun.spawnSync([GIT_BIN, "init", "-q"], { cwd: dir });
  Bun.spawnSync([GIT_BIN, "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync([GIT_BIN, "config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "hi\n");
  Bun.spawnSync([GIT_BIN, "add", "README.md"], { cwd: dir });
  Bun.spawnSync([GIT_BIN, "commit", "-q", "-m", "init"], { cwd: dir });
  const head = Bun.spawnSync([GIT_BIN, "rev-parse", "HEAD"], { cwd: dir }).stdout.toString().trim();
  sharedRepo = { dir, head };
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  return sharedRepo;
}

function throwsMatching(fn: () => unknown, pattern: RegExp): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return pattern.test(e instanceof Error ? e.message : String(e));
  }
}

async function rejectsMatching(fn: () => Promise<unknown>, pattern: RegExp): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return pattern.test(e instanceof Error ? e.message : String(e));
  }
}

// ============================================================================
// LAW 1: deploy/audit.ts
// ============================================================================

const AuditCaseSchema = Schema.Struct({
  complete: Schema.Boolean,
  observedMissing: Schema.Boolean,
  extraObserved: Schema.Boolean,
  deployMatch: Schema.Boolean,
  secretValue: Schema.Literals(["s3cr3t-alpha", "top-secret-999"]),
});
type AuditHistory = typeof AuditCaseSchema.Type;

defineOracle({
  id: "deploy.audit.shared-core",
  owns: ["deploy/audit.ts"],
  law: {
    id: "deploy-audit-shared-core-safety",
    statement:
      "shown never leaks any secret value matching SECRET|PASSWORD|TOKEN|(^|_)KEY$ (rendering '(set)' or '(unset)'), while printing non-secrets verbatim; fact always fails closed (ok=false, observed=UNREAD) whenever observed is null/undefined even if ok=true is passed; canonical sorts object keys recursively so ERGA_DEPLOY compares equal regardless of key order; settingFacts honors complete=true vs complete=false and never exposes secret values in expected or observed; writeEvidenceFiles writes nested files and sorted SHA256SUMS returning sha256(SHA256SUMS); githubBuild returns null on unknown commits without fetching.",
    authority: "deploy/audit.ts",
  },
  arbitrary: Arbitrary.schema(AuditCaseSchema),
  histories: {
    fixedSeeds: [5601, 5602],
    runs: 8,
    fixed: [
      {
        name: "audit-complete-match",
        enters: ["aud:redact", "aud:settings", "aud:evidence"],
        history: {
          complete: true,
          observedMissing: false,
          extraObserved: false,
          deployMatch: true,
          secretValue: "s3cr3t-alpha",
        },
      },
      {
        name: "audit-incomplete-extra-mismatch",
        enters: ["aud:redact", "aud:settings", "aud:evidence"],
        history: {
          complete: false,
          observedMissing: false,
          extraObserved: true,
          deployMatch: false,
          secretValue: "top-secret-999",
        },
      },
      {
        name: "audit-observed-null-fail-closed",
        enters: ["aud:redact", "aud:settings", "aud:evidence"],
        history: {
          complete: true,
          observedMissing: true,
          extraObserved: false,
          deployMatch: true,
          secretValue: "s3cr3t-alpha",
        },
      },
    ],
  },
  states: ["aud:redact", "aud:settings", "aud:evidence"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: AuditHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        // 1. Secret redaction, fail-closed fact(), canonical JSON, parseJson, fileList
        const secretNames = ["SESSION_SECRET", "DB_PASSWORD", "AUTH_TOKEN", "KEY", "API_KEY"];
        const redactOk =
          UNREAD == "(could not be read)" &&
          SECRETS_REQUIRED.includes("SECRETS_KEY") &&
          SECRETS_REQUIRED.includes("SESSION_SECRET") &&
          SECRET_NAMES.includes("ANTHROPIC_API_KEY") &&
          secretNames.every((n) => shown(n, h.secretValue) == "(set)" && shown(n, undefined) == "(unset)") &&
          shown("KEYBOARD", "qwerty") == "qwerty" &&
          shown("PUBLIC_HOST", "erga.example.com") == "erga.example.com" &&
          shown("PUBLIC_HOST", undefined) == "(unset)";

        // fact() NEVER passes when observed is null/undefined, even when explicit ok=true!
        const fNull = fact("edge.tls", "edge", "1.3", null, true);
        const fUndef = fact("edge.hsts", "edge", "on", undefined, true);
        const fPass = fact("code.sha", "code", "abc", "abc");
        const fFail = fact("code.sha", "code", "abc", "xyz");
        const fOverride = fact("net.cidrs", "network", "10.0.0.0/8", "10.0.0.1", true);
        const factOk =
          !fNull.ok &&
          fNull.observed == UNREAD &&
          !fUndef.ok &&
          fUndef.observed == UNREAD &&
          fPass.ok &&
          !fFail.ok &&
          fOverride.ok &&
          canonical({ b: 1, a: { d: 2, c: [3, 4] } }) == '{"a":{"c":[3,4],"d":2},"b":1}' &&
          parseJson('{"x":1}').x == 1 &&
          parseJson("{bad") === null &&
          parseJson("") === null &&
          parseJson(undefined) === null &&
          fileList({ "z.txt": "222", "a.txt": "111" }) == "111  a.txt\n222  z.txt";

        if (check("redactOk", redactOk) && check("factOk", factOk)) observe("reach", "aud:redact");

        // 2. settingFacts: canonical ERGA_DEPLOY, secret non-leakage, complete vs incomplete, null observed!
        const want: Record<string, string> = {
          ERGA_DEPLOY: JSON.stringify({ b: 2, a: 1 }),
          HOST: "erga.example.com",
          SESSION_SECRET: h.secretValue,
        };
        const observed: Record<string, string> | null = h.observedMissing
          ? null
          : {
              ERGA_DEPLOY: h.deployMatch ? JSON.stringify({ a: 1, b: 2 }) : JSON.stringify({ a: 1, b: 9 }),
              HOST: "erga.example.com",
              SESSION_SECRET: h.secretValue,
              ...(h.extraObserved ? { EXTRA_TOKEN: h.secretValue } : {}),
            };
        const facts = settingFacts(want, observed, h.complete);
        const text = factsText(facts);
        const deployFact = facts.find((f) => f.id == "settings.ERGA_DEPLOY")!;
        const secretFact = facts.find((f) => f.id == "settings.SESSION_SECRET")!;
        const extraFact = facts.find((f) => f.id == "settings.EXTRA_TOKEN");

        const noSecretLeak = !text.includes(h.secretValue);
        const settingsOk =
          noSecretLeak &&
          facts.map((f) => f.id).join(",") == [...facts.map((f) => f.id)].sort().join(",") &&
          secretFact.expected == "(set)" &&
          (h.observedMissing
            ? facts.every((f) => !f.ok && f.observed == UNREAD)
            : deployFact.ok === h.deployMatch &&
              secretFact.ok === true &&
              secretFact.observed == "(set)" &&
              (!h.extraObserved ||
                (extraFact != null &&
                  !extraFact.ok &&
                  extraFact.observed == "(set)" &&
                  extraFact.expected == (h.complete ? "(unset)" : UNREAD)))) &&
          text.endsWith("\n") &&
          text.includes(deployFact.ok ? "PASS  settings.ERGA_DEPLOY" : "FAIL  settings.ERGA_DEPLOY");
        if (check("settingsOk", settingsOk)) observe("reach", "aud:settings");

        // 3. writeEvidenceFiles + githubBuild unknown commit fail-closed!
        const dir = mkdtempSync(join(scratchRoot(), "erga-audit-oracle-"));
        try {
          const files = { "sub/b.txt": "beta\n", "a.txt": "alpha\n" };
          const rootHash = writeEvidenceFiles(dir, files);
          const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8");
          const expectedSums = `${sha256("alpha\n")}  a.txt\n${sha256("beta\n")}  sub/b.txt\n`;
          const evidenceOk =
            readFileSync(join(dir, "a.txt"), "utf8") == "alpha\n" &&
            readFileSync(join(dir, "sub/b.txt"), "utf8") == "beta\n" &&
            sums == expectedSums &&
            rootHash == sha256(expectedSums);

          // Unknown commit prefix returns null cleanly (no network call)
          const unknownRel = await githubBuild("acme/erga", "main", "000000000000");
          const ghUnknownOk = unknownRel === null;

          if (check("evidenceOk", evidenceOk) && check("ghUnknownOk", ghUnknownOk)) {
            observe("reach", "aud:evidence");
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }

        observe("audit", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "audit")?.value;
    return differs("deploy-audit-shared-core-safety", "audit", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "secret-value-leaked-in-audit-facts-caught",
      law: "deploy-audit-shared-core-safety",
      history: "audit-complete-match",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "audit" ? { ...o, value: { failed: ["settingsOk"] } } : o)),
    },
  ],
});

// ============================================================================
// LAW 2: deploy/pipeline/bridge-release.ts & deploy/pipeline/build.ts
// ============================================================================

const PipelineCaseSchema = Schema.Struct({
  skipInstall: Schema.Boolean,
  spawnFail: Schema.Boolean,
  runSubproc: Schema.Boolean,
  bridgeErr: Schema.Literals(["none", "bad-slug", "no-manifest", "no-bridge-entry", "no-bundle"]),
  secret: Schema.Literals(["ghp_SecretToken1234", "tok_AlphaBeta9876"]),
});
type PipelineHistory = typeof PipelineCaseSchema.Type;

defineOracle({
  id: "deploy.pipeline.build-and-bridge",
  owns: ["deploy/pipeline/bridge-release.ts", "deploy/pipeline/build.ts"],
  law: {
    id: "deploy-pipeline-build-and-bridge-safety",
    statement:
      "packBridgeRelease validates owner/repo slugs, manifest.json, bridge fields, and bundle file existence, then writes bridge.js, latest.json ({version,sha256,size}), and executable (0o755) SHA-256-verifying install.sh bound to that repo; packRelease packs release.json plus recursive base64 files from subdirectories; buildIn runs frozen-lockfile install (unless skipInstall), build, and release with WORKERS_CI_COMMIT_SHA and returns a valid packed bundle; buildHere builds a real commit in a scratch git worktree and always removes the worktree even on build error; spawnRunner redacts both raw secrets and HTTP Basic base64('x:'+secret) from logged output and thrown error messages, enforces AbortSignal cancellation, and reports non-zero exit codes.",
    authority: "deploy/pipeline/bridge-release.ts, deploy/pipeline/build.ts",
  },
  arbitrary: Arbitrary.schema(PipelineCaseSchema),
  histories: {
    fixedSeeds: [5603],
    runs: 3,
    fixed: [
      {
        name: "pipe-full-ok",
        enters: ["pipe:bridge", "pipe:pack-and-build", "pipe:spawn-redact"],
        history: { skipInstall: false, spawnFail: false, runSubproc: true, bridgeErr: "none", secret: "ghp_SecretToken1234" },
      },
      {
        name: "pipe-skip-install-spawn-fail-bad-slug",
        enters: ["pipe:bridge", "pipe:pack-and-build", "pipe:spawn-redact"],
        history: { skipInstall: true, spawnFail: true, runSubproc: true, bridgeErr: "bad-slug", secret: "tok_AlphaBeta9876" },
      },
      {
        name: "pipe-no-manifest",
        enters: ["pipe:bridge", "pipe:pack-and-build"],
        history: { skipInstall: true, spawnFail: false, runSubproc: false, bridgeErr: "no-manifest", secret: "ghp_SecretToken1234" },
      },
      {
        name: "pipe-no-bridge-entry",
        enters: ["pipe:bridge", "pipe:pack-and-build"],
        history: { skipInstall: false, spawnFail: true, runSubproc: false, bridgeErr: "no-bridge-entry", secret: "tok_AlphaBeta9876" },
      },
      {
        name: "pipe-no-bundle",
        enters: ["pipe:bridge", "pipe:pack-and-build"],
        history: { skipInstall: true, spawnFail: false, runSubproc: false, bridgeErr: "no-bundle", secret: "ghp_SecretToken1234" },
      },
    ],
  },
  states: ["pipe:bridge", "pipe:pack-and-build", "pipe:spawn-redact"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: PipelineHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        const root = mkdtempSync(join(scratchRoot(), "erga-pipeline-oracle-"));
        try {
          // 1. deploy/pipeline/bridge-release.ts
          const bldDir = join(root, "bridge-build");
          const outDir = join(root, "bridge-out");
          mkdirSync(join(bldDir, "_erga"), { recursive: true });
          const bundleText = "console.log('bridge');\n";
          const bundleSha = new Bun.CryptoHasher("sha256").update(bundleText).digest("hex");

          let bridgeOk = false;
          if (h.bridgeErr == "bad-slug") {
            bridgeOk = throwsMatching(() => packBridgeRelease("../evil/slug", outDir, bldDir), /Invalid GitHub repository slug/);
          } else if (h.bridgeErr == "no-manifest") {
            bridgeOk = throwsMatching(() => packBridgeRelease("acme/erga", outDir, bldDir), /manifest\.json missing/);
          } else if (h.bridgeErr == "no-bridge-entry") {
            writeFileSync(join(bldDir, "manifest.json"), JSON.stringify({ files: {} }));
            bridgeOk = throwsMatching(() => packBridgeRelease("acme/erga", outDir, bldDir), /no bridge entry/);
          } else if (h.bridgeErr == "no-bundle") {
            writeFileSync(
              join(bldDir, "manifest.json"),
              JSON.stringify({
                bridge: { file: "/_erga/bridge-abc.js", version: "abc1234567", sha256: bundleSha, size: bundleText.length },
              })
            );
            bridgeOk = throwsMatching(() => packBridgeRelease("acme/erga", outDir, bldDir), /Built bridge bundle missing/);
          } else {
            writeFileSync(join(bldDir, "_erga/bridge-abc.js"), bundleText);
            writeFileSync(
              join(bldDir, "manifest.json"),
              JSON.stringify({
                bridge: { file: "/_erga/bridge-abc.js", version: "abc1234567", sha256: bundleSha, size: bundleText.length },
              })
            );
            const info = packBridgeRelease("acme/erga", outDir, bldDir);
            const latest = JSON.parse(readFileSync(join(outDir, "latest.json"), "utf8")) as {
              version: string;
              sha256: string;
              size: number;
            };
            const installSh = readFileSync(join(outDir, "install.sh"), "utf8");
            const mode = statSync(join(outDir, "install.sh")).mode & 0o777;
            bridgeOk =
              info.version == "abc1234567" &&
              info.sha256 == bundleSha &&
              info.size == bundleText.length &&
              readFileSync(join(outDir, "bridge.js"), "utf8") == bundleText &&
              latest.version == "abc1234567" &&
              latest.sha256 == bundleSha &&
              latest.size == bundleText.length &&
              installSh.includes("https://github.com/acme/erga/releases/download/bridge-latest") &&
              (mode & 0o111) != 0;
          }
          if (check("bridgeOk", bridgeOk)) observe("reach", "pipe:bridge");

          // 2. deploy/pipeline/build.ts: packRelease, buildIn, and buildHere (with real scratch git repo + worktree cleanup!)
          const relDir = join(root, "rel-sample");
          mkdirSync(join(relDir, "bundle/sub"), { recursive: true });
          mkdirSync(join(relDir, "assets"), { recursive: true });
          const sampleIndex = {
            version: "1234567890ab",
            main: "bundle/index.js",
            bundle: { "bundle/index.js": { sha256: sha256("export default {};") } },
            assets: { "assets/app.js": { sha256: sha256("alert(1)") } },
            migrations: [],
            config: { name: "erga" },
          };
          writeFileSync(join(relDir, "release.json"), JSON.stringify(sampleIndex));
          writeFileSync(join(relDir, "bundle/index.js"), "export default {};");
          writeFileSync(join(relDir, "bundle/sub/helper.js"), "export const h = 1;");
          writeFileSync(join(relDir, "assets/app.js"), "alert(1)");
          writeFileSync(join(relDir, "top-level-ignored.txt"), "skip");

          const packed = packRelease(relDir);
          const decoded = JSON.parse(new TextDecoder().decode(packed)) as {
            index: { version: string };
            files: Record<string, string>;
          };
          const packOk =
            decoded.index.version == "1234567890ab" &&
            Buffer.from(decoded.files["bundle/index.js"]!, "base64").toString("utf8") == "export default {};" &&
            Buffer.from(decoded.files["bundle/sub/helper.js"]!, "base64").toString("utf8") == "export const h = 1;" &&
            Buffer.from(decoded.files["assets/app.js"]!, "base64").toString("utf8") == "alert(1)" &&
            !("top-level-ignored.txt" in decoded.files);

          // buildIn with fake runner
          const inDir = join(root, "build-in");
          mkdirSync(inDir, { recursive: true });
          const ranCmds: Array<{ cmd: string[]; env?: Record<string, string> }> = [];
          const inLogs: string[] = [];
          const commitSha = "abcdef1234567890abcdef1234567890abcdef12";
          const builtBytes = await buildIn({
            dir: inDir,
            commit: commitSha,
            skipInstall: h.skipInstall,
            log: (l) => inLogs.push(l),
            run: async (cmd, o) => {
              ranCmds.push({ cmd, env: o.env });
              if (cmd.join(" ") == "bun run release") {
                const target = join(o.cwd, ".build/release");
                mkdirSync(join(target, "bundle"), { recursive: true });
                writeFileSync(join(target, "release.json"), JSON.stringify(sampleIndex));
                writeFileSync(join(target, "bundle/index.js"), "export default {};");
              }
            },
          });
          const expectedCmds = h.skipInstall
            ? ["bun run build", "bun run release"]
            : ["bun install --frozen-lockfile", "bun run build", "bun run release"];
          const buildInOk =
            ranCmds.map((c) => c.cmd.join(" ")).join("|") == expectedCmds.join("|") &&
            ranCmds[ranCmds.length - 1]!.env?.WORKERS_CI_COMMIT_SHA == commitSha &&
            builtBytes.byteLength > 20 &&
            inLogs.some((l) => l.includes(`built ${commitSha.slice(0, 12)}:`));

          // buildHere against shared scratch git repo: verifies worktree creation, unpackRelease, and cleanup!
          let buildHereOk = true;
          if (h.runSubproc) {
            const { dir: repoDir, head: headCommit } = getScratchRepo();
            let wtPath = "";
            const hereLogs: string[] = [];
            const release = await buildHere(headCommit, (l) => hereLogs.push(l), false, {
              clone: repoDir,
              run: async (cmd, o) => {
                wtPath = o.cwd;
                if (cmd.join(" ") == "bun run release") {
                  const target = join(o.cwd, ".build/release");
                  mkdirSync(join(target, "bundle"), { recursive: true });
                  const js = "export default { fetch() {} };";
                  const idx = {
                    version: headCommit.slice(0, 12),
                    built: "2026-12-10T00:00:00Z",
                    worker: { name: "erga", compatibilityDate: "2026-01-01", env: {} },
                    mainModule: "index.js",
                    modules: ["index.js"],
                    assets: [],
                    migrations: [],
                  };
                  writeFileSync(join(target, "release.json"), JSON.stringify(idx));
                  writeFileSync(join(target, "bundle/index.js"), js);
                }
              },
            });
            const badCommitRejected = await rejectsMatching(
              () => buildHere("0000000000000000000000000000000000000000", () => {}, false, { clone: repoDir }),
              /git worktree add failed/
            );
            buildHereOk =
              release.version == headCommit.slice(0, 12) &&
              wtPath.length > 0 &&
              !existsSync(wtPath) &&
              hereLogs.some((l) => l.startsWith("build: ")) &&
              badCommitRejected;
          }

          if (check("packOk", packOk) && check("buildInOk", buildInOk) && check("buildHereOk", buildHereOk)) {
            observe("reach", "pipe:pack-and-build");
          }

          // 3. spawnRunner: raw + HTTP Basic base64('x:'+secret) redaction in logs & errors + AbortSignal!
          if (h.runSubproc) {
            const basicB64 = btoa(`x:${h.secret}`);
            const spawnLogs: string[] = [];
            const shCmd = h.spawnFail
              ? `printf 'ok raw=%s\\n' '${h.secret}'; printf 'err basic=%s\\n' '${basicB64}' >&2; exit 7`
              : `printf 'ok raw=%s basic=%s\\n' '${h.secret}' '${basicB64}'`;
            let spawnErrText = "";
            try {
              await spawnRunner(["/bin/sh", "-c", shCmd, "sh", `--tok=${h.secret}`], {
                cwd: root,
                secret: h.secret,
                log: (l) => spawnLogs.push(l),
              });
            } catch (e) {
              spawnErrText = e instanceof Error ? e.message : String(e);
            }
            const combinedLogs = `${spawnLogs.join("\n")}\n${spawnErrText}`;
            const noSecretInLogs = !combinedLogs.includes(h.secret) && !combinedLogs.includes(basicB64);
            const redactedOk =
              noSecretInLogs &&
              spawnLogs.some((l) => l.includes("***")) &&
              (h.spawnFail ? spawnErrText.includes("failed (exit 7)") && spawnErrText.includes("***") : spawnErrText == "");

            // AbortSignal kills process and throws abort error
            const ac = new AbortController();
            ac.abort(new Error("cancelled by test"));
            const abortedOk = await rejectsMatching(
              () => spawnRunner(["/bin/sh", "-c", "echo hi"], { cwd: root, log: () => {}, signal: ac.signal }),
              /cancelled by test/
            );

            if (check("redactedOk", redactedOk) && check("abortedOk", abortedOk)) {
              observe("reach", "pipe:spawn-redact");
            }
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }

        observe("pipe", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "pipe")?.value;
    return differs("deploy-pipeline-build-and-bridge-safety", "pipe", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "base64-secret-leaked-in-spawn-log-caught",
      law: "deploy-pipeline-build-and-bridge-safety",
      history: "pipe-full-ok",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "pipe" ? { ...o, value: { failed: ["redactedOk"] } } : o)),
    },
  ],
});
