// `bun erga <command>` ignores no argument (deploy/cli/flags.ts): a command applies each one, or it refuses the
// command line before it does anything, and says why. --help only prints the manual. On 2026-11-21, --help ran a
// command that moved a branch; on 2026-11-22, setup ran on with options that it left out silently.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { flagsOf, refusalOf, TAKES } from "../../../deploy/cli/flags";
import { awsProblem, readOptions, wordsProblem } from "../../../deploy/own/cli";
import { missing } from "../../../deploy/own/flow";
import { ssoAnswers, ssoSetting, varsOf } from "../../../deploy/own/plan";
import { commandOf } from "../../../deploy/verify/suite";
import { mergeProblem } from "../../../dev/workflow/rules";

const ROOT = new URL("../../..", import.meta.url).pathname;
const MAIN = join(ROOT, "deploy/cli/main.ts");
/** What the command line asks, without its plain arguments. */
const asked = (cmd: string, rest: string[]) => {
  const { words: _, problems: __, ...a } = flagsOf(cmd, rest);
  return a;
};
const refusal = (cmd: string, ...rest: string[]) => refusalOf(cmd, flagsOf(cmd, rest));

test("--help asks for the manual, and a flag that the command does not take is named", () => {
  expect(asked("push", ["--help"])).toEqual({ help: true, unknown: [] });
  expect(asked("push", ["-h"])).toEqual({ help: true, unknown: [] });
  expect(asked("push", ["--yes"])).toEqual({ help: false, unknown: ["--yes"] });
  expect(asked("push", [])).toEqual({ help: false, unknown: [] });
  expect(asked("test", ["my-branch", "--rerun"])).toEqual({ help: false, unknown: [] });
  expect(asked("test", ["--rerun"])).toEqual({ help: false, unknown: [] });
  expect(asked("deploy", ["staging.example.com", "--no-tests", "--domain", "a.example.com", "--dry-run"])).toEqual({
    help: false,
    unknown: [],
  });
  expect(asked("deploy", ["staging.example.com", "--no-test", "--yes"])).toEqual({ help: false, unknown: ["--no-test", "--yes"] });
  expect(asked("", ["--auto-deploy", "--port", "4900", "--open"])).toEqual({ help: false, unknown: ["--auto-deploy", "--port", "--open"] });
});

test("bare bun erga prints help and exits 0 without starting a server or opening a browser", () => {
  const r = Bun.spawnSync(["bun", MAIN], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(0);
  const out = r.stdout.toString();
  expect(out).toContain("bun erga                            prints this help");
  expect(out).toContain("bun erga status");
  expect(out).not.toContain("ops page");
  expect(out).not.toContain("bun erga proof");
});

test("an option's value is never a flag, whatever it starts with, and is no plain argument", () => {
  expect(flagsOf("merge", ["a-branch", "-m", "--help is what the text says"])).toEqual({
    help: false,
    unknown: [],
    problems: [],
    words: ["a-branch"],
  });
  expect(flagsOf("deploy", ["abc123", "staging.example.com", "--domain", "a.example.com", "--domain", "b.example.com"]).words).toEqual([
    "abc123",
    "staging.example.com",
  ]);
});

test("each command of bun erga is in the table, but setup, which reads its own options by the same rule", () => {
  const commands = [...readFileSync(MAIN, "utf8").matchAll(/^ {4}case "([a-z-]*)":/gm)].map((m) => m[1]).filter((c) => !c.startsWith("-"));
  expect(commands.length).toBeGreaterThan(14);
  expect(commands.filter((c) => !(c in TAKES))).toEqual(["setup"]);
  // And the table names no command that is not there.
  expect(Object.keys(TAKES).filter((c) => !commands.includes(c))).toEqual([]);
});

test("no command ignores an argument: a flag it does not take, an option with no value or given two times, and a plain argument too many all stop it", () => {
  for (const [cmd, takes] of Object.entries(TAKES)) {
    const name = `bun erga${cmd ? ` ${cmd}` : ""}`;
    // A flag that no command takes.
    expect(refusal(cmd, "--not-a-flag")).toBe(`${name} takes no --not-a-flag. Nothing ran.`);
    // One plain argument more than it takes.
    const most = takes.words ?? 0;
    const words = Array.from({ length: Math.min(most, 3) + 1 }, (_, i) => `word${i}`);
    if (most == Infinity) expect(refusal(cmd, ...words)).toBeNull();
    else {
      expect(refusal(cmd, ...words.slice(0, most))).toBeNull();
      expect(refusal(cmd, ...words)).toBe(
        most
          ? `${name}: it takes ${most} plain argument${most > 1 ? "s" : ""} at most, not word${most} too. Nothing ran.`
          : `${name}: it takes no plain argument, so not word0. Nothing ran.`
      );
    }
    for (const option of takes.options ?? []) {
      // With no value: at the end, before another flag of the command, and with an empty one.
      expect(refusal(cmd, option)).toBe(`${name}: ${option} needs a value. Nothing ran.`);
      expect(refusal(cmd, option, "")).toContain(`${option} needs a value`);
      expect(refusal(cmd, option, "--help")).toContain(`${option} needs a value`);
      for (const flag of takes.flags ?? []) expect(refusal(cmd, option, flag)).toBe(`${name}: ${option} needs a value. Nothing ran.`);
      // Two times: only an option that can repeat.
      expect(refusal(cmd, option, "one", option, "two")).toBe(
        takes.many?.includes(option) ? null : `${name}: ${option} is there 2 times. Nothing ran.`
      );
    }
  }
  // Each option that can repeat is one whose every value the command applies.
  expect(Object.values(TAKES).flatMap((t) => t.many ?? [])).toEqual(["-m", "--domain", "--remove-domain", "--private-principal"]);
  // merge: a branch has one text.
  expect(mergeProblem(["a", "-m", "one", "b", "-m", "two"])).toBeNull();
  expect(mergeProblem(["-m", "one", "a", "b", "-m", "two"])).toBeNull();
  expect(mergeProblem(["a", "-m", "one", "-m", "two"])).toBe("-m is there 2 times for one branch: a branch has one text.");
  expect(mergeProblem(["-m", "one", "a", "-m", "two"])).toBe("-m is there 2 times for one branch: a branch has one text.");
  expect(mergeProblem(["-m", "one", "-m", "two", "a"])).toBe("-m is there 2 times for the first branch: a branch has one text.");
});

test("setup ignores no argument: an unknown option, one with no value, one two times, and one that does nothing with the other answers stop it", () => {
  const options = (...args: string[]) => readOptions("erga.example.com", args);
  expect(options("--colour", "red").problems).toEqual(["--colour isn't an option of bun erga setup."]);
  expect(options("-x").problems).toEqual(["-x isn't an option of bun erga setup."]);
  // (A word that every object has, as "constructor", is no option and no option's name.)
  expect(options("constructor", "--pages", "constructor").rest).toEqual(["constructor"]);
  expect(options("--host").problems).toEqual(["--host needs a value."]);
  // The next word is an option of its own: it is read, not eaten as the value.
  const next = options("--pages", "--deploys", "local", "--dry-run");
  expect([next.problems, next.answers.deploys]).toEqual([["--pages needs a value."], "local"]);
  expect(options("--host", "cloudflare", "--dry-run", "--host", "cloudflare").problems).toEqual([
    "--host is there 2 times: give it one time.",
  ]);
  expect(options("--dry-run", "--dry-run").problems).toEqual(["--dry-run is there 2 times: give it one time."]);
  // --keep repeats: each one is an account.
  const keeps = options("--keep", "Ada=Ada@Example.com", "--keep", "bo=bo@example.com");
  expect([keeps.problems, keeps.answers.keep]).toEqual([
    [],
    [
      { login: "ada", email: "ada@example.com" },
      { login: "bo", email: "bo@example.com" },
    ],
  ]);
  expect(options("--keep", "ada").problems[0]).toStartWith('--keep: "ada" isn\'t <username>=<address>');
  // The answers that the command line gave, by key: an instance with an admin changes only by these.
  expect(options("--host", "cloudflare", "--pages", "example-pages.com", "--deploys", "local").answers.given).toEqual([
    "where",
    "pages",
    "deploys",
  ]);
  // The words: remove takes --yes only, and --yes is the removal's only.
  const words = (...args: string[]) => wordsProblem(args, options(...args).rest);
  expect(words("remove", "--yes")).toBeNull();
  expect(words("remove")).toBeNull();
  expect(words("remove", "--yes", "--dry-run")).toBe("bun erga setup <host> remove takes --yes only, not --dry-run. Nothing ran.");
  expect(words("remove", "--yes", "--host", "aws")).toBe("bun erga setup <host> remove takes --yes only, not --host aws. Nothing ran.");
  expect(words("delete", "--yes")).toBe("No setup command delete. Nothing ran.");
  expect(words("--host", "cloudflare", "--yes")).toBe(
    "--yes goes with remove only (bun erga setup <host> remove --yes): leave it out. Nothing ran."
  );
  expect(words("--host", "cloudflare", "--deploys", "local", "--dry-run")).toBeNull();
  // An AWS instance: Terraform made it, so setup only opens its setup page, and takes no answer.
  expect(awsProblem("erga.example.com", [])).toBeNull();
  expect(awsProblem("erga.example.com", ["--dry-run", "--remote"])).toBeNull();
  expect(awsProblem("erga.example.com", ["--deploys", "local", "--dry-run"])).toBe(
    "erga.example.com is an AWS instance: Terraform made it, and setup only opens its setup page. It takes --dry-run and --remote only, not --deploys local. Nothing ran."
  );
  // An option that does nothing with the other answers: the command says so, before it looks at anything.
  const need = (...args: string[]) => missing(options(...args).answers);
  expect(
    need("--host", "cloudflare", "--pages", "example-pages.com", "--deploys", "local", "--team", "acme", "--aud", "f".repeat(64))
  ).toEqual(["--team, --aud go with --sign-in sso only: leave them out."]);
  expect(options("--host", "cloudflare", "--profile", "work").problems).toEqual(["--profile isn't an option of bun erga setup."]);
  expect(options("--host", "cloudflare", "--egress", "nat-gateway").problems).toEqual(["--egress isn't an option of bun erga setup."]);
  expect(need("--host", "cloudflare", "--pages", "example-pages.com", "--deploys", "local", "--auto-deploy", "commits")[0]).toStartWith(
    "--auto-deploy goes with --deploys cloud only"
  );
  // --logout-param: accepted with OIDC SSO, refused without SSO, with Access, or with bad names.
  const cfSso = options(
    "--host",
    "cloudflare",
    "--pages",
    "example-pages.com",
    "--deploys",
    "local",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com",
    "--client",
    "c1",
    "--logout-param",
    "logout_uri"
  );
  expect([cfSso.problems, missing(cfSso.answers)]).toEqual([[], []]);
  const ssoJson = ssoSetting(cfSso.answers, {
    authorize: "https://idp.example.com/a",
    token: "https://idp.example.com/t",
    end: "https://idp.example.com/logout",
  })!;
  expect(JSON.parse(ssoJson).oidc.logoutParam).toBe("logout_uri");
  expect(ssoAnswers(ssoJson)).toMatchObject({ signIn: "sso", issuer: "https://idp.example.com", client: "c1", logoutParam: "logout_uri" });
  expect(need("--host", "cloudflare", "--pages", "example-pages.com", "--deploys", "local", "--logout-param", "logout_uri")).toEqual([
    "--logout-param goes with --sign-in sso only: leave it out.",
  ]);
  expect(
    need(
      "--host",
      "cloudflare",
      "--pages",
      "example-pages.com",
      "--deploys",
      "local",
      "--sign-in",
      "sso",
      "--team",
      "acme",
      "--aud",
      "f".repeat(64),
      "--logout-param",
      "logout_uri"
    )
  ).toEqual(["--logout-param goes with an OIDC issuer (--issuer, --client), not Cloudflare Access: leave it out."]);
  for (const bad of ["client_id", "a&b", "1bad"]) {
    expect(options("--logout-param", bad).problems[0]).toContain("isn't a sign-out query parameter name");
  }
});

test("verify ignores no argument: the check takes none, and update and remove ask nothing", () => {
  const o = { prereqs: [], left: [], kept: {}, browsers: ["chromium"] };
  const cmd = (words: string, keep = false, ...options: string[]) => commandOf(words.split(" ").filter(Boolean), keep, { ...o, options });
  expect(cmd("")).toEqual({ at: "check" });
  expect(cmd("check")).toEqual({ at: "check" });
  expect(cmd("check 1")).toMatchObject({ at: "fail", why: "The check deploys nothing and asks nothing: it takes no 1. Nothing ran." });
  expect(cmd("", true, "--yes")).toMatchObject({
    at: "fail",
    why: "The check deploys nothing and asks nothing: it takes no --keep, --yes. Nothing ran.",
  });
  expect(cmd("check", false, "--browsers")).toMatchObject({ at: "fail" });
  expect(cmd("update all", false, "--yes")).toMatchObject({
    at: "fail",
    why: "--yes goes with a run: update asks nothing. Leave it out. Nothing ran.",
  });
  expect(cmd("remove all", false, "--browsers")).toMatchObject({
    at: "fail",
    why: "--browsers goes with a run or an update: remove checks nothing. Leave it out. Nothing ran.",
  });
});

test("the command line: --help after a command prints the manual, and an argument that the command can't apply stops it", () => {
  // The check runs before every command's own code, the same for each. (Each of these does nothing but read, or
  // stops before it starts: a refusal that failed here would not change anything.)
  const run = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd: ROOT, env: { ...process.env, ERGA_DEPLOY_MOCK: "1" }, timeout: 20_000 });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
  };
  const stopped = (out: string) => ({ code: 1, out: `FAIL  ${out}\nNEXT  bun erga --help\n` });
  const setupHelp = run("setup", "--help");
  expect(setupHelp.out).toContain("--team <name> [--aud <tag>]");
  expect(run("setup", "erga.example.com", "--host", "cloudflare").out).toContain("README.md");
  const manual = run("status", "--help");
  expect(manual.code).toBe(0);
  expect(manual.out).toStartWith("Erga's command line: `bun erga <command>`.");
  expect(manual.out).not.toContain("Instances (");
  expect(run("status", "--jsno")).toEqual(stopped("bun erga status takes no --jsno. Nothing ran."));
  expect(run("--auto-deploy").code).toBe(2);
  expect(run("--auto-deploy").out).toStartWith("No command --auto-deploy.\n");
  expect(run("status", "erga.example.com")).toEqual(
    stopped("bun erga status: it takes no plain argument, so not erga.example.com. Nothing ran.")
  );
  expect(run("skill", "--json")).toEqual(stopped("bun erga skill takes no --json. Nothing ran."));
  expect(run("track", "erga.example.com", "--branch")).toEqual(stopped("bun erga track: --branch needs a value. Nothing ran."));
  expect(run("--port", "http").code).toBe(2);
  expect(run("--port", "http").out).toStartWith("No command --port.\n");
  expect(run("register", "erga.example.com", "--region", "us-east-1")).toEqual(
    stopped("bun erga register: --profile, --region, --terraform and --bootstrap go with --host aws only: leave them out. Nothing ran.")
  );
  expect(run("register", "erga.example.com", "--host", "aws", "--bootstrap")).toEqual(
    stopped("bun erga register: --bootstrap goes with --terraform <file> only. Nothing ran.")
  );
  expect(run("deploy", "erga.example.com", "--remove-domain", "a.example.com", "--dry-run", "--no-tests")).toEqual(
    stopped("bun erga deploy: --dry-run only says what --remove-domain does: leave out --no-tests. Nothing ran.")
  );
  expect(run("merge", "a-branch", "-m", "one", "-m", "two")).toEqual(
    stopped("bun erga merge: -m is there 2 times for one branch: a branch has one text. Nothing ran.")
  );
  // setup reads its own, and stops in the same way.
  const setup = (...args: string[]) => run("setup", "erga.example.com", ...args).out.split("\n")[0];
  expect(setup("--host", "cloudflare", "--host", "aws")).toBe("FAIL  --host is there 2 times: give it one time.");
  expect(setup("--host", "cloudflare", "--deploys", "local", "--yes")).toBe(
    "FAIL  --yes goes with remove only (bun erga setup <host> remove --yes): leave it out. Nothing ran."
  );
  expect(setup("--host", "cloudflare", "--pages", "example-pages.com", "--deploys", "local", "--team", "acme")).toBe(
    "FAIL  The command needs: --team goes with --sign-in sso only: leave it out."
  );
}, 120_000);

test("AWS setup requests a browser locally and requires a private terminal for remote delivery", () => {
  // Run the actual CLI in a child because fail exits. No secret, signed URL or terminal is used.
  const script = `
    import { mock } from "bun:test";
    import { setupMain } from "./deploy/own/cli";
    const host = "erga.example.com";
    mock.module("./deploy/cli/config", () => ({ readConfig: () => ({ instances: [{ host, aws: {} }] }) }));
    mock.module("./deploy/own/store", () => ({ loadSecrets: () => ({ [host]: { SESSION_SECRET: "stub" } }) }));
    mock.module("./server/identity/setup-link", () => ({ setupUrl: async () => "private-link-placeholder" }));
    mock.module("./deploy/own/browser", () => ({
      tellUser: text => {
        if (process.env.TEST_TTY !== "1") return false;
        if (text.includes("private-link-placeholder")) console.log("terminal received link");
        return true;
      },
      openBrowser: url => { if (url === "private-link-placeholder") console.log("browser requested"); }
    }));
    await setupMain([host, ...Bun.argv.slice(1)]);
  `;
  const run = (terminal: boolean, ...args: string[]) => {
    const r = Bun.spawnSync(["bun", "-e", script, "--", ...args], {
      cwd: ROOT,
      env: { ...process.env, SSH_CONNECTION: "", TEST_TTY: terminal ? "1" : "0" },
    });
    const out = r.stdout.toString() + r.stderr.toString();
    expect(out).not.toContain("private-link-placeholder");
    return { code: r.exitCode, out };
  };
  const remote = run(false, "--remote");
  expect(remote.code).toBe(1);
  expect(remote.out).toContain("FAIL  This shell has no terminal");
  expect(remote.out).toContain("bun erga setup erga.example.com --remote");
  expect(remote.out).not.toMatch(/browser requested|DONE/);
  const delivered = run(true, "--remote");
  expect(delivered.code).toBe(0);
  expect(delivered.out).toContain("terminal received link");
  expect(delivered.out).toContain("Wrote the private setup link to the terminal");
  expect(delivered.out).toContain("DONE");
  expect(delivered.out).not.toContain("browser requested");
  const local = run(false);
  expect(local.code).toBe(0);
  expect(local.out).toContain("browser requested");
  expect(local.out).toContain("Ask the installer whether they see it");
  expect(local.out).not.toContain("open in their browser");
});

test("setup validates --embedded-agent and --agent-service-* options and writes deploy-locked SERVER_CONFIG", () => {
  const ok = readOptions("erga.example.com", [
    "--host",
    "cloudflare",
    "--pages",
    "example-pages.com",
    "--deploys",
    "cloud",
    "--embedded-agent",
    "quartermaster",
    "--agent-service-url",
    "https://agents.example.com/",
    "--agent-service-connector",
    "team-erga",
    "--agent-service-name",
    "Team Agent",
    "--agent-service-logo",
    "https://agents.example.com/logo.svg",
  ]);
  expect(ok.problems).toEqual([]);
  expect(missing(ok.answers)).toEqual([]);
  expect(JSON.parse(varsOf(ok.answers, undefined).SERVER_CONFIG)).toEqual({
    embedded_agent: "quartermaster",
    agent_service_url: "https://agents.example.com",
    agent_service_connector: "team-erga",
    agent_service_name: "Team Agent",
    agent_service_logo: "https://agents.example.com/logo.svg",
  });

  // --embedded-agent quartermaster requires --agent-service-url.
  const noUrl = readOptions("erga.example.com", [
    "--host",
    "cloudflare",
    "--pages",
    "example-pages.com",
    "--deploys",
    "local",
    "--embedded-agent",
    "quartermaster",
  ]);
  expect(missing(noUrl.answers)).toContain(
    "--agent-service-url <origin>: Quartermaster's address (required with --embedded-agent quartermaster)."
  );

  // --agent-service-* flags are refused without --embedded-agent quartermaster.
  const idleService = readOptions("erga.example.com", [
    "--host",
    "cloudflare",
    "--pages",
    "example-pages.com",
    "--deploys",
    "local",
    "--agent-service-url",
    "https://agents.example.com",
    "--agent-service-name",
    "Team Agent",
  ]);
  expect(missing(idleService.answers)).toContain(
    "--agent-service-url, --agent-service-name go with --embedded-agent quartermaster only: leave them out."
  );

  // Invalid URLs and unsafe logos are refused on parse.
  const badUrl = readOptions("erga.example.com", ["--agent-service-url", "https://agents.example.com/path"]);
  expect(badUrl.problems[0]).toContain("--agent-service-url");
  const badLogo = readOptions("erga.example.com", ["--agent-service-logo", "javascript:alert(1)"]);
  expect(badLogo.problems[0]).toContain("--agent-service-logo");
});
