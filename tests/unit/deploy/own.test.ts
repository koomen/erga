// bun erga setup: the options (deploy/own/cli.ts, readOptions), the flow (flow.ts), the answers and what follows from
// them (plan.ts), and the user's terminal (browser.ts). The flow is pure: each test gives it the
// answers and what the command saw, as the command does.
import { expect, test } from "bun:test";
import { openTerminal } from "../../../deploy/own/browser";
import { readOptions } from "../../../deploy/own/cli";
import { checksOf, deploysText, missing, nothingSeen, planText, type Seen, step } from "../../../deploy/own/flow";
import {
  agentsOf,
  type Answers,
  movedEntry,
  namesOf,
  noAnswers,
  parseAnswer,
  setupEntry,
  ssoSetting,
  varsOf,
} from "../../../deploy/own/plan";

const HOST = "erga.example.com";
const ADA = "a".repeat(32);
/** A Cloudflare login with one account that holds example.com. */
const CF: Partial<Seen> = { login: { ok: true }, choices: [{ id: ADA, name: "Ada Lovelace" }], zones: ["example.com"], account: ADA };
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
    "--host: where is cloudflare (AWS uses Terraform: deploy/hosts/aws/terraform/).",
    "--colour isn't an option of bun erga setup.",
  ]);
  expect(options("--host", "aws").problems[0]).toContain("deploy/hosts/aws/terraform/");
  expect(options("remove", "--yes").rest).toEqual(["remove"]);
  expect(parseAnswer("team", "Acme.cloudflareaccess.com")).toEqual({ value: "acme" });
  expect(parseAnswer("issuer", "https://idp.example.com/pool/")).toEqual({ value: "https://idp.example.com/pool" });
  for (const [key, bad] of [
    ["issuer", "http://idp.example.com"],
    ["aud", "short"],
    ["host", "erga"],
  ] as const)
    expect("problem" in parseAnswer(key, bad)).toBe(true);
});

test("the command says each option it still needs, before it looks at anything", () => {
  expect(missing(noAnswers(HOST))).toEqual(["--host cloudflare: where Erga runs (AWS uses Terraform: deploy/hosts/aws/terraform/)."]);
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

test("sibling document hosts need explicit consent and an active wildcard certificate in their zone", () => {
  const pages = "pages.example.com";
  const args = ["--host", "cloudflare", "--pages", pages, "--deploys", "local"];
  const flag = "--allow-same-site-pages";
  const { answers, problems } = options(...args, flag);
  expect(problems).toEqual([]);
  const ready = { ...CF, pagesCertificate: "active" };
  expect(run(options(...args).answers, CF, ready).state).toMatchObject({ at: "stop", why: expect.stringContaining(flag) });
  for (const pagesCertificate of [null, "pending_validation"]) {
    expect(run(answers, CF, { ...CF, pagesCertificate }).state).toMatchObject({
      at: "stop",
      why: expect.stringContaining("*.pages.example.com"),
    });
  }
  const a = run(answers, CF, ready).answers;
  expect(checksOf(a, seen(ready))).toContain("Active TLS certificate for *.pages.example.com");
  expect(planText(a, seen(ready)).join(" ")).toContain("Wildcard TLS coverage may cost extra");
  const entry = setupEntry(a, { zones: ready.zones! });
  expect(entry.pages).toEqual({ kind: "zone", zoneName: "example.com", domain: pages });
  // Retrying a move after the entry was written must keep the parent DNS zone.
  expect(movedEntry(entry, a, { vars: [], pages }).pages).toEqual(entry.pages);
  for (const other of [HOST, "example.com", "child." + HOST, "pages.elsewhere.com", "deep.pages.example.com"]) {
    expect(run({ ...answers, pages: other }, CF, ready).state.at).toBe("stop");
  }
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
    why: expect.stringContaining("--allow-same-site-pages"),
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
  expect(setupEntry(run(sso, CF2).answers, { zones: CF2.zones }).pages).toEqual({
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
  // No single sign-on: no such setting.
  expect(ssoSetting(a)).toBeNull();
  expect(options("--sign-in-days", "5").answers.signInDays).toBe("5");
  for (const bad of ["0", "31", "1.5", "week"])
    expect(options("--sign-in-days", bad).problems).toEqual([`--sign-in-days: "${bad}" isn't a whole number of days from 1 to 30.`]);
  expect(missing({ ...a, pages: "example-pages.com", signInDays: "5", deploys: "local" })).toEqual([
    "--sign-in-days is only where Cloudflare Access holds the session (--sign-in sso --team): leave it out. Elsewhere an admin sets how long a sign-in lasts on the server's Sign-in page.",
  ]);
});

test("single sign-on with --deploys cloud: the client's secret (an issuer), the build, the deployer, then the setup page", () => {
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
});

test("--remote: the user's steps need their terminal; an agent's shell, with none, stops there and never opens a browser", () => {
  const cf = { ...CF, zones: ["example.com", "example-pages.com"] };
  const oidc = { authorize: "https://idp.example.com/authorize", token: "https://idp.example.com/token" };
  const sso = options(
    "--host",
    "cloudflare",
    "--sign-in",
    "sso",
    "--issuer",
    "https://idp.example.com/pool",
    "--client",
    "c",
    "--pages",
    "example-pages.com",
    "--deploys",
    "local"
  );
  const a = { ...sso.answers, account: ADA, remote: true };
  expect(sso.problems).toEqual([]);
  expect(options("--remote").problems).toEqual([]);
  // No terminal: the login, the client secret and the setup page's link each stop the command.
  expect(run(a, { ...cf, login: { ok: false, why: "expired" } }).state).toEqual({ at: "terminal" });
  expect(run(a, { ...cf, oidc }).state).toEqual({ at: "terminal" });
  expect(run(a, { ...cf, oidc, ...LIVE, app: true }).state).toEqual({ at: "terminal" });
  // The build needs no user: it goes on without a terminal.
  expect(run(a, { ...cf, oidc, app: true }).state).toEqual({ at: "build" });
  // In the user's own terminal: the same steps as at the computer.
  expect(run(a, { ...cf, oidc, terminal: true }).state).toEqual({ at: "app", kind: "oidc" });
  expect(run(a, { ...cf, oidc, ...LIVE, app: true, terminal: true }).state).toEqual({ at: "page" });
  expect(run({ ...a, remote: false }, { ...cf, oidc }).state).toEqual({ at: "app", kind: "oidc" });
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
  expect(setupEntry(a, { zones: ["example.com"] })).toMatchObject({ repo: "example.com/team/erga", branch: "stable" });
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
  expect(setupEntry(answers, { zones: ["example.com", "example-pages.com"], github: "Iv1.ada" })).toEqual({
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
});

test("setup --agents off|bridge|oauth validates values, writes EXTERNAL_AGENTS when given, and preserves it on re-runs", () => {
  expect(parseAnswer("agents", "off")).toEqual({ value: "off" });
  expect(parseAnswer("agents", "BRIDGE")).toEqual({ value: "bridge" });
  expect(parseAnswer("agents", "oauth")).toEqual({ value: "oauth" });
  expect(parseAnswer("agents", "other")).toEqual({ problem: "agents is off, bridge, or oauth." });

  expect(agentsOf(options("--host", "cloudflare").answers)).toBe("oauth");

  const withOff = options("--host", "cloudflare", "--deploys", "local", "--agents", "off").answers;
  expect(varsOf(withOff, undefined).EXTERNAL_AGENTS).toBe("off");
  expect(planText(withOff, seen(CF)).join("\n")).toContain("• external agents: off");

  // Re-running setup on an existing admin instance without --agents preserves EXTERNAL_AGENTS from the entry.
  const base = options("--host", "cloudflare", "--deploys", "local").answers;
  const existing = { ...CF, admin: true, vars: { ...varsOf(base, undefined), EXTERNAL_AGENTS: "bridge" }, pages: "shared" };
  expect(step(base, seen(existing)).answers.agents).toBe("bridge");
});
