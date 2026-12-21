// A new Erga instance, set up by a user with their coding agent: `bun erga setup <host>` (deploy/cli/main.ts). The
// agent asks the user every question first (README.md, Setup), then runs this command with each answer as an option:
// first with --dry-run (the checks and the plan; nothing is made), then, after the user's yes, without it. The
// command does all the work in the account, in one run: it signs in, builds and deploys the server, and installs its
// deployer. Then it opens the new server's setup page in the user's browser (/setup, server/identity/setup.ts), with a
// link that works one time, and ends: it waits for nothing. The user finishes on the page: GitHub or Google sign-in,
// the deployer's token, and their own sign-in, which makes them the admin. The agent never makes a token, and never
// sees a secret or the link. The command never has the deployer's token either: the server hands it to the deployer.
//
//   bun erga setup <host> --host cloudflare --deploys cloud|local [<options>] [--dry-run]
//   bun erga setup <host> [--dry-run]         an AWS instance: Terraform makes it (deploy/hosts/aws/terraform/), and bun
//                                             erga register --terraform its entry. Setup has one step there, the last:
//                                             it opens the setup page, where the user becomes the first admin.
//                                             It takes --dry-run and --remote only.
//       --repo <repo>          the repository that the instance tracks (default: github.com/koomen/erga)
//       --branch <branch>      the branch of it that the instance tracks (default: main): its first deploy, and each
//                              deploy after, takes that branch's head. bun erga track <host> changes both later.
//       --account <name|id>    Cloudflare: the account, when two hold the domain
//       --pages <domain>       a separate domain for documents (recommended). Each document gets its own subdomain.
//       --allow-same-site-pages
//                              Allow sibling hosts such as erga.example.com and pages.example.com. Document scripts
//                              lose a layer of isolation. Explain the risk and get the user's explicit agreement first.
//                              Requires an active wildcard certificate for *.pages.example.com.
//       --deploys cloud|local  who deploys each new release. cloud: a deployer Worker in the user's account, installed
//                              with no token (the user makes its token for the instance's Worker and the deployer's and
//                              pastes it on the server). local: the user, with bun erga deploy; no credential in the
//                              cloud. A run again with the other answer installs the deployer, or removes it.
//       --auto-deploy <mode>   with --deploys cloud: what the deployer deploys by itself: off, releases (each
//                              tagged release) or commits (each commit). Without it, an instance that runs keeps the
//                              mode that it has, and a new one gets releases. Setup changes no mode by itself.
//       --sign-in sso          the organization's single sign-on, at Erga's gate (gate/), in the place of GitHub
//                              and Google sign-in:
//         --team <name> --aud <tag>        Cloudflare Access is in front of the address, and Erga takes only a request
//                                          with its proof for that application
//         --issuer <URL> --client <ID>     in place of Access: the organization's own sign-in (OpenID Connect). The
//                                          user types the client's secret
//         --logout-param <name>            with --issuer: query parameter for the return URL on end_session_endpoint
//                                          (default: post_logout_redirect_uri; e.g. logout_uri)
//         --sign-in-days <days>            with --team: how long a sign-in lasts at Cloudflare Access, for browsers
//                                          and for agents, from 1 to 30 (default: the application's own)
//       --agents off|bridge|oauth        external agents: off, bridge (local OAuth, hosted connectors off), or oauth
//                                        (full MCP OAuth, default).
//       --oauth-redirect <uri>           extra allowed OAuth redirect URI for an external agent service (repeatable)
//       --trusted-redirect <uri>         deploy-trusted OAuth redirect URI for silent documents-only connect (repeatable; must also be allowed)
//       --embedded-agent builtin|service sidebar pane agent: builtin (default) or an external agent service
//         --agent-service-kind <kind>    with --embedded-agent service: protocol adapter (default: quartermaster)
//         --agent-service-url <origin>   with --embedded-agent service: base origin of the external agent service
//         --agent-service-name <name>    with --embedded-agent service: display name in the sidebar pane
//         --agent-service-logo <url>     with --embedded-agent service: https:// or data:image/... button logo
//       --keep <username>=<address>      with --sign-in sso, for an instance that has accounts already (it can repeat):
//                                        the person with that address at the organization's sign-in keeps that account,
//                                        with its documents
//       --no-tests             the build runs no tests
//       --remote               the user is at another computer (on by itself over SSH): no browser opens here. The
//                              setup page's link shows on the user's terminal, and they open it in their own browser.
//   bun erga setup <host> remove --yes       deletes the Cloudflare server: its Workers, database, bucket and the pages' DNS record
//
// No option is ignored: the command applies each one, or it stops and says why, before it makes anything. An option
// that isn't one, an option two times, and an option that does nothing with the other answers all stop it.
//
// An instance that has an admin already keeps its accounts and its documents. There a left-out option changes
// nothing, and a given one applies: --sign-in sso (with its options) moves it to the organization's single sign-on,
// and --pages <domain> moves the documents' pages from the shared workers.dev address to that domain (the move makes
// the domain's wildcard DNS record and the Worker's route there; the Worker of the old address goes when a page
// answers on the domain). A run again makes a record or a route that the pages' domain lacks. With single sign-on a person is known by their email address there, so each account keeps
// its person by an address: --keep <username>=<address>; an account whose sign-in before verified one address
// (Google's, or the server's extra OIDC issuer's) keeps it by that one. GitHub's sign-in gives no address: the move
// stops until an admin's account has one. The dry run says each change, and which accounts have no address yet.
//
// Each run ends in one of these lines: DRY RUN (the plan), DONE, WAIT (the user's step is still open: run the same
// command again) or FAIL (what is wrong, and what to do). A run again goes on from where the last one stopped. In a
// clone with no entry for an Erga that runs at the address (another clone set it up), the run first takes it over: it
// writes the entry, as bun erga register does, and goes on from where that instance is.
//
// Trap: nothing here prints a secret, or the setup page's link: the agent reads this command's output, and whoever
// opens the link can become the server's admin. The link goes to the browser only, or with --remote to the user's
// terminal (/dev/tty), never to stdout.

import { closeSync, readFileSync } from "node:fs";
import { setupUrl } from "../../server/identity/setup-link";
import { DEFAULT_REPO, entryOf, isAws, originOf, readConfig, repoName } from "../cli/config";
import type { AutoMode } from "../deployer/tags";
import { fail, pass, ROOT, say } from "../root";
import { askSecret, oidcSecret, openBrowser, openTerminal, tellUser } from "./browser";
import { addressOf, cloudflare, type Connection, entryFacts, observe } from "./facts";
import {
  adoptedEntry,
  adoptEntry,
  autoOnCloudflare,
  firstDeploy,
  makePagesAddress,
  moveDeploy,
  queryOf,
  setDeployer,
  writeKeeps,
} from "./first";
import {
  OPTION_NAMES,
  accountName,
  autoText,
  checksOf,
  deployerOf,
  deploysText,
  keepsOf,
  missing,
  moveText,
  planText,
  type Seen,
  type State,
  step,
} from "./flow";
import {
  type Answers,
  type Keep,
  noAnswers,
  pagesWarning,
  parseAnswer,
  parseKeep,
  parseRedirectUri,
  siblingPages,
  sso,
  type TextAnswer,
} from "./plan";
import { DIR, loadSecrets, namesAt, putSecret, saveSecrets, SSO_SECRET } from "./store";

/** How long one run waits for the user: under the ten minutes that an agent's command may take. */
const WAIT_MS = 8 * 60_000;

/** The options that are answers, by the answer's key: each answer's option, as the user types it (flow.ts, OPTION_NAMES). */
const OPTIONS = Object.fromEntries(
  Object.entries(OPTION_NAMES).flatMap(([key, option]) => (option.startsWith("--") ? [[option, key as TextAnswer]] : []))
) as Record<string, TextAnswer>;
const FLAGS = ["--allow-same-site-pages", "--dry-run", "--no-tests", "--yes", "--remote"];

interface Run {
  dryRun: boolean;
  noTests: boolean;
  /** The command again, for the lines that say to run it. */
  again: string;
  /** What the run's last line says too: a step adds to it what the user must not miss. */
  last: string[];
  /** The instance's auto-deploy mode, when a step of this run set it or read it. */
  auto?: AutoMode;
  /** A step of this run deployed a commit whose tests are the gate (the build, the move): --no-tests applied there. */
  deployed?: boolean;
}

/** The command for a run that makes the instance: a dry run's own, without --dry-run. */
const real = (o: Run) => o.again.replace(/ --dry-run\b/, "");

/** Observes, and folds what was seen in, until the code finds nothing more to fill. */
async function look(a: Answers): Promise<{ answers: Answers; seen: Seen; state: State }> {
  for (;;) {
    const seen = { ...(await observe(a)), terminal: a.remote && hasTerminal() };
    const r = step(a, seen);
    a = r.answers;
    if (!r.look) return { answers: a, seen, state: r.state };
  }
}

const hasTerminal = () => {
  const tty = openTerminal();
  if (tty != null) closeSync(tty);
  return tty != null;
};

/** Keeps the client secret of the organization's sign-in in .erga/secrets.json, for the first deploy on Cloudflare. */
const putClientSecret = async (a: Answers, secret: string) => putSecret(a.host, SSO_SECRET, secret);

/** --remote: the user types the client secret in their terminal. "": done; else a failure. */
async function oidcInTerminal(a: Answers): Promise<string> {
  for (;;) {
    const secret = askSecret(`The client secret of Erga's client ${a.client} at ${a.issuer} (it does not show as you type):`);
    if (secret == null) return "The prompt in the terminal ended.";
    if (!secret) continue;
    await putClientSecret(a, secret);
    return "";
  }
}

/** The Cloudflare API and the servers, or a FAIL. */
const connect = async (): Promise<Connection> => {
  const c = await cloudflare();
  return "why" in c ? fail(c.why, "bunx cf auth login") : c;
};

/** Cloudflare login, which the user finishes in the browser. --remote: its link shows on their terminal. */
function login(a: Answers) {
  const tty = a.remote ? openTerminal() : null;
  const out = tty ?? "inherit";
  const where = a.remote ? "Its link shows on the user's terminal" : "A tab opens";
  try {
    say(`WAIT  ${where}: Cloudflare. The user signs in there, then clicks Allow. (bunx cf auth login)`);
    Bun.spawnSync(["bunx", "cf", "auth", "login"], { cwd: ROOT, stdio: ["ignore", out, out], timeout: WAIT_MS });
  } finally {
    if (tty != null) closeSync(tty);
  }
}

/** The build: the first deploy with its secrets and first rows. The next look sees its health and its sign-in settings. */
async function build(a: Answers, seen: Seen, o: Run) {
  o.deployed = true;
  const print = (line: string) => say(`  ${line.slice(0, 200)}`);
  const github = seen.github || undefined;
  const started = Date.now();
  try {
    const c = await connect();
    await firstDeploy({ dir: DIR, answers: a, seen, github, net: c.net, token: c.token, noTests: o.noTests, print });
    pass(`Deployed ${a.host} in ${Math.round((Date.now() - started) / 1000)} s.`);
  } catch (e) {
    fail(
      (e as Error).message,
      `Fix what it names (the user decides anything about the account), then: ${o.again}. Every step is safe to run again.`
    );
  }
}

/** The secret that seals the setup page's link: only the machine that set the instance up holds it. */
const linkSecret = (host: string, o: Run): string =>
  loadSecrets(DIR)[host]?.SESSION_SECRET ||
  fail(
    `This machine does not hold the SESSION_SECRET of ${host} (.erga/secrets.json), so it can't make the setup page's link.`,
    `Run the command on the machine that set ${host} up: ${o.again}`
  );

/**
 * The page step: the command opens the new server's setup page in the user's browser, with a link that works one time
 * (server/identity/setup.ts). The user finishes there, and the command waits for nothing.
 */
async function page(a: Pick<Answers, "host" | "remote">, o: Run) {
  const to = await setupUrl(a.host, linkSecret(a.host, o));
  if (a.remote) tellUser(`Open this link in your browser. It works one time, for 30 minutes; never give it to your agent.\n${to}`);
  else openBrowser(to);
  pass(
    a.remote
      ? `The user's terminal shows the link to the setup page of ${a.host}. The user opens it in their browser.`
      : `The command opened the setup page of ${a.host} in the user's browser.`
  );
}

/** Cloudflare: the instance's deployer, installed with no token, or removed (first.ts, setDeployer). */
async function deployerOnCloudflare(a: Answers, seen: Seen, o: Run, to: "install" | "remove", worker: string) {
  const c = await connect();
  return setDeployer({
    dir: DIR,
    host: a.host,
    target: { account: a.account, worker },
    to,
    auto: a.auto || undefined,
    commit: seen.live?.version ?? undefined,
    command: `bun erga setup ${a.host}`,
    ...c,
    print: (line) => say(`  ${line.slice(0, 200)}`),
  }).catch((e: Error) => fail(e.message, `Fix what it names, then: ${o.again}. Every step is safe to run again.`));
}

/** The server's page where the user pastes the deployer's token. */
const tokenPage = (a: Answers, seen: Seen) => (seen.admin ? `https://${a.host}/admin/deploy` : "its setup page");

/** Prints what the dry run found: the checks, and the plan. */
function printPlan(a: Answers, seen: Seen, resources: string[]) {
  for (const c of checksOf(a, seen)) pass(c);
  for (const l of planText(a, seen)) say(`PLAN  ${l}`);
  if (resources.length) say(`PLAN  The stack's resources (${resources.length}): ${resources.join(", ")}`);
}

/** An Erga that setup takes over tracks what it tracked: why the run's --repo or --branch stops it, and what to do; or null. */
const tracksOther = (a: Answers, entry: { repo: string; branch: string }): [string, string] | null =>
  (a.given.includes("repo") && a.repo != entry.repo) || (a.given.includes("branch") && a.branch != entry.branch)
    ? [
        `${a.host} runs already, and it tracks ${entry.branch} of ${entry.repo}: setup does not change what it tracks.`,
        `Leave --repo and --branch out; bun erga track ${a.host} changes them.`,
      ]
    : null;

/** What an update or a move changes, in words. */
const changesText = (state: Extract<State, { at: "update" | "move" }>) =>
  [
    ...(state.vars.length ? [`its settings ${state.vars.join(", ")}`] : []),
    ...(state.pages ? [`its documents' pages (to ${state.pages})`] : []),
    ...("tracks" in state && state.tracks ? ["what it tracks"] : []),
  ].join(", and ") || "nothing";

/** The move of an instance with an admin: its entry with the answers' change, and a deploy of its branch's head (first.ts, moveDeploy). */
async function move(a: Answers, seen: Seen, o: Run, change: Extract<State, { at: "move" }>) {
  o.deployed = true;
  const started = Date.now();
  try {
    const c = await connect();
    await moveDeploy({
      dir: DIR,
      answers: a,
      change,
      github: seen.github || undefined,
      oidc: seen.oidc && "authorize" in seen.oidc ? seen.oidc : null,
      net: c.net,
      token: c.token,
      noTests: o.noTests,
      print: (line) => say(`  ${line.slice(0, 200)}`),
    });
    pass(`Deployed ${a.host} in ${Math.round((Date.now() - started) / 1000)} s.`);
  } catch (e) {
    fail(
      (e as Error).message,
      `The entry of ${a.host} and its spec are as they were. Fix what it names, then: ${o.again}. Every step is safe to run again.`
    );
  }
}

/**
 * One instance, from where its setup is: each step, until it is done, the user's step is still open (the wait
 * ended), or (a dry run) the first step that would make something.
 */
async function setUp(a: Answers, o: Run): Promise<"done" | "dry" | "wait" | "page"> {
  const did = new Set<string>();
  for (;;) {
    const r = await look(a);
    let { seen } = r;
    let state = r.state;
    a = r.answers;
    const again = did.has(state.at);
    did.add(state.at);
    // The instance's Worker: its entry's, or the Worker that setup takes over.
    const worker = seen.adopt ?? namesAt(a.host).worker;
    if (o.dryRun && seen.login?.ok) {
      if (state.at == "adopt")
        say(
          `PLAN  ${a.host} runs already: it is the Erga of the Worker ${state.worker}, in the Cloudflare account ${accountName(a, seen)}. I will take it over as it is: its entry goes into this clone's .erga/config.json, as bun erga register writes it. Its Worker, its database and its documents stay.`
        );
      // A dry run writes no entry, and does no step of the user's (it needs no terminal): its plan is the step after
      // those, on the instance as its entry would say it (read from Cloudflare, as the take-over writes it).
      if (state.at == "adopt") {
        const c = await connect();
        const entry = await adoptedEntry({ answers: a, net: c.net, token: c.token }).catch((e: Error) => e);
        if (entry instanceof Error)
          say(`NOTE  The take-over will stop: ${entry.message} The plan after it is without the instance's entry.`);
        else {
          const other = tracksOther(a, entry);
          if (other) return fail(other[0], other[1]);
          seen = { ...seen, ...entryFacts(entry), pagesAddress: await addressOf(c.cf, entry) };
          a = { ...a, repo: entry.repo, branch: entry.branch };
        }
      }
      seen = { ...seen, adopt: null, terminal: true };
      // (An answer that the flow fills from the entry needs no new look here.)
      for (let i = 0, next = step(a, seen); i < 4; i++, next = step(a, seen)) {
        a = next.answers;
        state = next.state;
        if (!next.look) break;
      }
    }
    if (o.dryRun && state.at == "update") {
      for (const c of checksOf(a, seen)) pass(c);
      say(`PLAN  ${a.host} runs. The answers change ${changesText(state)}: I will write them into .erga/config.json and deploy it again.`);
      return "dry";
    }
    if (o.dryRun && (state.at == "move" || state.at == "keep" || state.at == "pages")) {
      for (const c of checksOf(a, seen)) pass(c);
      for (const l of moveText(a, seen, { worker, again: real(o) })) say(`PLAN  ${l}`);
      const deployer = deployerOf(a, seen);
      if (deployer)
        say(
          `PLAN  ${deployer.do == "install" ? `${deploysText(a, worker, seen.admin ? "its Deploy page (/admin/deploy)" : "its setup page", true)}. I install it, with no token` : `${deploysText(a)}. I remove its deployer`}`
        );
      return "dry";
    }
    if (o.dryRun && state.at == "deployer") {
      for (const c of checksOf(a, seen)) pass(c);
      say(
        state.do == "install"
          ? `PLAN  ${a.host} runs. I will install its deployer, with no token, and deploy ${a.host} again, so that its Worker binds the deployer:\nPLAN  ${deploysText(a, worker, seen.admin ? "its Deploy page (/admin/deploy)" : "its setup page", true)}`
          : `PLAN  ${a.host} runs. I will remove its deployer (the Worker ${worker}-deployer, with the token that it holds), and deploy ${a.host} again without it:\nPLAN  ${deploysText(a)}`
      );
      return "dry";
    }
    // (terminal: the dry run before the sign-in. It says no check, and its plan says the sign-in first: flow.ts, planText.)
    if (o.dryRun && (state.at == "app" || state.at == "build" || state.at == "page" || state.at == "terminal")) {
      printPlan(a, seen, []);
      return "dry";
    }
    switch (state.at) {
      case "stop":
        return fail(state.why, `Ask the user, then: ${o.again}`);
      case "terminal":
        return fail(
          "The next step is the user's own, in their terminal (--remote), and this shell has no terminal.",
          `Give the user this command, to run in their own terminal session, not through you: ${o.again}. Ask them to tell you only its last line.`
        );
      case "login":
        if (again) return fail(state.why ?? "The sign-in did not finish.", o.again);
        login(a);
        break;
      case "adopt": {
        if (again) return fail(`${a.host} still has no entry in .erga/config.json.`, o.again);
        const c = await connect();
        const entry = await adoptEntry({ dir: DIR, answers: a, net: c.net, token: c.token });
        // The instance tracks what it tracked: bun erga track changes it, never setup's options. An option that names
        // another branch is not ignored: it stops the run.
        const other = tracksOther(a, entry);
        if (other) return fail(`${other[0]} This clone has its entry now.`, other[1]);
        a = { ...a, repo: entry.repo, branch: entry.branch };
        pass(
          `${a.host} runs already, as the Worker ${state.worker}: this clone has its entry now (.erga/config.json). It tracks ${a.branch} of ${a.repo}.`
        );
        break;
      }
      case "app": {
        if (again) return fail("The client secret's step did not finish.", o.again);
        say(
          a.remote
            ? "WAIT  The user types the client secret of the organization's sign-in in their terminal. It goes to Cloudflare, with the first deploy, never to you."
            : "WAIT  A page opens. The user types the client secret of the organization's sign-in there, and clicks Save."
        );
        const ended = a.remote ? await oidcInTerminal(a) : await oidcSecret(a, (v) => putClientSecret(a, v), WAIT_MS);
        if (ended == null) return "wait";
        if (ended) return fail(ended, o.again);
        pass("The client secret is kept for the first deploy.");
        break;
      }
      case "build":
        if (again)
          return fail(
            `${a.host} is deployed, but setup does not see it healthy yet${seen.live?.signIn && seen.live.signIn != "ok" ? `: ${seen.live.signIn.bad}` : ""}.`,
            o.again
          );
        await build(a, seen, o);
        break;
      case "update":
        if (again)
          return fail(
            `${a.host} is deployed again, but its entry still has other settings than the answers: ${state.vars.join(", ")}.`,
            o.again
          );
        say(`NOTE  The answers change ${changesText(state)} of ${a.host}: setup writes them into its entry and deploys again.`);
        await build(a, seen, o);
        break;
      case "move":
        if (again)
          return fail(`${a.host} is deployed again, but its entry still differs from the answers: ${changesText(state)}.`, o.again);
        say(
          `NOTE  ${a.host} has an admin, and the answers change ${changesText(state)}: setup writes the change into its entry and deploys. Its accounts and its documents stay.`
        );
        await move(a, seen, o, state);
        break;
      case "keep": {
        if (again) return fail(`The database of ${a.host} still lacks a row that keeps an account for its person.`, o.again);
        const c = await connect();
        const q = await queryOf(c.cf, `/accounts/${a.account}`, worker, "keep each account for its person");
        await writeKeeps(q, state.rows).catch((e: Error) => fail(e.message, o.again));
        pass(
          `${state.rows.length == 1 ? "1 account keeps its person" : `${state.rows.length} accounts keep their person`} at the organization's sign-in, by their address there: ${state.rows.map((r) => r.login).join(", ")}.`
        );
        break;
      }
      case "pages": {
        const has = `The documents' pages of ${a.host} are on ${seen.pages}: it has the DNS record *.${seen.pages} and the route to the Worker now`;
        if (again) return fail(`${seen.pages} still lacks the DNS record or the route of the documents' pages.`, o.again);
        const why = await makePagesAddress(await connect(), DIR, a.host).catch((e: Error) => fail(e.message, o.again));
        if (why) return fail(`${has}, but no page answers there yet (${why}).`, `Wait a minute, then: ${o.again}`);
        pass(`${has}, and a page answers there.`);
        break;
      }
      case "deployer": {
        if (again) return fail(`${a.host}'s deployer is not ${state.do == "install" ? "there" : "gone"} yet.`, o.again);
        const did = await deployerOnCloudflare(a, seen, o, state.do, worker);
        if (!did) {
          pass(`The deployer of ${a.host} is removed, with the token that it held: no credential stays in the cloud.`);
          break;
        }
        o.auto = did.auto;
        pass(
          `The deployer of ${a.host} is installed, with no token yet. The user pastes its token on the server: ${tokenPage(a, seen)}. With a token, it ${autoText(did.auto, a.branch)}.`
        );
        break;
      }
      case "page":
        // The user's own step, and the run's last: the command asks the user nothing more, and waits for nothing.
        await page(a, o);
        return "page";
      case "done": {
        if (o.dryRun) pass(`${a.host} runs already, with an admin.`);
        if (did.has("move") && sso(a))
          o.last.push(
            `${a.host} takes only the organization's sign-in now: each person takes their account at their first sign-in there, by their address.`
          );
        // With single sign-on: the accounts that no person can take yet. Usernames only: no address is in the output.
        const lost = Object.entries(keepsOf(a, seen).by)
          .filter(([, how]) => how == "none")
          .map(([login]) => login);
        if (lost.length)
          o.last.push(
            `${lost.length == 1 ? "This account has" : "These accounts have"} no address at the organization's sign-in: ${lost.join(", ")}. Nobody signs in to ${lost.length == 1 ? "it" : "them"}, and ${lost.length == 1 ? "it stays" : "they stay"} as ${lost.length == 1 ? "it is" : "they are"}, until: ${real(o)} --keep <username>=<address>`
          );

        /** A deployer that was there before this run: this run brings it to this code. Its mode stays, unless the user chose one now. */
        const there = seen.deployer && a.deploys == "cloud" && !did.has("deployer");
        const stays = a.auto ? "" : " Auto-deploy stays as it is.";
        if (there) {
          if (o.dryRun) say(`PLAN  Its deployer's code changes to this code's. It keeps the token that it holds.${stays}`);
          else {
            const c = await connect();
            const { installDeployer } = await import("../hosts/cloudflare/deployer");
            await installDeployer(c.cf, { account: a.account, worker });
            pass(`The deployer of ${a.host} has this code now. It holds what it held.${stays}`);
          }
        }
        // The mode that the user chose in this run (--auto-deploy): setup changes an instance's mode only so.
        if (there && a.auto) {
          if (o.dryRun) say(`PLAN  I will set its auto-deploy to ${a.auto}, as you chose.`);
          else {
            o.auto = await autoOnCloudflare((await connect()).cf, { account: a.account, worker }, a.auto);
            pass(`Auto-deploy of ${a.host} is set, as the user chose: its deployer ${autoText(o.auto, a.branch)}.`);
          }
        }
        return o.dryRun ? "dry" : "done";
      }
    }
  }
}

/** `bun erga setup <host> --host ... --deploys ...`: the instance. */
async function run(a: Answers, o: Run) {
  const existing = entryOf(readConfig(DIR), a.host);
  if (existing && !a.pages) a = { ...a, pages: entryFacts(existing).pages ?? "" };
  if (siblingPages(a.host, a.pages)) {
    say(pagesWarning(a.host, a.pages));
    say("Agents must explain this risk to the user and get explicit agreement before using --allow-same-site-pages.");
    if (!a.allowSameSitePages)
      return fail(
        "Same-site pages are disabled by default.",
        "Choose a separate --pages domain or explicitly opt in with --allow-same-site-pages."
      );
  } else if (a.allowSameSitePages) {
    return fail(
      "--allow-same-site-pages requires distinct sibling hosts, such as erga.example.com and pages.example.com.",
      "Use a separate domain and omit the flag."
    );
  }
  const need = missing(a);
  if (need.length)
    return fail(`The command needs: ${need.join(" ")}`, "Ask the user what the README's setup asks, then run the command again.");
  const end = await setUp(a, o);
  // --no-tests is for the build's tests: a run with no build says that it did nothing, and the dry run what it will do.
  if (o.noTests)
    say(
      o.dryRun
        ? "NOTE  --no-tests: a deploy of this run goes without the tests."
        : o.deployed
          ? "NOTE  --no-tests: the deploy went without the tests."
          : "NOTE  --no-tests did nothing in this run: no step of it runs the tests."
    );
  if (end == "wait") return say(`WAIT  The user's step is still open. Run the same command again: ${o.again}`);
  // (A dry run of an instance that is done: what the run would say last, of what is still open.)
  if (o.dryRun) for (const l of o.last) say(`NOTE  ${l}`);
  if (o.dryRun)
    return say(
      "DRY RUN  Nothing is made. Tell the user the plan, and ask: Shall I make it? On yes, run the same command without --dry-run."
    );
  // What it tracks is its entry's: a run on an instance that is there already does not change that (bun erga track does).
  const { repo, branch } = entryOf(readConfig(DIR), a.host) ?? a;
  // The mode, when this run set it or read it: else the run says no mode (it changed none).
  const does = o.auto ? autoText(o.auto, "that branch") : "deploys that branch by itself, as the server's auto-deploy mode says";
  const deployed =
    a.deploys != "cloud"
      ? `bun erga deploy ${a.host} gives it that branch's newest commit`
      : `its deployer, in their own account, ${does}, while it holds its token: the user pastes it on ${end == "page" ? "the setup page" : `the server's Deploy page (https://${a.host}/admin/deploy), which also says whether the deployer holds one`}`;
  // Releases mode takes the repository's newest tag vX.Y.Z as it is (deployer/tags.ts): who may make one deploys.
  const tags =
    a.deploys == "cloud" && o.auto == "releases"
      ? ` Each tag vX.Y.Z on ${repo} deploys: protect the tags v* with a GitHub ruleset, so that only the user makes one. A fork that copies its upstream's tags deploys the upstream's release.`
      : "";
  const rest = `${o.last.map((l) => `${l} `).join("")}It tracks ${branch} of ${repo}: ${deployed}.${tags} .erga/secrets.json in this folder holds the server's secrets: keep a copy in a password manager, and share it with no one. Later deploys: bun erga (the ops page).`;
  say(
    end == "done"
      ? `DONE  Tell the user: Erga is live at https://${a.host}, and it has its admin. ${rest}`
      : `DONE  Tell the user: Erga runs at https://${a.host}. Its setup page is ${a.remote ? "behind the link on their terminal" : "open in their browser"}: they finish there. ${a.signIn == "sso" ? `The link passes their organization's sign-in first. Then the page names them, and one button makes them the admin${a.deploys == "cloud" ? "; before that, they paste the deployer's token there" : ""}.` : `They set up GitHub or Google sign-in${a.deploys == "cloud" ? ", paste the deployer's token" : ""}, then they sign in, and become the admin.`} The link works one time, for 30 minutes: when the page says that it works no more, run the same command again. Never open the page yourself. ${rest}`
  );
  // A repository of the user's own (a fork): Erga's main is the upstream to compare it with. Setup sets none itself.
  if (repoName(repo) != DEFAULT_REPO)
    say(
      `NOTE  It tracks a repository of your own. To see which of Erga's commits it lacks (bun erga status, and the ops page): bun erga track ${a.host} --upstream main --upstream-repo ${DEFAULT_REPO}`
    );
}

async function remove(host: string, yes: boolean) {
  const entry = entryOf(readConfig(DIR), host);
  const only = `Only if the user said yes: bun erga setup ${host} remove --yes`;
  if (entry && isAws(entry)) {
    return fail(
      `${host} is an AWS instance managed by Terraform (deploy/hosts/aws/terraform/). Destroy its infrastructure with \`terraform destroy\`, then remove its entry from .erga/config.json.`
    );
  }
  const { removalText, removeOnCloudflare } = await import("./remove");
  if (!yes) fail(removalText(host, entry ?? null), only);
  const { cf } = await connect();
  if (!entry) return fail(`${host} has no entry in .erga/config.json.`);
  await removeOnCloudflare(cf, host, entry, { done: pass, skipped: (what, why) => say(`SKIP  ${what}: ${why}`) });
  const secrets = loadSecrets();
  delete secrets[host];
  saveSecrets(secrets);
  say(`NOTE  ${host}'s entry stays in .erga/config.json. Take it out by hand if the server is gone for good.`);
}

const usage = (code: number): never => {
  say(
    readFileSync(new URL(import.meta.url), "utf8")
      .split("\n")
      .filter((l, i, all) => i < all.findIndex((x) => !x.startsWith("//")))
      .map((l) => l.slice(3))
      .join("\n")
  );
  process.exit(code);
};

/**
 * Reads the options into the answers: the answers, and why each option that isn't one isn't. An option two times is
 * no answer (only --keep repeats), and neither is one with no value.
 */
export function readOptions(host: string, args: string[]): { answers: Answers; problems: string[]; rest: string[] } {
  let answers = noAnswers(host);
  const problems: string[] = [];
  const rest: string[] = [];
  const given: TextAnswer[] = [];
  const keep: Keep[] = [];
  const oauthRedirects: string[] = [];
  const trustedRedirects: string[] = [];
  const flags = new Set<string>();
  const REPEATABLE = new Set(["--keep", "--oauth-redirect", "--trusted-redirect"]);
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    const key = Object.hasOwn(OPTIONS, x) ? OPTIONS[x] : undefined;
    if (key || REPEATABLE.has(x)) {
      const raw = args[++i];
      if (raw == undefined || Object.hasOwn(OPTIONS, raw) || REPEATABLE.has(raw) || FLAGS.includes(raw)) {
        problems.push(`${x} needs a value.`);
        // The next word is an option of its own.
        if (raw != undefined) i--;
      } else if (x == "--keep") {
        const r = parseKeep(raw);
        if ("problem" in r) problems.push(`--keep: ${r.problem}`);
        else keep.push(r.value);
      } else if (x == "--oauth-redirect") {
        const r = parseRedirectUri(raw);
        if ("problem" in r) problems.push(`--oauth-redirect: ${r.problem}`);
        else if (!oauthRedirects.includes(r.value)) oauthRedirects.push(r.value);
      } else if (x == "--trusted-redirect") {
        const r = parseRedirectUri(raw);
        if ("problem" in r) problems.push(`--trusted-redirect: ${r.problem}`);
        else if (!trustedRedirects.includes(r.value)) trustedRedirects.push(r.value);
      } else if (given.includes(key!)) problems.push(`${x} is there 2 times: give it one time.`);
      else {
        given.push(key!);
        const r = parseAnswer(key!, raw);
        if ("problem" in r) problems.push(`${x}: ${r.problem}`);
        else answers = { ...answers, [key!]: r.value };
      }
    } else if (x.startsWith("-") && !FLAGS.includes(x)) problems.push(`${x} isn't an option of bun erga setup.`);
    else if (!x.startsWith("-")) rest.push(x);
    else if (flags.has(x)) problems.push(`${x} is there 2 times: give it one time.`);
    else flags.add(x);
  }
  return {
    answers: { ...answers, allowSameSitePages: flags.has("--allow-same-site-pages"), keep, oauthRedirects, trustedRedirects, given },
    problems,
    rest,
  };
}

/**
 * Why the words and flags of a setup command line don't go together, or null. `remove` takes --yes and nothing else:
 * an option beside it would do nothing, so the removal does not run. --yes is the removal's only.
 */
export function wordsProblem(args: string[], rest: string[]): string | null {
  if (rest[0] == "remove") {
    const more = args.filter((x) => x != "remove" && x != "--yes");
    return more.length ? `bun erga setup <host> remove takes --yes only, not ${more.join(" ")}. Nothing ran.` : null;
  }
  if (rest.length) return `No setup command ${rest[0]}. Nothing ran.`;
  if (args.includes("--yes")) return "--yes goes with remove only (bun erga setup <host> remove --yes): leave it out. Nothing ran.";
  return null;
}

/**
 * Why a run on an AWS instance stops, or null. Terraform made the instance (deploy/hosts/aws/terraform/), so no answer
 * of setup's applies there: an option that would do nothing stops the run.
 */
export function awsProblem(host: string, args: string[]): string | null {
  const more = args.filter((x) => x != "--dry-run" && x != "--remote");
  return more.length
    ? `${host} is an AWS instance: Terraform made it, and setup only opens its setup page. It takes --dry-run and --remote only, not ${more.join(" ")}. Nothing ran.`
    : null;
}

/**
 * An AWS instance: the setup page, where the user becomes its first admin. The command looks for no admin: the server
 * that has one says on the page that its setup is done.
 */
async function onAws(host: string, remote: boolean, o: Run) {
  linkSecret(host, o);
  if (o.dryRun)
    return say(
      `DRY RUN  Nothing is made. ${host} runs on AWS, where Terraform made it. Without --dry-run, this command opens its setup page ${remote ? "with a link on the user's terminal" : "in the user's browser"}: there the user becomes its first admin.`
    );
  await page({ host, remote }, o);
  say(
    `DONE  Tell the user: the setup page of ${host} is ${remote ? "behind the link on their terminal" : "open in their browser"}. It passes their organization's sign-in first, where the instance has one; then they become its admin there. On a server that has an admin, the page says that the setup is done. The link works one time, for 30 minutes: when the page says that it works no more, run the same command again. Never open the page yourself.`
  );
}

/** `bun erga setup <host> [<options>]`, or `bun erga setup <host> remove --yes`. */
export async function setupMain(argv: string[]) {
  const [first, ...args] = argv;
  if (!first || first == "help" || first == "--help" || first == "-h") return usage(0);
  const parsed = parseAnswer("host", new URL(originOf(first)).host);
  if ("problem" in parsed) return fail(parsed.problem, "bun erga setup <host>: the new server's address, e.g. erga.example.com.");
  const host = parsed.value;
  const { answers, problems, rest } = readOptions(host, args);
  const flag = (f: string) => args.includes(f);
  const remote = flag("--remote") || !!process.env.SSH_CONNECTION;
  try {
    // An unknown option first: its value is no setup command.
    if (problems.length && rest[0] != "remove") return fail(problems.join(" "), "bun erga setup --help lists the options.");
    const wrong = wordsProblem(args, rest);
    if (wrong) return fail(wrong, "bun erga setup --help lists the options.");
    if (rest[0] == "remove") return await remove(host, flag("--yes"));
    const again = ["bun erga setup", host, ...args, ...(remote && !flag("--remote") ? ["--remote"] : [])].join(" ");
    const entry = entryOf(readConfig(DIR), host);
    if (entry && isAws(entry)) {
      const stop = awsProblem(host, args);
      if (stop) return fail(stop, `bun erga setup ${host}`);
      return await onAws(host, remote, { dryRun: flag("--dry-run"), noTests: false, again, last: [] });
    }
    await run({ ...answers, remote }, { dryRun: flag("--dry-run"), noTests: flag("--no-tests"), again, last: [] });
  } catch (e) {
    fail((e as Error).message, `bun erga setup ${host}`);
  }
}
