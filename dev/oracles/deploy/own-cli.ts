// Oracles for `bun erga setup` CLI option parsing, command-line validation, and dry-run/guard dispatch:
//   - deploy/own/cli.ts
// Imported by dev/oracles/deploy/deploy-own-flow.oracle.test.ts.

import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { readOptions, setupMain, wordsProblem } from "../../../deploy/own/cli.ts";
import { DIR } from "../../../deploy/own/store.ts";
import { defineOracle, differs, pass } from "../index.ts";

let cliLock: Promise<void> = Promise.resolve();
async function withCliLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = cliLock;
  cliLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

class ExitSignal extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit(${code})`);
    this.code = code;
  }
}

async function runSetupMain(
  argv: string[],
  env: { mock?: boolean; ssh?: string } = {}
): Promise<{ code: number | null; lines: string[]; text: string }> {
  return withCliLock(async () => {
    const lines: string[] = [];
    const origLog = console.log;
    const origExit = process.exit;
    const prevMock = process.env.ERGA_DEPLOY_MOCK;
    const prevSsh = process.env.SSH_CONNECTION;
    if (env.mock) process.env.ERGA_DEPLOY_MOCK = "1";
    else delete process.env.ERGA_DEPLOY_MOCK;
    if (env.ssh !== undefined) process.env.SSH_CONNECTION = env.ssh;
    else delete process.env.SSH_CONNECTION;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((a) => String(a)).join(" "));
    };
    (process as unknown as { exit: (c?: number) => never }).exit = (code = 0) => {
      throw new ExitSignal(code);
    };
    let code: number | null = null;
    try {
      await setupMain(argv);
    } catch (e) {
      if (e instanceof ExitSignal) code = e.code;
      else throw e;
    } finally {
      console.log = origLog;
      process.exit = origExit;
      if (prevMock === undefined) delete process.env.ERGA_DEPLOY_MOCK;
      else process.env.ERGA_DEPLOY_MOCK = prevMock;
      if (prevSsh === undefined) delete process.env.SSH_CONNECTION;
      else process.env.SSH_CONNECTION = prevSsh;
    }
    return { code, lines, text: lines.join("\n") };
  });
}

// ================================================================ 1. readOptions & wordsProblem

const OptionsCaseSchema = Schema.Struct({
  host: Schema.Literals(["app.example.com", "docs.example.org"]),
  provider: Schema.Literals(["cloudflare", "aws"]),
  deploys: Schema.Literals(["cloud", "local"]),
  flag: Schema.Literals(["--dry-run", "--no-tests", "--remote", "--allow-replace", "--refresh-image"]),
  extraRepeat: Schema.Boolean,
});
type OptionsCase = typeof OptionsCaseSchema.Type;

defineOracle({
  id: "deploy.own.cli-options",
  owns: ["deploy/own/cli.ts"],
  law: {
    id: "deploy-own-cli-options-strict-and-lossless",
    statement:
      "readOptions parses every documented option and flag without ignoring unknown options, rejects duplicate non-repeatable options/flags and missing option values (recovering the next option/flag), deduplicates repeatable principals/redirects while keeping all valid --keep pairs, rejects prototype property names as options, and wordsProblem restricts remove strictly to --yes and --yes strictly to remove.",
    authority: "deploy/own/cli.ts",
  },
  arbitrary: Arbitrary.schema(OptionsCaseSchema),
  histories: {
    fixedSeeds: [4401, 4402],
    runs: 8,
    fixed: [
      {
        name: "cli-options-cloudflare-cloud",
        enters: ["opt:valid-all", "opt:repeatables", "opt:errors", "opt:words"],
        history: { host: "app.example.com", provider: "cloudflare", deploys: "cloud", flag: "--dry-run", extraRepeat: true },
      },
      {
        name: "cli-options-aws-local",
        enters: ["opt:valid-all", "opt:repeatables", "opt:errors", "opt:words"],
        history: { host: "docs.example.org", provider: "aws", deploys: "local", flag: "--remote", extraRepeat: false },
      },
    ],
  },
  states: ["opt:valid-all", "opt:repeatables", "opt:errors", "opt:words"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h: OptionsCase, observe) => {
        // 1. Valid options across Cloudflare/AWS + SSO + agent service + flags
        const validArgs = [
          "--host",
          h.provider,
          "--deploys",
          h.deploys,
          "--pages",
          "pages.example.com",
          "--repo",
          "github.com/example/erga",
          "--branch",
          "release",
          "--sign-in",
          "sso",
          "--issuer",
          "https://idp.example.com",
          "--client",
          "cid-1",
          "--logout-param",
          "logout_uri",
          "--email-claim",
          "preferred_username:corp|",
          "--recheck-hours",
          "24",
          "--agents",
          "oauth",
          "--embedded-agent",
          "service",
          "--agent-service-kind",
          "quartermaster",
          "--agent-service-url",
          "https://agents.example.com",
          "--agent-service-name",
          "Helper",
          "--agent-service-logo",
          "https://agents.example.com/logo.png",
          "--auto-deploy",
          "releases",
          ...(h.provider == "aws"
            ? ["--profile", "work", "--egress", "nat-gateway", "--stack", "erga-stack", "--private-mcp", "mcp.example.com"]
            : ["--account", "0123456789abcdef0123456789abcdef", "--team", "acme", "--aud", "a".repeat(64)]),
          h.flag,
          ...(h.flag != "--allow-replace" ? ["--allow-replace"] : []),
          ...(h.flag != "--refresh-image" ? ["--refresh-image"] : []),
        ];
        const parsed = readOptions(h.host, validArgs);
        const validOk =
          parsed.problems.length == 0 &&
          parsed.rest.length == 0 &&
          parsed.answers.host == h.host &&
          parsed.answers.where == h.provider &&
          parsed.answers.deploys == h.deploys &&
          parsed.answers.pages == "pages.example.com" &&
          parsed.answers.repo == "github.com/example/erga" &&
          parsed.answers.branch == "release" &&
          parsed.answers.signIn == "sso" &&
          parsed.answers.issuer == "https://idp.example.com" &&
          parsed.answers.client == "cid-1" &&
          parsed.answers.logoutParam == "logout_uri" &&
          parsed.answers.emailClaim == "preferred_username:corp|" &&
          parsed.answers.recheckHours == "24" &&
          parsed.answers.agents == "oauth" &&
          parsed.answers.embeddedAgent == "service" &&
          parsed.answers.agentServiceKind == "quartermaster" &&
          parsed.answers.agentServiceUrl == "https://agents.example.com" &&
          parsed.answers.agentServiceName == "Helper" &&
          parsed.answers.agentServiceLogo == "https://agents.example.com/logo.png" &&
          parsed.answers.auto == "releases" &&
          parsed.answers.given.includes("where") &&
          parsed.answers.given.includes("deploys") &&
          (h.provider == "aws"
            ? parsed.answers.profile == "work" &&
              parsed.answers.egress == "nat-gateway" &&
              parsed.answers.stack == "erga-stack" &&
              parsed.answers.privateMcp == "mcp.example.com"
            : parsed.answers.account == "0123456789abcdef0123456789abcdef" &&
              parsed.answers.team == "acme" &&
              parsed.answers.aud == "a".repeat(64));
        if (validOk) observe("reach", "opt:valid-all");

        // 2. Repeatable options: keep preserves list, principal/oauth/trusted deduplicate, invalid rejected
        const repArgs = [
          "--keep",
          "ada=ada@example.com",
          "--keep",
          "bob=bob@example.com",
          "--private-principal",
          "111122223333",
          "--private-principal",
          "111122223333",
          "--oauth-redirect",
          "https://client.example.com/cb",
          "--oauth-redirect",
          "https://client.example.com/cb",
          "--trusted-redirect",
          "https://client.example.com/cb",
          "--trusted-redirect",
          "https://client.example.com/cb",
          ...(h.extraRepeat ? ["--private-principal", "444455556666", "--oauth-redirect", "https://other.example.com/cb"] : []),
        ];
        const rep = readOptions(h.host, repArgs);
        const badRep = readOptions(h.host, [
          "--keep",
          "not-a-keep",
          "--private-principal",
          "bad-id",
          "--oauth-redirect",
          "http://insecure.example.com/cb",
          "--trusted-redirect",
          "ftp://bad.example.com/cb",
        ]);
        const repOk =
          rep.problems.length == 0 &&
          rep.answers.keep.length == 2 &&
          rep.answers.keep[0]!.login == "ada" &&
          rep.answers.keep[1]!.email == "bob@example.com" &&
          rep.answers.privatePrincipals.length == (h.extraRepeat ? 2 : 1) &&
          rep.answers.oauthRedirects.length == (h.extraRepeat ? 2 : 1) &&
          rep.answers.trustedRedirects.length == 1 &&
          badRep.problems.length == 4 &&
          badRep.problems[0]!.startsWith("--keep:") &&
          badRep.problems[1]!.startsWith("--private-principal:") &&
          badRep.problems[2]!.startsWith("--oauth-redirect:") &&
          badRep.problems[3]!.startsWith("--trusted-redirect:");
        if (repOk) observe("reach", "opt:repeatables");

        // 3. Error cases: missing values (end, before option, before repeatable, before flag -> i-- recovery),
        //    duplicate option, duplicate flag, unknown option, bad value, prototype keys, positional words
        const missEnd = readOptions(h.host, ["--host"]);
        const missBeforeOpt = readOptions(h.host, ["--host", "--deploys", "local"]);
        const missBeforeRep = readOptions(h.host, ["--host", "--keep", "ada=ada@example.com"]);
        const missBeforeFlag = readOptions(h.host, ["--host", h.flag]);
        const dupOpt = readOptions(h.host, ["--host", "cloudflare", "--host", "aws"]);
        const dupFlag = readOptions(h.host, [h.flag, h.flag]);
        const dupAllow = readOptions(h.host, ["--allow-replace", "--allow-replace"]);
        const dupRefresh = readOptions(h.host, ["--refresh-image", "--refresh-image"]);
        const unknownAndBad = readOptions(h.host, ["--nope", "--host", "gcp", "constructor", "toString", "extra"]);
        const errOk =
          missEnd.problems.length == 1 &&
          missEnd.problems[0] == "--host needs a value." &&
          missBeforeOpt.problems.length == 1 &&
          missBeforeOpt.problems[0] == "--host needs a value." &&
          missBeforeOpt.answers.deploys == "local" &&
          missBeforeRep.problems.length == 1 &&
          missBeforeRep.answers.keep.length == 1 &&
          missBeforeFlag.problems.length == 1 &&
          missBeforeFlag.problems[0] == "--host needs a value." &&
          dupOpt.problems.length == 1 &&
          dupOpt.problems[0] == "--host is there 2 times: give it one time." &&
          dupOpt.answers.where == "cloudflare" &&
          dupFlag.problems.length == 1 &&
          dupFlag.problems[0] == `${h.flag} is there 2 times: give it one time.` &&
          dupAllow.problems[0] == "--allow-replace is there 2 times: give it one time." &&
          dupRefresh.problems[0] == "--refresh-image is there 2 times: give it one time." &&
          unknownAndBad.problems.length == 2 &&
          unknownAndBad.problems[0] == "--nope isn't an option of bun erga setup." &&
          unknownAndBad.problems[1]!.startsWith("--host:") &&
          unknownAndBad.rest.join(",") == "constructor,toString,extra";
        if (errOk) observe("reach", "opt:errors");

        // 4. wordsProblem: remove allows --yes only; unknown subcommand; --yes without remove; clean setup args
        const wpRemoveOk1 = wordsProblem(["remove"], ["remove"]);
        const wpRemoveOk2 = wordsProblem(["remove", "--yes"], ["remove"]);
        const wpRemoveExtra = wordsProblem(["remove", "--yes", "--dry-run", "--no-tests"], ["remove"]);
        const wpBadCmd = wordsProblem(["destroy"], ["destroy"]);
        const wpYesAlone = wordsProblem(["--host", "cloudflare", "--yes"], []);
        const wpClean = wordsProblem(["--host", "cloudflare", h.flag], []);
        const wordsOk =
          wpRemoveOk1 === null &&
          wpRemoveOk2 === null &&
          typeof wpRemoveExtra == "string" &&
          wpRemoveExtra.includes("remove takes --yes only, not --dry-run --no-tests") &&
          typeof wpBadCmd == "string" &&
          wpBadCmd.includes("No setup command destroy.") &&
          typeof wpYesAlone == "string" &&
          wpYesAlone.includes("--yes goes with remove only") &&
          wpClean === null;
        if (wordsOk) observe("reach", "opt:words");

        observe("options", { ok: validOk && repOk && errOk && wordsOk });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "options")?.value;
    return differs("deploy-own-cli-options-strict-and-lossless", "options", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "duplicate-option-ignored-caught",
      law: "deploy-own-cli-options-strict-and-lossless",
      history: "cli-options-cloudflare-cloud",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "options" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 2. setupMain dispatch, guards & dry-run flows

const MainScenarioSchema = Schema.Literals(["help-and-input-guards", "remove-guards", "dry-run-fresh-and-stop", "dry-run-adopt-variants"]);
const MainHistorySchema = Schema.Struct({
  scenario: MainScenarioSchema,
  flag: Schema.Boolean,
});
type MainHistory = typeof MainHistorySchema.Type;

defineOracle({
  id: "deploy.own.cli-main-dispatch",
  owns: ["deploy/own/cli.ts"],
  law: {
    id: "deploy-own-cli-main-guards-and-dry-run",
    statement:
      "setupMain prints header help on empty/--help/-h/help with exit 0, rejects invalid hosts, unknown/invalid options, conflicting words/remove flags, and missing required answers with exit 1 before touching cloud state, refuses remove without --yes or missing config entry without mutating secrets, appends --remote under SSH_CONNECTION, and drives read-only Cloudflare dry-runs (fresh build, stop, adopt, branch-mismatch refusal, deployer install, and SSO move).",
    authority: "deploy/own/cli.ts",
  },
  arbitrary: Arbitrary.schema(MainHistorySchema),
  histories: {
    fixedSeeds: [4403, 4404],
    runs: 8,
    fixed: [
      {
        name: "cli-main-help-and-guards",
        enters: ["cli:help", "cli:guards"],
        history: { scenario: "help-and-input-guards", flag: true },
      },
      {
        name: "cli-main-remove-guards",
        enters: ["cli:remove-guard"],
        history: { scenario: "remove-guards", flag: true },
      },
      {
        name: "cli-main-dry-run-fresh-no-tests",
        enters: ["cli:dry-fresh", "cli:stop-ssh"],
        history: { scenario: "dry-run-fresh-and-stop", flag: true },
      },
      {
        name: "cli-main-dry-run-fresh-with-tests",
        enters: ["cli:dry-fresh", "cli:stop-ssh"],
        history: { scenario: "dry-run-fresh-and-stop", flag: false },
      },
      {
        name: "cli-main-dry-run-adopt-variants",
        enters: ["cli:adopt-done", "cli:adopt-move-deployer"],
        history: { scenario: "dry-run-adopt-variants", flag: true },
      },
      {
        name: "cli-main-dry-run-adopt-alt",
        enters: ["cli:adopt-done", "cli:adopt-move-deployer"],
        history: { scenario: "dry-run-adopt-variants", flag: false },
      },
    ],
  },
  states: ["cli:help", "cli:guards", "cli:remove-guard", "cli:dry-fresh", "cli:stop-ssh", "cli:adopt-done", "cli:adopt-move-deployer"],
  model: (h: MainHistory) => ({ scenario: h.scenario }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const snap = (p: string) => {
          if (!existsSync(p)) return null;
          const s = statSync(p);
          return `${s.mtimeMs}:${s.size}`;
        };
        const realCfg = join(DIR, "config.json");
        const realSec = join(DIR, "secrets.json");
        const beforeCfg = snap(realCfg);
        const beforeSec = snap(realSec);
        let scenario = "bad";
        if (h.scenario == "help-and-input-guards") {
          const rEmpty = await runSetupMain([]);
          const rHelpWord = await runSetupMain(["help"]);
          const rHelpLong = await runSetupMain(["--help"]);
          const rHelpShort = await runSetupMain(["-h"]);
          const helpOk =
            rEmpty.code === 0 &&
            rHelpWord.code === 0 &&
            rHelpLong.code === 0 &&
            rHelpShort.code === 0 &&
            rHelpLong.text.includes("bun erga setup <host>") &&
            rHelpShort.text.includes("bun erga setup <host>") &&
            !rHelpLong.text.includes("import {") &&
            !rHelpLong.text.endsWith("\n");
          if (helpOk) observe("reach", "cli:help");

          const rBadHost = await runSetupMain(["localhost"]);
          const rBadOpt = await runSetupMain(["fresh.example.com", "--unknown-flag"]);
          const rRemoveBadOpt = await runSetupMain(["fresh.example.com", "remove", "--unknown-flag"]);
          const rBadWord = await runSetupMain(["fresh.example.com", "nuke"]);
          const rYesAlone = await runSetupMain(["fresh.example.com", "--host", "cloudflare", "--yes"]);
          const rMissingHost = await runSetupMain(["fresh.example.com"]);
          const rMissingTwo = await runSetupMain(["fresh.example.com", "--host", "cloudflare"]);
          const guardsOk =
            rBadHost.code === 1 &&
            rBadHost.text.includes("FAIL  ") &&
            rBadOpt.code === 1 &&
            rBadOpt.text.includes("--unknown-flag isn't an option") &&
            rRemoveBadOpt.code === 1 &&
            rRemoveBadOpt.text.includes("remove takes --yes only, not --unknown-flag") &&
            rBadWord.code === 1 &&
            rBadWord.text.includes("No setup command nuke.") &&
            rYesAlone.code === 1 &&
            rYesAlone.text.includes("--yes goes with remove only") &&
            rMissingHost.code === 1 &&
            rMissingHost.text.includes("The command needs: --host cloudflare or --host aws") &&
            rMissingTwo.code === 1 &&
            rMissingTwo.text.includes("--pages ") &&
            rMissingTwo.text.includes(". --deploys ") &&
            rMissingTwo.text.includes("Ask the user what the README's setup asks");
          if (guardsOk) observe("reach", "cli:guards");
          if (helpOk && guardsOk) scenario = h.scenario;
        } else if (h.scenario == "remove-guards") {
          const rNoYes = await runSetupMain(["fresh-unused.example.com", "remove"], { mock: true });
          const rYesNoEntry = await runSetupMain(["fresh-unused.example.com", "remove", "--yes"], { mock: true });
          const removeOk =
            rNoYes.code === 1 &&
            rNoYes.text.includes("This deletes fresh-unused.example.com:") &&
            rNoYes.text.includes("Only if the user said yes: bun erga setup fresh-unused.example.com remove --yes") &&
            rYesNoEntry.code === 1 &&
            rYesNoEntry.text.includes("fresh-unused.example.com has no entry in .erga/config.json.");
          if (removeOk) observe("reach", "cli:remove-guard");
          if (removeOk) scenario = h.scenario;
        } else if (h.scenario == "dry-run-fresh-and-stop") {
          const rFresh = await runSetupMain(
            [
              "fresh-cli.example.com",
              "--host",
              "cloudflare",
              "--deploys",
              h.flag ? "local" : "cloud",
              "--pages",
              "example-pages.com",
              "--dry-run",
              ...(h.flag ? ["--no-tests"] : []),
            ],
            { mock: true }
          );
          const freshOk =
            rFresh.code === null &&
            rFresh.text.includes("PASS  ") &&
            rFresh.text.includes("PLAN  ") &&
            rFresh.text.includes("Worker (fresh-cli-example-com)") &&
            !rFresh.text.includes("runs already: it is the Erga") &&
            !rFresh.text.includes("The take-over will stop:") &&
            !rFresh.text.includes("The stack's resources") &&
            rFresh.text.includes("DRY RUN  Nothing is made.") &&
            (h.flag
              ? rFresh.text.includes("NOTE  --no-tests: a deploy of this run goes without the tests.")
              : !rFresh.text.includes("--no-tests"));
          if (freshOk) observe("reach", "cli:dry-fresh");

          // Unknown pages zone stops cleanly; SSH_CONNECTION appends --remote automatically when not passed
          const rStop = await runSetupMain(
            ["fresh-cli.example.com", "--host", "cloudflare", "--deploys", "local", "--pages", "no-such-zone.test", "--dry-run"],
            { mock: true, ssh: "10.0.0.1 12345 10.0.0.2 22" }
          );
          const rStopExplicitRemote = await runSetupMain(
            [
              "fresh-cli.example.com",
              "--host",
              "cloudflare",
              "--deploys",
              "local",
              "--pages",
              "no-such-zone.test",
              "--dry-run",
              "--remote",
            ],
            { mock: true, ssh: "10.0.0.1 12345 10.0.0.2 22" }
          );
          const stopOk =
            rStop.code === 1 &&
            rStop.text.includes("FAIL  ") &&
            rStop.text.includes("NEXT  Ask the user, then: bun erga setup fresh-cli.example.com") &&
            rStop.text.includes(" --remote") &&
            rStopExplicitRemote.code === 1 &&
            !rStopExplicitRemote.text.includes("--remote --remote");
          if (stopOk) observe("reach", "cli:stop-ssh");
          if (freshOk && stopOk) scenario = h.scenario;
        } else {
          // dry-run-adopt-variants: example.com is pre-seeded on mockCloudflare with Worker `erga` + admin `ada`
          const rAdopt = await runSetupMain(
            ["example.com", "--host", "cloudflare", "--deploys", "local", "--pages", "example-pages.com", "--dry-run"],
            { mock: true }
          );
          const adoptDoneOk =
            rAdopt.code === null &&
            rAdopt.text.includes("PLAN  example.com runs already: it is the Erga of the Worker erga") &&
            rAdopt.text.includes("NOTE  The take-over will stop:") &&
            rAdopt.text.includes("PASS  example.com runs already, with an admin.") &&
            !rAdopt.text.includes("no address at the organization's sign-in") &&
            !rAdopt.text.includes("Its deployer's code changes") &&
            !rAdopt.text.includes("I will set its auto-deploy") &&
            rAdopt.text.includes("DRY RUN  Nothing is made.");
          if (adoptDoneOk) observe("reach", "cli:adopt-done");

          // Deployer install dry-run on adopted instance + SSO lost-account notice + SSO keep dry-run
          const rDeployer = await runSetupMain(
            ["example.com", "--host", "cloudflare", "--deploys", "cloud", "--pages", "example-pages.com", "--dry-run"],
            { mock: true }
          );
          const rSsoLost = await runSetupMain(
            [
              "example.com",
              "--host",
              "cloudflare",
              "--deploys",
              "local",
              "--pages",
              "example-pages.com",
              "--sign-in",
              "sso",
              "--team",
              "acme",
              "--dry-run",
            ],
            { mock: true }
          );
          const rSsoKeep = await runSetupMain(
            [
              "example.com",
              "--host",
              "cloudflare",
              "--deploys",
              h.flag ? "cloud" : "local",
              "--pages",
              "example-pages.com",
              "--sign-in",
              "sso",
              "--team",
              "acme",
              "--keep",
              "ada=ada@example.com",
              "--dry-run",
            ],
            { mock: true }
          );
          const moveDepOk =
            rDeployer.code === null &&
            rDeployer.text.includes("I will install its deployer, with no token") &&
            rDeployer.text.includes("the Worker erga-deployer") &&
            rDeployer.text.includes("its Deploy page (/admin/deploy)") &&
            rDeployer.text.includes("auto-deploy mode says") &&
            rDeployer.text.includes("DRY RUN  Nothing is made.") &&
            rSsoLost.code === null &&
            rSsoLost.text.includes(
              "NOTE  This account has no address at the organization's sign-in: ada. Nobody signs in to it, and it stays as it is, until:"
            ) &&
            !rSsoLost.text.includes("takes only the organization's sign-in now") &&
            rSsoLost.text.includes("--team acme --keep <username>=<address>") &&
            !rSsoLost.text.includes("--dry-run --keep") &&
            !rSsoLost.text.includes("ada@") &&
            rSsoKeep.code === null &&
            rSsoKeep.text.includes("example.com runs, with an admin. I will change it as you chose.") &&
            rSsoKeep.text.includes("ada (an admin)") &&
            (!h.flag ||
              (rSsoKeep.text.includes("I install it, with no token") &&
                rSsoKeep.text.includes("its Deploy page (/admin/deploy)") &&
                rSsoKeep.text.includes("auto-deploy mode says"))) &&
            rSsoKeep.text.includes("DRY RUN  Nothing is made.");
          if (moveDepOk) observe("reach", "cli:adopt-move-deployer");
          if (adoptDoneOk && moveDepOk) scenario = h.scenario;
        }
        const realUntouched =
          Boolean(process.env.ERGA_NO_REAL_ERGA && resolve(process.env.ERGA_NO_REAL_ERGA) == resolve(DIR)) &&
          snap(realCfg) == beforeCfg &&
          snap(realSec) == beforeSec;
        observe("main", { scenario: realUntouched ? scenario : "touched-real-erga" });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "main")?.value;
    return differs("deploy-own-cli-main-guards-and-dry-run", "main", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "remove-without-yes-allowed-caught",
      law: "deploy-own-cli-main-guards-and-dry-run",
      history: "cli-main-remove-guards",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "main" ? { ...o, value: { scenario: "bad" } } : o)),
    },
  ],
});
