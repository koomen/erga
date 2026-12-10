// Oracles for deploy/own/store.ts (local secrets store & namesAt) and deploy/root.ts
// (repo root, Spotlight no-index markers, scratchRoot, sh/git helpers, CLI output/fail).
// Imported by dev/oracles/deploy/deploy-own-facts.oracle.test.ts.
//
// Survivors: 11 of the 13 faults that gaps.ts plants in deploy/own/store.ts are caught.
//   - an AWS entry passed on to namesOf (1): an AWS entry read from config.json has no `worker` and no `database`
//     (deploy/cli/config.ts drops keys its schema does not name), so the names are the address's either way.
//   - readFileSync's "utf8" as "" (1): JSON.parse reads the bytes as the same text.
//
// Below the standard: 72% of the faults planted in deploy/root.ts are caught (73 of 101).
// Survivors: 73 of the 101 faults that gaps.ts plants in deploy/root.ts are caught.
//   - CLT_BIN's choice (18): whether git is a Mac's command line tools' is decided one time, when the file loads,
//     by this machine's files and PATH; a history cannot give the file another machine. Each fault leaves CLT_BIN
//     as it is here or empty, and the law holds both: it reads the choice from GIT_BIN, then asks for the tools'
//     folder first on PATH, or for plain `git` and the PATH as given.
//   - GIT_BIN's plain "git" (2): this Mac has the command line tools, so CLT_BIN is set: the name is never taken,
//     and `join(CLT_BIN, "git")` with no condition is the same path.
//   - `if (!CLT_BIN) return env` (2): this Mac has the command line tools, so CLT_BIN is set and the line never
//     returns. On a machine without them the history checks that fastGitEnv gives the PATH back as it is.
//   - markErgaNoIndex's own `process.platform != "darwin"` (1): off a Mac, markNoIndex refuses each folder too.
//   - `main != repoRoot` as true (1): the repo's folders are marked a second time, and a marker that is there stays.
//   - scratchRoot's `return "/private/tmp"` (2): runs only if /private/tmp/erga.noindex cannot be made; a test cannot
//     cause that on the real path.
//   - stdin of no bytes for "ignore" (1): a command that reads gets the end of input at once either way.
//   - `o.env ?? process.env` as `o.env` (1): Bun.spawnSync with no env gives the child process.env too.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { writeConfig } from "../../../deploy/cli/config.ts";
import { DIR, loadSecrets, namesAt, putSecret, saveSecrets, SSO_SECRET } from "../../../deploy/own/store.ts";
import { keepLast } from "../../../deploy/pipeline/keep-last.ts";
import {
  fail,
  fastGitEnv,
  forbidRealErga,
  GIT_BIN,
  git,
  markErgaNoIndex,
  markNoIndex,
  pass as passMsg,
  ROOT,
  say,
  scratchRoot,
  sh,
} from "../../../deploy/root.ts";
import { defineOracle, differs, pass } from "../index.ts";

let envLock: Promise<void> = Promise.resolve();
async function withEnvLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = envLock;
  envLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

// ================================================================ 1. deploy/own/store.ts

const StoreHistorySchema = Schema.Struct({
  configKind: Schema.Literals(["none", "cf-custom", "cf-other-host", "aws-entry"]),
  initialFile: Schema.Literals(["missing", "corrupt", "loose-mode-existing"]),
  host: Schema.Literals(["erga.example.com", "docs.example.org"]),
  secretValue: Schema.Literals(["sec-1", "sec-2"]),
});
type StoreHistory = typeof StoreHistorySchema.Type;

defineOracle({
  id: "deploy.own.store",
  owns: ["deploy/own/store.ts"],
  law: {
    id: "own-store-secrets-and-names",
    statement:
      "loadSecrets returns {} on missing or corrupt secrets.json; saveSecrets/putSecret create dirs 0o700, tighten secrets.json to 0o600, preserve sibling secrets/hosts; namesAt uses custom Cloudflare config entries and ignores AWS or other-host entries.",
    authority: "deploy/own/store.ts",
  },
  arbitrary: Arbitrary.schema(StoreHistorySchema),
  histories: {
    fixedSeeds: [3207, 3208],
    runs: 20,
    fixed: [
      {
        name: "store-missing-cf-custom",
        enters: ["store:missing", "names:custom"],
        history: { configKind: "cf-custom", initialFile: "missing", host: "erga.example.com", secretValue: "sec-1" },
      },
      {
        name: "store-corrupt-aws-entry",
        enters: ["store:corrupt", "names:default"],
        history: { configKind: "aws-entry", initialFile: "corrupt", host: "erga.example.com", secretValue: "sec-2" },
      },
      {
        name: "store-loose-mode-tightened-other-host",
        enters: ["store:existing", "names:default"],
        history: { configKind: "cf-other-host", initialFile: "loose-mode-existing", host: "docs.example.org", secretValue: "sec-1" },
      },
      {
        name: "store-no-config",
        enters: ["store:missing", "names:default"],
        history: { configKind: "none", initialFile: "missing", host: "docs.example.org", secretValue: "sec-2" },
      },
    ],
  },
  states: ["store:missing", "store:corrupt", "store:existing", "names:custom", "names:default"],
  model: (h: StoreHistory) => {
    const slug = h.host.replace(/[^a-z0-9]+/g, "-");
    const names =
      h.configKind == "cf-custom"
        ? { worker: "custom-w", database: "custom-db", bucket: "custom-w-files" }
        : { worker: slug, database: slug, bucket: `${slug}-files` };
    const initial =
      h.initialFile == "loose-mode-existing" ? { [h.host]: { KEEP: "yes", [SSO_SECRET]: "old" }, "other.example.com": { A: "1" } } : {};
    const afterPut =
      h.initialFile == "loose-mode-existing"
        ? { [h.host]: { KEEP: "yes", [SSO_SECRET]: h.secretValue }, "other.example.com": { A: "1" } }
        : { [h.host]: { [SSO_SECRET]: h.secretValue } };
    return {
      ssoSecretName: "SSO_CLIENT_SECRET",
      dirEndsWithErga: true,
      names,
      initial,
      afterPut,
      dirMode: 0o700,
      fileMode: 0o600,
      trailingNewline: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const base = mkdtempSync(join(tmpdir(), "erga-store-oracle-"));
        const dir = join(base, "nested", ".erga");
        try {
          if (h.configKind != "none") {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            const entry =
              h.configKind == "cf-custom"
                ? {
                    host: h.host,
                    repo: "github.com/example/erga",
                    branch: "main",
                    account: "a".repeat(32),
                    worker: "custom-w",
                    database: "custom-db",
                    app: { kind: "domain", zoneName: "example.com", hostname: h.host },
                    pages: { kind: "zone", zoneName: "pages.example.com" },
                    vars: {},
                  }
                : h.configKind == "cf-other-host"
                  ? {
                      host: "unrelated.example.net",
                      repo: "github.com/example/erga",
                      branch: "main",
                      account: "a".repeat(32),
                      worker: "other-w",
                      database: "other-db",
                      app: { kind: "domain", zoneName: "example.net", hostname: "unrelated.example.net" },
                      pages: { kind: "zone", zoneName: "pages.example.net" },
                      vars: {},
                    }
                  : {
                      host: h.host,
                      repo: "github.com/example/erga",
                      branch: "main",
                      worker: "evil-aws-worker",
                      database: "evil-aws-db",
                      aws: {
                        account: "123456789012",
                        region: "us-east-1",
                        stack: "erga-aws",
                        bucket: "erga-aws-b",
                        machine: "i-0123456789abcdef0",
                        app: h.host,
                        pages: { kind: "domain", domain: "pages.example.com" },
                      },
                      vars: {},
                    };
            writeFileSync(join(dir, "config.json"), JSON.stringify({ instances: [entry] }));
          }

          if (h.initialFile == "corrupt") {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            writeFileSync(join(dir, "secrets.json"), "{not json");
            observe("reach", "store:corrupt");
          } else if (h.initialFile == "loose-mode-existing") {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            const p = join(dir, "secrets.json");
            writeFileSync(p, JSON.stringify({ [h.host]: { KEEP: "yes", [SSO_SECRET]: "old" }, "other.example.com": { A: "1" } }), {
              mode: 0o644,
            });
            chmodSync(p, 0o644);
            observe("reach", "store:existing");
          } else {
            observe("reach", "store:missing");
          }

          const names = namesAt(h.host, dir);
          observe("reach", names.worker == "custom-w" ? "names:custom" : "names:default");

          const initial = loadSecrets(dir);
          putSecret(h.host, SSO_SECRET, h.secretValue, dir);
          const afterPut = loadSecrets(dir);
          // Also exercise saveSecrets directly with same value to verify deterministic formatting + chmod
          saveSecrets(afterPut, dir);
          const raw = readFileSync(join(dir, "secrets.json"), "utf8");
          const dirMode = statSync(dir).mode & 0o777;
          const fileMode = statSync(join(dir, "secrets.json")).mode & 0o777;

          observe("store", {
            ssoSecretName: SSO_SECRET,
            dirEndsWithErga: DIR.endsWith("/.erga"),
            names,
            initial,
            afterPut,
            dirMode,
            fileMode,
            trailingNewline: raw == `${JSON.stringify(afterPut, null, 2)}\n`,
          });
        } finally {
          rmSync(base, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "store")?.value;
    return differs("own-store-secrets-and-names", "store", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "loose-secrets-permissions-caught",
      law: "own-store-secrets-and-names",
      history: "store-loose-mode-tightened-other-host",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "store" ? { ...o, value: { ...(o.value as Record<string, unknown>), fileMode: 0o644 } } : o)),
    },
  ],
});

// ================================================================ 2. deploy/root.ts

const RootHistorySchema = Schema.Struct({
  ergaMode: Schema.Literals(["none", "same-repo", "separate-main"]),
  failWithNext: Schema.Boolean,
  shExitCode: Schema.Literals([0, 7]),
});
type RootHistory = typeof RootHistorySchema.Type;

defineOracle({
  id: "deploy.root",
  owns: ["deploy/root.ts"],
  law: {
    id: "deploy-root-helpers",
    statement:
      "ROOT points to the repo, forbidRealErga refuses writes inside ERGA_NO_REAL_ERGA (and its subdirectories) across writeConfig/saveSecrets/putSecret/keepLast/writePlan while allowing temp and prefix-lookalike dirs, markNoIndex/markErgaNoIndex stamp only existing known folders without throwing on read-only paths and stamp nothing off a Mac, scratchRoot provides an indexed-excluded temp folder on a Mac and the system's temp folder elsewhere, sh/git capture trimmed stdio/exit codes, a git command runs the resolved git and needs no PATH for it, and say/pass/fail format output and exit 1.",
    authority: "deploy/root.ts",
  },
  arbitrary: Arbitrary.schema(RootHistorySchema),
  histories: {
    fixedSeeds: [3209, 3210],
    runs: 15,
    fixed: [
      {
        name: "root-separate-main-ok",
        enters: ["root:separate-main", "sh:ok", "fail:with-next"],
        history: { ergaMode: "separate-main", failWithNext: true, shExitCode: 0 },
      },
      {
        name: "root-same-repo-fail",
        enters: ["root:same-repo", "sh:fail", "fail:no-next"],
        history: { ergaMode: "same-repo", failWithNext: false, shExitCode: 7 },
      },
      {
        name: "root-no-erga-arg",
        enters: ["root:no-erga", "sh:ok", "fail:no-next"],
        history: { ergaMode: "none", failWithNext: false, shExitCode: 0 },
      },
    ],
  },
  states: ["root:separate-main", "root:same-repo", "root:no-erga", "sh:ok", "sh:fail", "fail:with-next", "fail:no-next"],
  model: (h: RootHistory) => ({
    rootValid: true,
    realErgaGuardOk: true,
    noIndexMissingUntouched: true,
    noIndexExistingMarked: process.platform == "darwin",
    noIndexReadOnlySafe: true,
    ergaMarkedExpected: true,
    scratchValid: true,
    offMac: { marked: [], scratchIsSystemTemp: true },
    shResult:
      h.shExitCode == 0
        ? { ok: true, code: 0, out: "in-data|env-ok", err: "warn-err" }
        : { ok: false, code: 7, out: "out-line", err: "err-line" },
    shDefaultCwdIsRoot: true,
    gitInsideRepo: true,
    gitNeedsNoPath: true,
    fastGitOk: true,
    sayLogs: ["", "hello", "PASS  done"],
    failLogs: h.failWithNext ? ["FAIL  bad thing", "NEXT  try again"] : ["FAIL  bad thing"],
    failExitCode: 1,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const base = mkdtempSync(join(tmpdir(), "erga-root-oracle-"));
        const roDir = join(base, "readonly");
        try {
          const rootValid = existsSync(join(ROOT, "deploy/root.ts")) && existsSync(join(ROOT, "package.json"));

          // forbidRealErga: ERGA_NO_REAL_ERGA is preloaded pointing at DIR, and refuses writes to exact dir
          // and subdirectories (across writeConfig, saveSecrets, putSecret, keepLast, writePlan) while allowing
          // prefix-lookalike and temp dirs, and allowing writes when ERGA_NO_REAL_ERGA is unset.
          const realErgaGuardOk = await withEnvLock(async () => {
            const preloaded = process.env.ERGA_NO_REAL_ERGA;
            const preloadPointsToReal = Boolean(preloaded && resolve(preloaded) == resolve(DIR));
            const fakeReal = join(base, "fake-real-.erga");
            const lookalike = `${fakeReal}-other`;
            const subDir = join(fakeReal, "releases", "app.example.com");
            mkdirSync(fakeReal, { recursive: true });
            const cfgSentinel = '{"sentinel":"keep-cfg"}\n';
            const secSentinel = '{"sentinel":"keep-sec"}\n';
            writeFileSync(join(fakeReal, "config.json"), cfgSentinel);
            writeFileSync(join(fakeReal, "secrets.json"), secSentinel);
            try {
              process.env.ERGA_NO_REAL_ERGA = fakeReal;
              const refused = (fn: () => unknown, what: string) => {
                try {
                  fn();
                  return false;
                } catch (e) {
                  return (e as Error).message.includes(`Refused to write ${what} inside real .erga`);
                }
              };
              const dummyRelease = {
                version: "0123456789ab",
                built: "2026-12-09T00:00:00Z",
                worker: { name: "w", compatibilityDate: "2026-01-01", env: {} },
                mainModule: "index.js",
                modules: {},
                migrations: {},
                assets: {},
              };
              const rDirect = refused(() => forbidRealErga(fakeReal, "direct"), "direct");
              const rSub = refused(() => forbidRealErga(subDir, "sub"), "sub");
              const rCfg = refused(() => writeConfig(fakeReal, { instances: [] }), "config.json");
              const rSec = refused(() => saveSecrets({}, fakeReal), "secrets.json");
              const rPut = refused(() => putSecret("evil.example.com", "K", "V", fakeReal), "secrets.json");
              const rKeep = refused(
                () => keepLast(dummyRelease, { dir: fakeReal, host: "app.example.com", serving: null }, () => {}),
                "releases"
              );
              // Lookalike prefix dir must NOT be blocked
              forbidRealErga(lookalike, "config.json");
              // Unset env var allows writes (normal non-test CLI runs)
              delete process.env.ERGA_NO_REAL_ERGA;
              forbidRealErga(fakeReal, "config.json");
              const sentinelsIntact =
                readFileSync(join(fakeReal, "config.json"), "utf8") == cfgSentinel &&
                readFileSync(join(fakeReal, "secrets.json"), "utf8") == secSentinel &&
                !existsSync(join(fakeReal, "releases"));
              return preloadPointsToReal && rDirect && rSub && rCfg && rSec && rPut && rKeep && sentinelsIntact;
            } finally {
              if (preloaded === undefined) delete process.env.ERGA_NO_REAL_ERGA;
              else process.env.ERGA_NO_REAL_ERGA = preloaded;
            }
          });

          // markNoIndex: missing, existing (idempotent), read-only
          const missing = join(base, "does-not-exist");
          markNoIndex(missing);
          const noIndexMissingUntouched = !existsSync(missing);

          const existing = join(base, "existing");
          mkdirSync(existing);
          markNoIndex(existing);
          const markerPath = join(existing, ".metadata_never_index");
          if (existsSync(markerPath)) writeFileSync(markerPath, "keep");
          markNoIndex(existing); // idempotent second call must not overwrite existing marker
          const noIndexExistingMarked = existsSync(markerPath) && readFileSync(markerPath, "utf8") == "keep";

          mkdirSync(roDir);
          chmodSync(roDir, 0o500);
          let noIndexReadOnlySafe = true;
          try {
            markNoIndex(roDir);
          } catch {
            noIndexReadOnlySafe = false;
          } finally {
            chmodSync(roDir, 0o700);
          }

          // markErgaNoIndex
          const wtRepo = join(base, "wt");
          const mainRepo = join(base, "main");
          const allKnown = [".build", ".cloudflare", ".e2e", ".e2e-alone", "node_modules", "worktrees", ".erga"];
          for (const d of allKnown) mkdirSync(join(wtRepo, d), { recursive: true });
          mkdirSync(join(wtRepo, "other"), { recursive: true });
          mkdirSync(join(mainRepo, ".cloudflare"), { recursive: true });
          mkdirSync(join(mainRepo, ".erga"), { recursive: true });

          const ergaArg = h.ergaMode == "none" ? undefined : h.ergaMode == "same-repo" ? join(wtRepo, ".erga") : join(mainRepo, ".erga");
          markErgaNoIndex(wtRepo, ergaArg);
          observe("reach", h.ergaMode == "none" ? "root:no-erga" : h.ergaMode == "same-repo" ? "root:same-repo" : "root:separate-main");

          const isMac = process.platform == "darwin";
          const ergaMarkedExpected =
            allKnown.every((d) => existsSync(join(wtRepo, d, ".metadata_never_index")) == isMac) &&
            !existsSync(join(wtRepo, "other", ".metadata_never_index")) &&
            existsSync(join(mainRepo, ".erga", ".metadata_never_index")) == (isMac && h.ergaMode == "separate-main") &&
            existsSync(join(mainRepo, ".cloudflare", ".metadata_never_index")) == (isMac && h.ergaMode == "separate-main");

          // scratchRoot
          const sr = scratchRoot();
          const scratchValid = isMac
            ? sr == "/private/tmp/erga.noindex" && existsSync(sr) && existsSync(join(sr, ".metadata_never_index"))
            : sr == tmpdir();

          // Off a Mac: no marker in any folder, and the scratch folder is the system's. The platform is another one only
          // inside this block, which waits for nothing, so no other code sees it.
          const offMacRepo = join(base, "off-mac");
          for (const d of allKnown) mkdirSync(join(offMacRepo, d), { recursive: true });
          const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
          let offMacScratch: string;
          try {
            Object.defineProperty(process, "platform", { ...platform, value: "linux" });
            markNoIndex(offMacRepo);
            markErgaNoIndex(offMacRepo, join(offMacRepo, ".erga"));
            offMacScratch = scratchRoot();
          } finally {
            Object.defineProperty(process, "platform", platform);
          }
          const offMac = {
            marked: ["", ...allKnown].filter((d) => existsSync(join(offMacRepo, d, ".metadata_never_index"))),
            scratchIsSystemTemp: offMacScratch == tmpdir(),
          };

          // sh & git
          const shResult =
            h.shExitCode == 0
              ? sh(["/bin/sh", "-c", 'read v; printf " %s|%s \n" "$v" "$R_ENV"; printf " warn-err \n" >&2'], {
                  cwd: base,
                  input: "in-data\n",
                  env: { ...process.env, R_ENV: "env-ok" },
                })
              : sh(["/bin/sh", "-c", 'printf " out-line \n"; printf " err-line \n" >&2; exit 7'], { cwd: base });
          observe("reach", shResult.ok ? "sh:ok" : "sh:fail");
          const shCustomCwd = sh(["/bin/sh", "-c", "pwd -P"], { cwd: base });
          const prevCwd = process.cwd();
          let cwdRes: ReturnType<typeof sh>;
          try {
            process.chdir(base);
            cwdRes = sh(["/bin/sh", "-c", "pwd -P"]);
          } finally {
            process.chdir(prevCwd);
          }
          const shDefaultCwdIsRoot =
            cwdRes.ok &&
            resolve(cwdRes.out) == resolve(ROOT) &&
            shCustomCwd.ok &&
            resolve(shCustomCwd.out) != resolve(ROOT) &&
            shCustomCwd.out.includes("erga-root-oracle-");
          const gitRes = git("rev-parse", "--is-inside-work-tree");
          const gitInsideRepo = gitRes.ok && gitRes.out == "true";
          const cltDir = "/Library/Developer/CommandLineTools/usr/bin";
          const cltActive = GIT_BIN == join(cltDir, "git");
          // With the command line tools, a git command runs their git by its path: a PATH with no git in it is no obstacle.
          const gitNeedsNoPath =
            !cltActive || sh(["git", "--version"], { env: { PATH: join(base, "no-bin") } }).out.startsWith("git version");
          const fastGitOk = (() => {
            if (!cltActive) return GIT_BIN == "git" && fastGitEnv({ PATH: "/usr/bin" }).PATH == "/usr/bin";
            const alreadyExact = { PATH: cltDir, KEEP: "1" };
            const alreadyPrefixed = { PATH: `${cltDir}:/usr/bin`, KEEP: "2" };
            const prepended = fastGitEnv({ PATH: "/usr/bin:/bin", KEEP: "3" });
            const fromEmpty = fastGitEnv({ KEEP: "4" });
            const fromDefault = fastGitEnv();
            return (
              fastGitEnv(alreadyExact) === alreadyExact &&
              fastGitEnv(alreadyPrefixed) === alreadyPrefixed &&
              prepended.PATH == `${cltDir}:/usr/bin:/bin` &&
              prepended.KEEP == "3" &&
              fromEmpty.PATH == cltDir &&
              fromEmpty.KEEP == "4" &&
              (fromDefault.PATH == cltDir || (fromDefault.PATH ?? "").startsWith(`${cltDir}:`))
            );
          })();

          // say, pass, fail
          const sayLogs: string[] = [];
          const failLogs: string[] = [];
          let failExitCode = -1;
          const origLog = console.log;
          const origExit = process.exit;
          try {
            console.log = (...args: unknown[]) => {
              sayLogs.push(args.map(String).join(" "));
            };
            say();
            say("hello");
            passMsg("done");

            console.log = (...args: unknown[]) => {
              failLogs.push(args.map(String).join(" "));
            };
            process.exit = ((code?: number) => {
              failExitCode = code ?? 0;
              throw new Error("EXIT_SENTINEL");
            }) as never;
            try {
              if (h.failWithNext) {
                observe("reach", "fail:with-next");
                fail("bad thing", "try again");
              } else {
                observe("reach", "fail:no-next");
                fail("bad thing");
              }
            } catch (e) {
              if (!(e instanceof Error) || e.message != "EXIT_SENTINEL") throw e;
            }
          } finally {
            console.log = origLog;
            process.exit = origExit;
          }

          observe("root", {
            rootValid,
            realErgaGuardOk,
            noIndexMissingUntouched,
            noIndexExistingMarked,
            noIndexReadOnlySafe,
            ergaMarkedExpected,
            scratchValid,
            offMac,
            shResult,
            shDefaultCwdIsRoot,
            gitInsideRepo,
            gitNeedsNoPath,
            fastGitOk,
            sayLogs,
            failLogs,
            failExitCode,
          });
        } finally {
          chmodSync(roDir, 0o700);
          rmSync(base, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "root")?.value;
    return differs("deploy-root-helpers", "root", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "fail-wrong-exit-code-caught",
      law: "deploy-root-helpers",
      history: "root-separate-main-ok",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "root" ? { ...o, value: { ...(o.value as Record<string, unknown>), failExitCode: 0 } } : o)),
    },
  ],
});
