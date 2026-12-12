#!/usr/bin/env bun
// Runs a command where deploy code can reach nothing outside this machine and read no credential: the way to plant
// faults in deploy code. macOS only (sandbox-exec).
//
//   bun dev/oracles/deploy-sandbox.ts bun dev/oracles/gaps.ts deploy/audit.ts --oracle dev/oracles/deploy/deploy.oracle.test.ts
//
// Inside:
//   - no network but this machine's own addresses and unix sockets;
//   - no read or write of the home folder's logins and keys, nor of the main clone's .erga secrets, and no write to
//     its instance state (the tool's locks, slots and telemetry there stay as they are);
//   - HOME is an empty folder, and the environment holds no cloud or GitHub credential.
// It checks itself first: a request to the outside and a read of a denied file must both fail, or the command does
// not run. Names still resolve (DNS); only the connection is refused.
// gaps.ts refuses a file of deploy/, and an oracle of dev/oracles/deploy/, anywhere else (refusal): it knows the
// sandbox by a file that only the sandbox keeps it from reading (ERGA_DEPLOY_SANDBOX), not by a variable alone.
//
// Trap: `(local ip "localhost:*")` matches every outbound socket, since its local end is this machine. Allow outbound
// by the remote end only. Trap: ps is setuid, which a sandbox refuses to start, and gaps.ts asks it for its parent
// processes (dev/turn.ts: the machine's slot, the gate's pause). /bin/ps alone runs outside the sandbox.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const HOME_SECRETS = [
  "Library/Preferences/cloudflare",
  ".config/cloudflare",
  "Library/Preferences/.wrangler",
  ".wrangler",
  ".aws",
  ".config/gh",
  ".config/gcloud",
  ".ssh",
  ".docker",
  ".terraform.d",
  "Library/Keychains",
  ".npmrc",
  ".netrc",
  ".git-credentials",
];
const ERGA_SECRETS = [
  "config.json",
  "secrets.json",
  "verify-cloudflare.token",
  "verify-deployer.token",
  "verify.json",
  "aws",
  "verify",
  "removed",
  "audits",
];
const ERGA_STATE = ["live", "releases", "full"];
const CREDENTIAL = /^(CLOUDFLARE_|AWS_|GH_|GITHUB_|CF_|TF_)/;

const under = (paths: string[]) => paths.map((p) => `  (subpath ${JSON.stringify(p)})`).join("\n");

/** The sandbox's rules: `home` and `erga` are the real folders, `probe` a folder that the self-check tries to read. */
export const profile = (home: string, erga: string, probe: string) => `(version 1)
(allow default)
(deny network*)
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
(allow network-bind (local ip "*:*"))
(allow network-bind (local unix-socket))
(allow network-inbound (local ip "*:*"))
(allow network-inbound (local unix-socket))
(deny file-read* file-write*
${under([...HOME_SECRETS.map((p) => join(home, p)), ...ERGA_SECRETS.map((p) => join(erga, p)), probe])})
(deny file-write*
${under(ERGA_STATE.map((p) => join(erga, p)))})
(allow process-exec (literal "/bin/ps") (with no-sandbox))
`;

const REPO = resolve(import.meta.dir, "../..");

/**
 * Why gaps.ts plants no fault in these files with this oracle here, or null. `probe` is the file that the sandbox
 * names (ERGA_DEPLOY_SANDBOX): inside, a read of it is refused (EPERM); a file that is read, or is not there, is no sandbox.
 */
export function refusal(
  files: string[],
  oracle: string,
  probe: string | undefined,
  read: (path: string) => unknown = readFileSync
): string | null {
  const at = (p: string) => relative(REPO, resolve(p));
  if (!at(oracle).startsWith("dev/oracles/deploy/") && !files.some((f) => at(f).startsWith("deploy/"))) return null;
  try {
    if (probe) read(probe);
  } catch (e) {
    if ((e as { code?: string }).code == "EPERM") return null;
  }
  return "gaps.ts plants no fault in deploy code outside the sandbox: a fault there can ask the real network or read a real login. Run: bun dev/oracles/deploy-sandbox.ts bun dev/oracles/gaps.ts <files> --oracle <oracle>";
}

if (import.meta.main) {
  const command = process.argv.slice(2);
  const stop = (why: string): never => {
    console.error(`deploy-sandbox: ${why}`);
    process.exit(2);
  };
  if (!command.length) stop("give the command to run: bun dev/oracles/deploy-sandbox.ts <command> <arguments>");
  if (process.platform != "darwin") stop("this needs macOS's sandbox-exec. Don't plant faults in deploy code without it.");
  const git = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: import.meta.dir, stdout: "pipe" });
  if (git.exitCode != 0) stop("this folder is not in a git clone.");
  const erga = join(dirname(git.stdout.toString().trim()), ".erga");
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "erga-deploy-sandbox-")));
  const probe = join(temp, "denied");
  mkdirSync(probe);
  writeFileSync(join(probe, "file"), "x");
  mkdirSync(join(temp, "home"));
  writeFileSync(join(temp, "rules.sb"), profile(realpathSync(homedir()), erga, probe));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && !CREDENTIAL.test(k) && k != "XDG_CONFIG_HOME") env[k] = v;
  env.HOME = join(temp, "home");
  env.ERGA_DEPLOY_SANDBOX = join(probe, "file");
  env.PATH = `${dirname(process.execPath)}:${env.PATH ?? ""}`;
  const inside = (cmd: string[], quiet: boolean) =>
    Bun.spawn(["/usr/bin/sandbox-exec", "-f", join(temp, "rules.sb"), ...cmd], {
      env,
      stdin: quiet ? "ignore" : "inherit",
      stdout: quiet ? "ignore" : "inherit",
      stderr: quiet ? "ignore" : "inherit",
    }).exited;
  let code = 2;
  let broken = "";
  try {
    // The rules hold, or nothing runs: the outside refused (offline it fails too), a denied file unread.
    if ((await inside(["/usr/bin/curl", "-s", "-m", "5", "-o", "/dev/null", "https://example.com/"], true)) == 0)
      broken = "a request reached the outside";
    else if ((await inside(["/bin/cat", join(probe, "file")], true)) == 0) broken = "a denied file was read";
    else code = await inside(command, false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  if (broken) stop(`the sandbox does not hold (${broken}): nothing ran.`);
  process.exit(code);
}
