// bun erga setup: the options (deploy/own/cli.ts, readOptions), the flow (flow.ts), the answers and what follows from
// them (plan.ts), and the user's terminal (browser.ts). The flow is pure: each test gives it the
// answers and what the command saw, as the command does. The last tests run the command itself, with a pretend AWS.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTerminal } from "../../../deploy/own/browser";
import { readOptions } from "../../../deploy/own/cli";
import { checksOf, deploysText, missing, nothingSeen, planText, type Seen, step } from "../../../deploy/own/flow";
import { agentsOf, type Answers, namesOf, noAnswers, parseAnswer, setupEntry, ssoSetting, varsOf } from "../../../deploy/own/plan";
import { MARK } from "../../helpers/aws-setup";

const HOST = "erga.example.com";
const AWS_SETUP = join(import.meta.dir, "../../helpers/aws-setup.ts");
const ADA = "a".repeat(32);
/** A Cloudflare login with one account that holds example.com. */
const CF: Partial<Seen> = { login: { ok: true }, choices: [{ id: ADA, name: "Ada Lovelace" }], zones: ["example.com"], account: ADA };
const AWS: Partial<Seen> = {
  login: { ok: true },
  choices: [{ id: "work", name: "444455556666" }],
  zones: ["example.com"],
  account: "444455556666",
  region: "us-west-2",
};
const LIVE: Partial<Seen> = { live: { version: "abc123", healthy: true, signIn: "ok" } };
const seen = (s: Partial<Seen>): Seen => ({ ...nothingSeen, ...s });
const options = (...args: string[]) => readOptions(HOST, args);
/** The answers of the options, and the state after each look, as the command folds them in. */
function run(a: Answers, ...looks: Partial<Seen>[]) {
  let r = { answers: a, state: step(a, seen({})).state, look: false };
  for (const s of looks) r = step(r.answers, seen(s));
  return r;
}

test("each answer is an option of the command; a bad one, or an unknown one, says why", () => {
  const { answers, problems, rest } = options("--host", "Cloudflare", "--pages", "Example-Pages.com", "--dry-run");
  expect([answers.where, answers.pages, problems, rest]).toEqual(["cloudflare", "example-pages.com", [], []]);
  // Who may sign in is no option: the user sets up sign-in on the server's setup page. Single sign-on alone is the deploy's.
  expect(options("--sign-in", "invite", "--organization", "acme-inc").problems).toEqual([
    "--sign-in: --sign-in takes sso only. Without it, you set up GitHub or Google sign-in on the server's setup page.",
    "--organization isn't an option of bun erga setup.",
  ]);
  expect(options("--sign-in", "sso").answers.signIn).toBe("sso");
  // What the instance tracks: the default repository's main, or the options'.
  expect([answers.repo, answers.branch]).toEqual(["github.com/koomen/erga", "main"]);
  const tracked = options("--repo", "https://example.com/team/erga.git", "--branch", "staging");
  expect([tracked.answers.repo, tracked.answers.branch, tracked.problems]).toEqual(["example.com/team/erga", "staging", []]);
  expect(options("--branch", "-x").problems).toEqual(["--branch: \"-x\" isn't a branch's name."]);
  // The options from before an instance tracked a branch, and from before every instance was alike, are gone.
  expect(options("--staging", "staging.example.com", "--commit", "HEAD", "--copy-of", "live.example.com").problems).toEqual([
    "--staging isn't an option of bun erga setup.",
    "--commit isn't an option of bun erga setup.",
    "--copy-of isn't an option of bun erga setup.",
  ]);
  // An account is a name or an id.
  expect(options("--account", "Ada Lovelace").answers.account).toBe("Ada Lovelace");
  expect(options("--account", ADA.toUpperCase()).answers.account).toBe(ADA);
  expect(options("--host", "azure", "--colour", "red").problems).toEqual([
    "--host: where is cloudflare or aws.",
    "--colour isn't an option of bun erga setup.",
  ]);
  expect(options("remove", "--yes").rest).toEqual(["remove"]);
  expect(parseAnswer("team", "Acme.cloudflareaccess.com")).toEqual({ value: "acme" });
  expect(parseAnswer("issuer", "https://idp.example.com/pool/")).toEqual({ value: "https://idp.example.com/pool" });
  for (const [key, bad] of [
    ["issuer", "http://idp.example.com"],
    ["region", "west"],
    ["aud", "short"],
    ["host", "erga"],
    ["stack", "1bad"],
    ["privateMcp", "not-a-host"],
  ] as const)
    expect("problem" in parseAnswer(key, bad)).toBe(true);
  // AWS optional --stack, --private-mcp, and repeatable --private-principal.
  const priv = options(
    "--host",
    "aws",
    "--deploys",
    "local",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com",
    "--client",
    "c1",
    "--stack",
    "erga-custom",
    "--private-mcp",
    "mcp.erga.example.com",
    "--private-principal",
    "111122223333",
    "--private-principal",
    "444455556666",
    "--private-principal",
    "111122223333"
  );
  expect(priv.problems).toEqual([]);
  expect([priv.answers.stack, priv.answers.privateMcp, priv.answers.privatePrincipals]).toEqual([
    "erga-custom",
    "mcp.erga.example.com",
    ["111122223333", "444455556666"],
  ]);
  expect(options("--private-principal", "not-12-digits").problems).toEqual([
    '--private-principal: "not-12-digits" isn\'t a 12-digit AWS account ID.',
  ]);
  expect(missing(options("--host", "cloudflare", "--deploys", "local", "--stack", "s1").answers).join("\n")).toContain("--stack");
  expect(
    missing(options("--host", "aws", "--deploys", "local", "--pages", "p.example.net", "--private-mcp", "mcp.example.com").answers)
  ).toContain("--private-mcp is only for --sign-in sso on AWS: leave it out.");
  expect(
    missing(
      options(
        "--host",
        "aws",
        "--deploys",
        "local",
        "--sign-in",
        "sso",
        "--issuer",
        "https://idp.example.com",
        "--client",
        "c1",
        "--private-principal",
        "111122223333"
      ).answers
    )
  ).toContain("--private-principal goes with --private-mcp only: leave it out.");
});

test("the command says each option it still needs, before it looks at anything", () => {
  expect(missing(noAnswers(HOST))).toEqual(["--host cloudflare or --host aws: where Erga runs."]);
  expect(missing(options("--host", "cloudflare").answers)).toEqual([
    "--pages <domain>: a separate domain of the Cloudflare account, for the documents' pages.",
    "--deploys cloud or --deploys local: who deploys each new release: a deployer in your account, or you with bun erga deploy.",
  ]);
  expect(
    missing(
      options("--host", "cloudflare", "--sign-in", "sso", "--team", "acme", "--pages", "example-pages.com", "--deploys", "cloud").answers
    )
  ).toEqual([]);
  expect(
    missing(
      options("--host", "cloudflare", "--sign-in", "sso", "--aud", "f".repeat(64), "--pages", "example-pages.com", "--deploys", "cloud")
        .answers
    )
  ).toEqual([
    "--team <name>: the Cloudflare Zero Trust team, the part before .cloudflareaccess.com.",
    expect.stringContaining("For Cloudflare Access: in Cloudflare Zero Trust:"),
  ]);
  // AWS: without single sign-on the pages need a domain of their own.
  expect(missing(options("--host", "aws").answers)).toEqual([
    "--pages <domain>: a second Route 53 domain of the account, for the documents' pages.",
    "--deploys cloud or --deploys local: who deploys each new release: a deployer in your account, or you with bun erga deploy.",
  ]);
  expect(missing(options("--host", "aws", "--sign-in", "sso", "--issuer", "https://idp.example.com", "--client", "c1").answers)).toEqual([
    "--pages <domain>: a second Route 53 domain of the account, for the documents' pages.",
    "--deploys cloud or --deploys local: who deploys each new release: a deployer in your account, or you with bun erga deploy.",
  ]);
  expect(
    missing(
      options(
        "--host",
        "aws",
        "--sign-in",
        "sso",
        "--issuer",
        "https://idp.example.com",
        "--client",
        "c1",
        "--pages",
        "example-pages.com",
        "--deploys",
        "cloud"
      ).answers
    )
  ).toEqual([]);
});

test("the main path: the login, the one account that holds the domain, the build, the setup page, the admin", () => {
  const CF2 = { ...CF, zones: ["example.com", "example-pages.com"] };
  const a = options("--host", "cloudflare", "--pages", "example-pages.com", "--deploys", "local").answers;
  // Not signed in: the command runs the login, and the user finishes it in the browser.
  expect(run(a, { login: { ok: false, why: "Not logged in to Cloudflare." } }).state).toEqual({
    at: "login",
    why: "Not logged in to Cloudflare.",
  });
  // One account holds the domain: the flow takes it, and looks again at that account.
  const found = run(a, { ...CF2, zones: [], account: "" });
  expect([found.answers.account, found.look]).toEqual([ADA, true]);
  // No step of the user's before the build: the sign-in is the setup page's, on the server that runs.
  expect(run(a, CF2, CF2).state).toEqual({ at: "build" });
  expect(run(a, CF2, { ...CF2, ...LIVE }).state).toEqual({ at: "page" });
  expect(run(a, CF2, { ...CF2, ...LIVE, admin: true }).state).toEqual({ at: "done" });
  // The dry run's checks and plan.
  const f = run(a, CF2, CF2).answers;
  expect(checksOf(f, seen(CF2))).toEqual(["Signed in to Cloudflare", "The account Ada Lovelace holds example.com", `${HOST} is free`]);
  // An instance that runs: its address is its own, so no line says that it is free.
  expect(checksOf(f, seen({ ...CF2, ...LIVE }))).toEqual(["Signed in to Cloudflare", "The account Ada Lovelace holds example.com"]);
  expect(planText(f, seen(CF2))).toEqual([
    `I will make Erga at ${HOST}, in the Cloudflare account Ada Lovelace:`,
    "• a Worker (erga-example-com), a D1 database, an R2 bucket and a DNS record",
    "• the documents' pages on example-pages.com: each document on a subdomain of its own",
    "• no sign-in yet: when the server runs, its setup page opens in your browser. You set up GitHub or Google sign-in there, and you sign in: you become the admin",
    "• it tracks main of github.com/koomen/erga: a deploy gives it that branch's newest commit",
    `• no deployer: no credential stays in the cloud, and you deploy each new release with bun erga deploy ${HOST}`,
    "It costs $5 a month: the Workers Paid plan.",
  ]);
  // A second domain for the pages, and the user at another computer: the plan says both.
  const pages = planText({ ...f, pages: "example-pages.com", remote: true }, seen(CF2));
  expect(pages[2]).toBe("• the documents' pages on example-pages.com: each document on a subdomain of its own");
  expect(pages[3]).toContain("its setup page opens from a link on your terminal");
});

test("--deploys: cloud installs the deployer with no token, and binds it on the instance's Worker; local removes it", () => {
  const cloud = options("--host", "cloudflare", "--pages", "example-pages.com", "--deploys", "cloud").answers;
  const local = { ...cloud, deploys: "local" as const };
  const CF2 = { ...CF, zones: ["example.com", "example-pages.com"] };
  const runs = { ...CF2, ...LIVE };
  const whole = { deployer: true, bound: true };
  // Not before the instance runs: the deployer binds its database. Then the command installs it, before the page.
  expect(run(cloud, CF2, CF2).state).toEqual({ at: "build" });
  expect(run(cloud, CF2, runs).state).toEqual({ at: "deployer", do: "install" });
  // A deployer that the instance's Worker does not bind yet is not whole: the same step again.
  expect(run(cloud, CF2, { ...runs, deployer: true }).state).toEqual({ at: "deployer", do: "install" });
  expect(run(cloud, CF2, { ...runs, ...whole }).state).toEqual({ at: "page" });
  expect(run(cloud, CF2, { ...runs, ...whole, admin: true }).state).toEqual({ at: "done" });
  // An instance that is done: a run again with the other answer changes who deploys.
  expect(run(cloud, CF2, { ...runs, admin: true }).state).toEqual({ at: "deployer", do: "install" });
  expect(run(local, CF2, { ...runs, admin: true, ...whole }).state).toEqual({ at: "deployer", do: "remove" });
  expect(run(local, CF2, { ...runs, admin: true, bound: true }).state).toEqual({ at: "deployer", do: "remove" });
  expect(run(local, CF2, { ...runs, admin: true }).state).toEqual({ at: "done" });
  // The install and the removal are the command's own: with --remote they need no terminal. The page does.
  const remote = { ...cloud, remote: true };
  expect(run(remote, CF2, runs).state).toEqual({ at: "deployer", do: "install" });
  expect(run(remote, CF2, { ...runs, ...whole }).state).toEqual({ at: "terminal" });
  expect(run(remote, CF2, { ...runs, ...whole, terminal: true }).state).toEqual({ at: "page" });
  expect(run({ ...local, remote: true }, CF2, { ...runs, admin: true, ...whole }).state).toEqual({ at: "deployer", do: "remove" });
  // The plan says who deploys, and where the user pastes the token: on the server, never in a command.
  const f = run(cloud, CF2, CF2).answers;
  expect(planText(f, seen(CF2))[5]).toBe(
    "• a deployer (the Worker erga-example-com-deployer) in your account: it deploys each new release by itself. It needs a token for two Workers only (erga-example-com and erga-example-com-deployer), which you make on Cloudflare and paste on the server: on its setup page"
  );
  // An instance that runs has its own Worker's name (its entry's): the user makes the token for that name.
  expect(deploysText(f, "erga-staging", "its Deploy page (/admin/deploy)")).toContain(
    "(the Worker erga-staging-deployer) in your account: it deploys each new release by itself. It needs a token for two Workers only (erga-staging and erga-staging-deployer), which you make on Cloudflare and paste on the server: on its Deploy page (/admin/deploy)"
  );
  expect(options("--deploys", "sometimes").problems).toEqual(["--deploys: deploys is cloud or local."]);
  // The mode is an answer only when the user chose one: with none, setup changes no instance's mode. It is the deployer's.
  expect([cloud.auto, options("--auto-deploy", "Commits").answers.auto]).toEqual(["", "commits"]);
  expect(options("--auto-deploy", "sometimes").problems).toEqual(["--auto-deploy: auto-deploy is off, releases or commits."]);
  expect(missing({ ...local, auto: "commits" })).toEqual([
    "--auto-deploy goes with --deploys cloud only: leave it out. (bun erga track <host> --auto-deploy sets the mode of an instance that deploys from a machine.)",
  ]);
  expect(deploysText({ ...f, auto: "commits" })).toContain("in your account: it deploys each new commit by itself. It needs a token");
  expect(deploysText({ ...f, auto: "off" }, undefined, undefined, true)).toContain(
    "in your account: it deploys only when an admin asks, on the server's Deploy page (auto-deploy is off, as you chose). It needs a token"
  );
});

test("--deploys on AWS: the deployer has no token, so its install is the command's own step; local removes it", () => {
  const cloud = { ...options("--host", "aws", "--pages", "example-pages.com", "--deploys", "cloud").answers };
  const local = { ...cloud, deploys: "local" as const };
  expect([missing(cloud), missing(local)]).toEqual([[], []]);
  const there = { ...AWS, zones: ["example.com", "example-pages.com"] };
  const runs = { ...there, ...LIVE };
  // Not before the instance runs: the deployer's role names the instance's machine and bucket.
  expect(run(cloud, there, there).state).toEqual({ at: "build" });
  expect(run(cloud, there, runs).state).toEqual({ at: "deployer", do: "install" });
  expect(run(cloud, there, { ...runs, deployer: true }).state).toEqual({ at: "page" });
  expect(run(cloud, there, { ...runs, deployer: true, admin: true }).state).toEqual({ at: "done" });
  // An instance that is done: a run again with the other answer changes who deploys.
  expect(run(cloud, there, { ...runs, admin: true }).state).toEqual({ at: "deployer", do: "install" });
  expect(run(local, there, { ...runs, admin: true, deployer: true }).state).toEqual({ at: "deployer", do: "remove" });
  expect(run(local, there, { ...runs, admin: true }).state).toEqual({ at: "done" });
  // No step of the user's: with --remote and no terminal the command still installs it. (On Cloudflare that is the token's step.)
  expect(run({ ...cloud, remote: true }, there, { ...runs, admin: true }).state).toEqual({ at: "deployer", do: "install" });
  // The plan says who deploys, and that no token stays in the cloud.
  const plan = planText(run(cloud, there, there).answers, seen(there));
  expect(plan).toContain(
    "• a deployer (the Lambda function erga-example-com-deployer, in a stack of its own) in your AWS account: it deploys each new release by itself. It holds no token: its role may only put a release in the instance's bucket, and run the instance's fixed script on its machine"
  );
  expect(planText(run(local, there, there).answers, seen(there))).toContain(
    `• no deployer: no credential stays in the cloud, and you deploy each new release with bun erga deploy ${HOST}`
  );
});

test("the command stops where only the user can go on: two accounts, no domain, an address in use", () => {
  const a = options("--host", "cloudflare").answers;
  const two = { login: { ok: true as const }, choices: [{ id: "b".repeat(32), name: "Acme Inc" }, CF.choices![0]] };
  expect(run(a, two).state).toEqual({
    at: "stop",
    why: "example.com is on 2 of your Cloudflare accounts: Acme Inc, Ada Lovelace. Add --account with one of them.",
  });
  // --account by its name: the flow takes its id.
  const named = run({ ...a, account: "ada lovelace" }, two);
  expect([named.answers.account, named.look]).toEqual([ADA, true]);
  expect(run(a, { login: { ok: true } }).state).toMatchObject({
    at: "stop",
    why: expect.stringContaining("None of your Cloudflare accounts"),
  });
  expect(run(a, CF, { ...CF, taken: "DNS has A 192.0.2.1 for it" }).state).toEqual({
    at: "stop",
    why: `${HOST} is in use: DNS has A 192.0.2.1 for it. Free it, or choose another address.`,
  });
  // The pages' domain is a separate registrable domain of the account, not the app's.
  expect(run({ ...a, pages: "example.com" }, CF, CF).state).toMatchObject({
    at: "stop",
    why: expect.stringContaining("separate registrable domain"),
  });
  expect(run({ ...a, pages: "example-pages.com" }, CF, CF).state).toEqual({
    at: "stop",
    why: "example-pages.com isn't a domain of this Cloudflare account: the pages need a whole domain of their own. Give another --pages.",
  });
  expect(run({ ...a, pages: "example-pages.com" }, CF, { ...CF, zones: ["example.com", "example-pages.com"] }).state).toEqual({
    at: "build",
  });
  // An Erga that another clone set up runs at the address: no stop. The command takes it over first, with no step of
  // the user's (--remote needs no terminal for it), whatever the instance has.
  for (const more of [{}, { ...LIVE, app: true, admin: true, deployer: true, bound: true }])
    expect(run({ ...a, remote: true }, CF, { ...CF, adopt: "erga-staging", ...more }).state).toEqual({
      at: "adopt",
      worker: "erga-staging",
    });
});

test("a new server's settings: public sharing on for OAuth, off for single sign-on", () => {
  const a = { ...noAnswers(HOST), where: "cloudflare" as const };
  expect(JSON.parse(varsOf(a, undefined).SERVER_DEFAULTS)).toEqual({
    public_sharing: true,
    delete_docs_after_hours: null,
  });
  // Setup gives the server no GitHub app: only a deploy that has one of its own names it.
  expect([varsOf(a, undefined).GITHUB_CLIENT_ID, varsOf(a, "Iv1.x").GITHUB_CLIENT_ID]).toEqual(["", "Iv1.x"]);
  // Single sign-on on Cloudflare, with Cloudflare Access in front: the team and the Audience tag are options; no app
  // step. The documents need a domain of their own: a whole one, and not the app's.
  const CF2 = { ...CF, zones: ["example.com", "example-pages.com"] };
  const access = ["--host", "cloudflare", "--sign-in", "sso", "--team", "acme", "--aud", "f".repeat(64)];
  expect(missing({ ...options(...access).answers, deploys: "local" })).toEqual([
    "--pages <domain>: a separate domain of the Cloudflare account, for the documents' pages.",
  ]);
  const sso = options(...access, "--pages", "example-pages.com").answers;
  expect(run(sso, CF2, CF2).state).toEqual({ at: "build" });
  expect(JSON.parse(varsOf(sso, undefined).SERVER_DEFAULTS)).toMatchObject({ public_sharing: false });
  expect(run({ ...sso, pages: "example.com" }, CF2, CF2).state).toMatchObject({
    at: "stop",
    why: expect.stringContaining("separate registrable domain"),
  });
  expect(run({ ...sso, pages: "pages.example.com" }, CF2, CF2).state).toMatchObject({
    at: "stop",
    why: expect.stringContaining("a whole domain of their own"),
  });
  expect(run({ ...sso, pages: "shared" }, CF2, CF2).state).toMatchObject({
    at: "stop",
    why: expect.stringContaining("separate domain"),
  });
  expect(varsOf(run(sso, CF2).answers, "Iv1.unused")).toEqual({
    GITHUB_CLIENT_ID: "",
    SSO: JSON.stringify({ access: { team: "acme", aud: "f".repeat(64) } }),
    SERVER_DEFAULTS: expect.any(String),
  });
  expect(setupEntry(run(sso, CF2).answers, { zones: CF2.zones, subdomain: null }).pages).toEqual({
    kind: "zone",
    zoneName: "example-pages.com",
  });
  // The plan states that setup enables Managed OAuth on the host and configures the Bypass application for /api/health automatically.
  expect(planText(sso, seen(CF2)).join("\n")).toContain(
    "Setup enables Managed OAuth on erga.example.com and configures the Bypass application for /api/health automatically while keeping your identity providers and allow policies"
  );
  // Or with no Access: an issuer of the organization's own. Its client's secret is the page's alone (the app step),
  // and the server's setting names the endpoints that the issuer publishes.
  const issuer = [
    "--host",
    "cloudflare",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com",
    "--client",
    "c1",
    "--pages",
    "example-pages.com",
  ];
  const oidc = options(...issuer).answers;
  const endpoints = { authorize: "https://idp.example.com/authorize", token: "https://idp.example.com/token" };
  expect(run(oidc, CF2, { ...CF2, oidc: endpoints }).state).toEqual({ at: "app", kind: "oidc" });
  expect(run(oidc, CF2, { ...CF2, oidc: endpoints, app: true }).state).toEqual({ at: "build" });
  expect(run(oidc, CF2, { ...CF2, oidc: { why: "The sign-in's issuer didn't answer." } }).state).toEqual({
    at: "stop",
    why: "The sign-in's issuer didn't answer. Give another --issuer.",
  });
  expect(JSON.parse(ssoSetting(run(oidc, CF2).answers, endpoints)!)).toEqual({
    oidc: { issuer: "https://idp.example.com", ...endpoints, client: "c1" },
  });
  // The issuer's own sign-out, where it publishes one: in the setting, for the gate (gate/sso.ts).
  const end = "https://idp.example.com/logout";
  expect(JSON.parse(ssoSetting(run(oidc, CF2).answers, { ...endpoints, end })!).oidc.end).toBe(end);
  expect(planText(oidc, seen(CF2)).join("\n")).toContain("Nothing else is in front of the Worker");
  // One of the two, and each one whole.
  const need = (...more: string[]) =>
    missing({ ...options("--host", "cloudflare", "--sign-in", "sso", "--pages", "example-pages.com", ...more).answers, deploys: "local" });
  // Setup enables Managed OAuth and configures the /api/health bypass automatically: --aud is optional with --team.
  const steps =
    "For Cloudflare Access: in Cloudflare Zero Trust: pass --team <name> (the part before .cloudflareaccess.com), and optionally --aud <tag> if you already created the Access application for erga.example.com. Setup enables Managed OAuth on the erga.example.com application and configures the Bypass application for /api/health automatically while preserving your identity providers and allow policies.";
  expect(need()).toEqual([expect.stringContaining("--team <name> (and optionally --aud <tag>)"), steps]);
  expect(need("--team", "acme")).toEqual([]);
  expect(need("--aud", "f".repeat(64))).toEqual([
    "--team <name>: the Cloudflare Zero Trust team, the part before .cloudflareaccess.com.",
    steps,
  ]);
  expect(need("--issuer", "https://idp.example.com")).toEqual(["--client <ID>: Erga's client ID at the organization's sign-in."]);
  expect(need("--team", "acme", "--aud", "f".repeat(64), "--issuer", "https://idp.example.com", "--client", "c")).toEqual([
    "--team and --aud (Cloudflare Access), or --issuer and --client (the organization's own sign-in): not both.",
  ]);
  // No single sign-on, or on AWS (the gate in front has its values in its own code): no such setting.
  expect([ssoSetting(a), ssoSetting({ ...sso, where: "aws" })]).toEqual([null, null]);
});

test("AWS: the profile, the region from it, the stack as the plan, and the organization's sign-in on a page of its own", () => {
  const AWS2 = { ...AWS, zones: ["example.com", "example-pages.com"] };
  const sso = options(
    "--host",
    "aws",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com/pool",
    "--client",
    "client-1",
    "--pages",
    "example-pages.com"
  ).answers;
  // One profile: it is taken; its region comes from the profile.
  let r = run(sso, { choices: AWS2.choices });
  expect([r.answers.profile, r.look]).toEqual(["work", true]);
  r = run(r.answers, { ...AWS2, login: { ok: false, why: "expired" } });
  expect([r.answers.region, r.look]).toEqual(["us-west-2", true]);
  expect(run(r.answers, { ...AWS2, login: { ok: false, why: "expired" } }).state).toEqual({ at: "login", why: "expired" });
  // Several profiles, and none named: the user decides.
  expect(run(sso, { choices: [{ id: "default", name: "" }, ...AWS2.choices!] }).state).toEqual({
    at: "stop",
    why: "Several AWS profiles: default, work. Add --profile with one of them.",
  });
  expect(planText(r.answers, seen(AWS2))).toContain(
    "• your organization's sign-in, at AWS ALB in front of Erga (you type its client secret on a page that opens; the load balancer's session lasts 168 hours, and a sign-in is checked again then). When the server runs, its setup page opens in your browser: you sign in with your organization's sign-in, and you become the admin"
  );
  // --email-claim is for AWS SSO (--host aws --sign-in sso) only.
  expect(options("--email-claim", "preferred_username:corp|").answers.emailClaim).toBe("preferred_username:corp|");
  expect(missing({ ...sso, emailClaim: "preferred_username:corp|", pages: "example-pages.com", deploys: "local" })).toEqual([]);
  expect(
    missing(
      options("--host", "aws", "--email-claim", "preferred_username:corp|", "--pages", "example-pages.com", "--deploys", "local").answers
    )
  ).toEqual(["--email-claim is only for --sign-in sso on AWS (--host aws --sign-in sso): leave it out."]);
  // How long the load balancer's session lasts, which is the re-check of a sign-in there: --recheck-hours, in hours.
  expect(options("--recheck-hours", "5").answers.recheckHours).toBe("5");
  for (const bad of ["0", "721", "1.5", "week"])
    expect(options("--recheck-hours", bad).problems).toEqual([`--recheck-hours: "${bad}" isn't a whole number of hours from 1 to 720.`]);
  expect(planText({ ...r.answers, recheckHours: "5" }, seen(AWS2)).join("\n")).toContain("; the load balancer's session lasts 5 hours");
  // Not where the sign-in is Erga's own: an open server on AWS says so.
  expect(
    missing({ ...sso, signIn: "", issuer: "", client: "", given: [], pages: "example-pages.com", recheckHours: "5", deploys: "local" })
  ).toEqual([
    "--recheck-hours is only where a front holds the session (Cloudflare Access: --sign-in sso --team; AWS SSO): leave it out. Elsewhere an admin sets the re-check on the server's Sign-in page.",
  ]);
  // The client's secret is the page's alone: the app step.
  expect(run(r.answers, AWS2).state).toEqual({ at: "app", kind: "oidc" });
  expect(planText(r.answers, seen(AWS2))).toContain("• the documents' pages on example-pages.com");
  expect(planText(r.answers, seen(AWS2))[0]).toBe(
    `I will make Erga at ${HOST}, in your AWS account 444455556666 (profile work, region us-west-2), as one CloudFormation stack:`
  );
  // Without single sign-on, the pages need a separate registrable domain: the app's own zone is refused.
  const cdn = options("--host", "aws", "--profile", "work", "--pages", "example.com").answers;
  expect(run(cdn, AWS2, AWS2).state).toMatchObject({ at: "stop", why: expect.stringContaining("separate registrable domain") });
  const other = { ...cdn, pages: "example-pages.com" };
  expect(run(other, AWS2).state).toEqual({ at: "build" });
});

test("single sign-on with --deploys cloud, on both hosts: the client's secret (an issuer), the build, the deployer, then the setup page", () => {
  const cf = { ...CF, zones: ["example.com", "example-pages.com"] };
  const whole = { deployer: true, bound: true };
  const more = ["--pages", "example-pages.com", "--deploys", "cloud"];
  // Cloudflare Access: no secret of the user's before the build. The deployer is the command's own step; its token is
  // the setup page's, behind Access.
  const access = options("--host", "cloudflare", "--sign-in", "sso", "--team", "acme", "--aud", "f".repeat(64), ...more).answers;
  expect(missing(access)).toEqual([]);
  expect(run(access, cf, cf).state).toEqual({ at: "build" });
  expect(run(access, cf, { ...cf, ...LIVE }).state).toEqual({ at: "deployer", do: "install" });
  expect(run(access, cf, { ...cf, ...LIVE, ...whole }).state).toEqual({ at: "page" });
  expect(run(access, cf, { ...cf, ...LIVE, ...whole, admin: true }).state).toEqual({ at: "done" });
  // An issuer on Cloudflare: the client's secret first, on a page of this machine. Then the same steps.
  const oidc = { authorize: "https://idp.example.com/authorize", token: "https://idp.example.com/token" };
  const issuer = options(
    "--host",
    "cloudflare",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com",
    "--client",
    "c1",
    ...more
  ).answers;
  expect(missing(issuer)).toEqual([]);
  expect(run(issuer, cf, { ...cf, oidc }).state).toEqual({ at: "app", kind: "oidc" });
  expect(run(issuer, cf, { ...cf, oidc, app: true }).state).toEqual({ at: "build" });
  expect(run(issuer, cf, { ...cf, oidc, app: true, ...LIVE }).state).toEqual({ at: "deployer", do: "install" });
  expect(run(issuer, cf, { ...cf, oidc, app: true, ...LIVE, ...whole }).state).toEqual({ at: "page" });
  // The plan says both: the sign-in, and where the deployer's token goes.
  const plan = planText(run(issuer, cf, cf).answers, seen(cf)).join("\n");
  expect(plan).toContain("you sign in with your organization's sign-in, and you become the admin");
  expect(plan).toContain("which you make on Cloudflare and paste on the server: on its setup page");
  // AWS: the gate is in front, and the deployer has no token: the page has the admin's step only.
  const awsZones = { ...AWS, zones: ["example.com", "example-pages.com"] };
  const aws = options(
    "--host",
    "aws",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com",
    "--client",
    "c1",
    "--pages",
    "example-pages.com",
    "--deploys",
    "cloud"
  ).answers;
  expect(missing(aws)).toEqual([]);
  expect(run(aws, awsZones, awsZones, awsZones).state).toEqual({ at: "app", kind: "oidc" });
  expect(run(aws, awsZones, awsZones, { ...awsZones, app: true, ...LIVE }).state).toEqual({ at: "deployer", do: "install" });
  expect(run(aws, awsZones, awsZones, { ...awsZones, app: true, ...LIVE, deployer: true }).state).toEqual({ at: "page" });
});

test("--remote: the user's steps need their terminal; an agent's shell, with none, stops there and never opens a browser", () => {
  const sso = options(
    "--host",
    "aws",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com/pool",
    "--client",
    "c",
    "--profile",
    "work"
  );
  const a = { ...sso.answers, region: "us-west-2", remote: true };
  expect(sso.problems).toEqual([]);
  expect(options("--remote").problems).toEqual([]);
  // No terminal: the login, the client secret and the setup page's link each stop the command.
  expect(run(a, { ...AWS, login: { ok: false, why: "expired" } }).state).toEqual({ at: "terminal" });
  expect(run(a, AWS).state).toEqual({ at: "terminal" });
  expect(run(a, { ...AWS, ...LIVE, app: true }).state).toEqual({ at: "terminal" });
  // The build needs no user: it goes on without a terminal.
  expect(run(a, { ...AWS, app: true }).state).toEqual({ at: "build" });
  // In the user's own terminal: the same steps as at the computer.
  expect(run(a, { ...AWS, terminal: true }).state).toEqual({ at: "app", kind: "oidc" });
  expect(run(a, { ...AWS, ...LIVE, app: true, terminal: true }).state).toEqual({ at: "page" });
  expect(run({ ...a, remote: false }, AWS).state).toEqual({ at: "app", kind: "oidc" });
  expect(planText(a, seen(AWS))).toContain(
    "• your organization's sign-in, at AWS ALB in front of Erga (you type its client secret in your terminal; the load balancer's session lasts 168 hours, and a sign-in is checked again then). When the server runs, its setup page opens from a link on your terminal: you sign in with your organization's sign-in, and you become the admin"
  );
  // The terminal is /dev/tty, the user's own: never stdin, stdout or stderr. None (an agent's shell): null.
  const asked: string[] = [];
  expect(openTerminal((path) => (asked.push(path), 7))).toBe(7);
  expect(
    openTerminal(() => {
      throw Object.assign(new Error("Device not configured"), { code: "ENXIO" });
    })
  ).toBeNull();
  expect(asked).toEqual(["/dev/tty"]);
});

test("--repo and --branch: the instance's entry tracks them, and the plan says so", () => {
  const forked = readOptions(HOST, ["--host", "cloudflare", "--repo", "example.com/team/erga", "--branch", "stable"]);
  const a = { ...forked.answers, account: ADA };
  expect(setupEntry(a, { zones: ["example.com"], subdomain: "ada" })).toMatchObject({ repo: "example.com/team/erga", branch: "stable" });
  expect(planText(a, seen(CF))).toContain("• it tracks stable of example.com/team/erga: a deploy gives it that branch's newest commit");
});

test("an instance's names come from its entry, or from its address; its entry from the answers alone", () => {
  expect(namesOf(HOST)).toEqual({
    worker: "erga-example-com",
    database: "erga-example-com",
    bucket: "erga-example-com-files",
  });
  expect(namesOf("erga.dev", { worker: "erga", database: "erga" })).toEqual({
    worker: "erga",
    database: "erga",
    bucket: "erga-files",
  });
  const answers = { ...noAnswers(HOST), where: "cloudflare" as const, account: ADA, pages: "example-pages.com" };
  expect(setupEntry(answers, { zones: ["example.com", "example-pages.com"], subdomain: null, github: "Iv1.ada" })).toEqual({
    host: HOST,
    repo: "github.com/koomen/erga",
    branch: "main",
    account: ADA,
    worker: "erga-example-com",
    database: "erga-example-com",
    app: { kind: "domain", zoneName: "example.com", hostname: HOST },
    pages: { kind: "zone", zoneName: "example-pages.com" },
    vars: {
      GITHUB_CLIENT_ID: "Iv1.ada",
      SERVER_DEFAULTS: '{"public_sharing":true,"delete_docs_after_hours":null}',
    },
  });
});

test("a run again with other sign-in answers writes the entry again and deploys, before the setup page", () => {
  const CF2 = { ...CF, zones: ["example.com", "example-pages.com"] };
  const a = options(
    "--host",
    "cloudflare",
    "--sign-in",
    "sso",
    "--team",
    "acme",
    "--aud",
    "f".repeat(64),
    "--pages",
    "example-pages.com",
    "--deploys",
    "local"
  ).answers;
  const other = { ...a, aud: "e".repeat(64) };
  const built = { ...CF2, ...LIVE };
  // The first build wrote the entry for one Access application.
  const vars = varsOf(a, undefined);
  expect(run(a, CF2, { ...built, vars }).state).toEqual({ at: "page" });
  // The user runs setup again with another application's tag: the server's setting changes, so setup deploys again.
  expect(run(other, CF2, { ...built, vars }).state).toEqual({ at: "update", vars: ["SSO"] });
  expect(run(other, CF2, { ...built, vars: varsOf(other, undefined) }).state).toEqual({ at: "page" });
  // Other settings of the entry are not the answers'. A registered instance is what its entry says (bun erga deploy).
  expect(run(a, CF2, { ...built, vars: { ...vars, OTHER: "x" } }).state).toEqual({ at: "page" });
  // With an admin too: no answer is ignored. The setting changes, and the accounts and the documents stay.
  expect(run(other, CF2, { ...built, vars, admin: true }).state).toEqual({ at: "move", vars: ["SSO"], pages: null });
  // On AWS SSO (ALB): once AlbArn is known, changing client updates SSO; before AlbArn exists, no SSO var diff.
  const aws = {
    ...options("--host", "aws", "--sign-in", "sso", "--issuer", "https://idp.example.com/pool", "--client", "c", "--profile", "work")
      .answers,
    region: "us-west-2",
  };
  const albArn = "arn:aws:elasticloadbalancing:us-west-2:444455556666:loadbalancer/app/erga/0123456789abcdef";
  const stack = { ...AWS, ...LIVE, app: true, stack: { status: "CREATE_COMPLETE", outputs: { AlbArn: albArn }, resources: [] } };
  expect(run({ ...aws, client: "c2" }, { ...stack, vars: varsOf(aws, undefined, null, albArn) }).state).toEqual({
    at: "update",
    vars: ["SSO"],
  });
});

/**
 * Runs of `bun erga setup` for HOST on AWS, one after the other, in one process with a pretend AWS in place of the AWS
 * CLI (tests/helpers/aws-setup.ts): the account has one instance that runs, with an admin. Each run: its lines, its
 * AWS calls (each call's first line), and the templates in .erga/aws after it.
 */
async function awsSetups(...runs: string[][]): Promise<{ out: string[]; calls: string[]; files: string[] }[]> {
  const tmp = mkdtempSync(join(tmpdir(), "erga-aws-"));
  try {
    // The command's .erga folder is beside its clone's .git (deploy/cli/config.ts, ergaDir): a new clone, so a folder of its own.
    Bun.spawnSync(["git", "init", "-q", tmp]);
    // No SSH_CONNECTION: over SSH the command takes --remote by itself.
    const env = { ...process.env, GIT_DIR: join(tmp, ".git"), SSH_CONNECTION: undefined };
    const all = runs.map((more) => [HOST, "--host", "aws", "--pages", "example-pages.com", ...more]);
    const p = Bun.spawn([process.execPath, AWS_SETUP, JSON.stringify(all)], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    // A run that failed says why in its lines. Build-time CloudFront Function headroom warnings on stderr are expected.
    const unexpectedErr = err
      .split("\n")
      .filter((l) => l && !l.startsWith("WARN  CloudFront Function "))
      .join("\n");
    expect([code, unexpectedErr, code ? out : ""]).toEqual([0, "", ""]);
    const ran: { out: string[]; calls: string[]; files: string[] }[] = [];
    let lines: string[] = [];
    for (const line of out.split("\n")) {
      if (!line.startsWith(MARK)) lines.push(line);
      else {
        ran.push({ out: lines.join("\n").trim().split("\n"), ...JSON.parse(line.slice(MARK.length)) });
        lines = [];
      }
    }
    // (A run "set-auto <mode>" is the helper's own: no run of the command.)
    expect(ran.length).toBe(runs.filter((r) => r[0] != "set-auto").length);
    return ran;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("AWS: done setup updates stacks; dry run inspects and deletes real change sets", async () => {
  const [dry, real] = await awsSetups(["--deploys", "local", "--dry-run"], ["--deploys", "local"]);
  const changeSets = (calls: string[]) =>
    calls.flatMap((c) => {
      const m = /^cloudformation (\S+-change-set) --stack-name (\S+)(?:.* --change-set-type (\S+))?/.exec(c);
      return m ? [m.slice(1).filter(Boolean).join(" ")] : [];
    });

  expect(dry.out[0]).toBe(`PASS  ${HOST} runs already, with an admin.`);
  expect(dry.out.some((l) => /^PLAN {2}Audit bundle: .*erga-example-com-audit \(sha256:[0-9a-f]{64}\)$/.test(l))).toBe(true);
  expect(dry.out).toContain("PLAN    no change");
  expect(dry.out).toContain("PLAN    Modify  Nat (AWS::EC2::Instance)");
  expect(dry.out.at(-1)).toStartWith("DRY RUN  Nothing is made.");
  expect(dry.files).toEqual(["erga-example-com-audit", "erga-example-com-certs.json", "erga-example-com.json"]);
  expect(changeSets(dry.calls)).toEqual([
    "create-change-set erga-example-com-certs UPDATE",
    "describe-change-set erga-example-com-certs",
    "delete-change-set erga-example-com-certs",
    "create-change-set erga-example-com UPDATE",
    "describe-change-set erga-example-com",
    "delete-change-set erga-example-com",
  ]);

  // The run: a change set for each stack, shown; AWS applies the one that has a change.
  expect(real.out).toContain("    no change");
  expect(real.out).toContain("    Modify  Nat (AWS::EC2::Instance)");
  expect(real.out.some((l) => /Audit bundle: .*erga-example-com-audit \(sha256:[0-9a-f]{64}\)/.test(l))).toBe(true);
  expect(real.out.at(-1)).toStartWith(`DONE  Tell the user: Erga is live at https://${HOST}`);
  expect(changeSets(real.calls)).toEqual([
    "create-change-set erga-example-com-certs UPDATE",
    "describe-change-set erga-example-com-certs",
    "delete-change-set erga-example-com-certs",
    "create-change-set erga-example-com UPDATE",
    "describe-change-set erga-example-com",
    "execute-change-set erga-example-com",
  ]);
});

test("AWS: --deploys cloud installs the deployer's stack and code and turns auto-deploy on; again, it updates them; local removes it", async () => {
  const [dry, cloud, again, plan, dryLocal, local, localAgain, kept, chosen] = (
    await awsSetups(
      ["--deploys", "cloud", "--dry-run"],
      ["--deploys", "cloud"],
      ["--deploys", "cloud"],
      ["--deploys", "cloud", "--dry-run"],
      ["--deploys", "local", "--dry-run"],
      ["--deploys", "local"],
      ["--deploys", "local"],
      ["set-auto", "commits"],
      ["--deploys", "cloud"],
      ["--deploys", "cloud", "--auto-deploy", "off"]
    )
  ).map((run) => ({
    ...run,
    // Each call that made or changed something.
    calls: run.calls.flatMap((c) => {
      const stack = /^cloudformation (create-change-set|execute-change-set|delete-stack) --stack-name (\S+)/.exec(c);
      if (stack) return [`${stack[1]} ${stack[2]}`];
      if (c.startsWith("lambda update-function-code")) return ["update-function-code erga-example-com-deployer"];
      return c.startsWith("auto-deploy ") ? [c] : [];
    }),
  }));
  const DEPLOYER = "erga-example-com-deployer";
  const stacks = ["create-change-set erga-example-com-certs", "create-change-set erga-example-com", "execute-change-set erga-example-com"];
  const install = [`create-change-set ${DEPLOYER}`, `execute-change-set ${DEPLOYER}`, `update-function-code ${DEPLOYER}`];

  // The dry run says what the run will make, and makes nothing.
  expect(dry.out.filter((l) => l.startsWith("PLAN"))).toEqual([
    `PLAN  ${HOST} runs. I will install its deployer, as the stack ${DEPLOYER}:`,
    `PLAN  • a deployer (the Lambda function ${DEPLOYER}, in a stack of its own) in your AWS account: it deploys by itself what the server's auto-deploy mode says. I do not change that mode (a server with no mode yet gets releases: each new release); --auto-deploy off|releases|commits sets another. It holds no token: its role may only put a release in the instance's bucket, and run the instance's fixed script on its machine`,
    "PLAN  The stack's resources (7): Document (AWS::SSM::Document), Log (AWS::Logs::LogGroup), Role (AWS::IAM::Role), Deployer (AWS::Lambda::Function), Once (AWS::Lambda::EventInvokeConfig), Schedule (AWS::Events::Rule), Start (AWS::Lambda::Permission)",
  ]);
  expect(dry.out.at(-1)).toStartWith("DRY RUN  Nothing is made.");
  expect(dry.calls).toEqual([]);

  // The run: auto-deploy first (the instance has no mode yet: releases), before a deployer looks; then the deployer's
  // stack (its change set shows), then its code. No step of the user's.
  expect(cloud.out).toContain("    Add     Role (AWS::IAM::Role)");
  expect(cloud.out).toContain(
    `PASS  The deployer of ${HOST} is installed: it deploys each new tagged release (vX.Y.Z) of the repository by itself.`
  );
  expect(cloud.out.some((l) => l.startsWith("WAIT"))).toBe(false);
  expect(cloud.out.at(-1)).toContain(
    "its deployer, in their own account, deploys each new tagged release (vX.Y.Z) of the repository by itself"
  );
  // Releases mode takes the repository's newest tag as it is: the last lines say what that means for the tags.
  expect(cloud.out.at(-1)).toContain("protect the tags v* with a GitHub ruleset, so that only the user makes one.");
  expect(cloud.out.at(-1)).toContain("A fork that copies its upstream's tags deploys the upstream's release.");
  // (Then the instance is done: its own stacks follow the code, as in each run. The deployer is not installed twice.)
  expect(cloud.calls).toEqual(["auto-deploy releases", ...install, ...stacks]);
  expect(cloud.files).toEqual(
    ["erga-example-com-audit", "erga-example-com-certs.json", `${DEPLOYER}.json`, "erga-example-com.json"].sort()
  );

  // A run again with the same answer: the deployer's stack and code follow this code. The switch is not touched:
  // an admin may have turned auto-deploy off.
  expect(again.calls).toEqual([...stacks, ...install]);
  expect(again.out.at(-1)).toContain("deploys that branch by itself, as the server's auto-deploy mode says");
  expect(plan.out).toContain(
    "PLAN  Its deployer changes to this code's too: its stack, and the function's code. Auto-deploy stays as it is."
  );
  expect(plan.calls).toEqual(["create-change-set erga-example-com-certs", "create-change-set erga-example-com"]);

  // The other answer: the dry run says that the stack goes; the run deletes it; then nothing is left to remove.
  expect(dryLocal.out.filter((l) => l.startsWith("PLAN"))).toEqual([
    `PLAN  ${HOST} runs. I will remove its deployer (the stack ${DEPLOYER}: the Lambda function, its role, its schedule and the instance's document):`,
    `PLAN  • no deployer: no credential stays in the cloud, and you deploy each new release with bun erga deploy ${HOST}`,
  ]);
  expect(dryLocal.calls).toEqual([]);
  expect(local.out).toContain(`PASS  The deployer of ${HOST} is removed, with its role: no credential stays in the cloud.`);
  expect(local.out.at(-1)).toContain(`bun erga deploy ${HOST} gives it that branch's newest commit`);
  expect(local.calls).toEqual([`delete-stack ${DEPLOYER}`, ...stacks]);
  expect(localAgain.calls).toEqual(stacks);

  // An instance that has a mode (a person set it, or a machine's auto-deploy reads it) keeps it: setup writes none.
  expect(kept.out).toContain(`PASS  The deployer of ${HOST} is installed: it deploys each new commit of main by itself.`);
  expect(kept.calls).toEqual([...install, ...stacks]);
  // Only the user's choice changes it.
  expect(chosen.out).toContain(
    `PASS  Auto-deploy of ${HOST} is set, as the user chose: its deployer deploys only when an admin asks, on the server's Deploy page (auto-deploy is off).`
  );
  expect(chosen.calls).toEqual([...stacks, ...install, "auto-deploy off"]);
});

test("setup --agents off|bridge|oauth validates values, defaults off on AWS SSO, writes EXTERNAL_AGENTS when given, and preserves it on re-runs", () => {
  expect(parseAnswer("agents", "off")).toEqual({ value: "off" });
  expect(parseAnswer("agents", "BRIDGE")).toEqual({ value: "bridge" });
  expect(parseAnswer("agents", "oauth")).toEqual({ value: "oauth" });
  expect(parseAnswer("agents", "other")).toEqual({ problem: "agents is off, bridge, or oauth." });

  const awsSso = options("--host", "aws", "--sign-in", "sso", "--issuer", "https://idp.example.com", "--client", "c1").answers;
  expect(agentsOf(awsSso)).toBe("off");
  expect(agentsOf({ ...awsSso, agents: "off" })).toBe("off");
  expect(agentsOf(options("--host", "cloudflare").answers)).toBe("oauth");

  const withOff = options("--host", "cloudflare", "--deploys", "local", "--agents", "off").answers;
  expect(varsOf(withOff, undefined).EXTERNAL_AGENTS).toBe("off");
  expect(planText(withOff, seen(CF)).join("\n")).toContain("• external agents: off");

  // Re-running setup on an existing admin instance without --agents preserves EXTERNAL_AGENTS from the entry.
  const base = options("--host", "cloudflare", "--deploys", "local").answers;
  const existing = { ...CF, admin: true, vars: { ...varsOf(base, undefined), EXTERNAL_AGENTS: "bridge" }, pages: "shared" };
  expect(step(base, seen(existing)).answers.agents).toBe("bridge");
});
