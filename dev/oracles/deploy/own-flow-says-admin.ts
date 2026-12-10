// The situations of ./own-flow-says.ts for an instance with an admin: a left-out option is as the entry has it, a
// given one applies or stops, and the move to single sign-on keeps each account for its person.

import type { Account, Seen } from "../../../deploy/own/flow.ts";
import {
  ACCESS,
  AUD,
  AUD_NEW,
  entry,
  ISSUER,
  LAB,
  OIDC,
  ORG,
  PAGES,
  REPO,
  RUNS,
  type Situation,
  SSO_DEFAULTS,
} from "./own-flow-says-new.ts";

/** The options of a run again: the pages' domain is left out, as the entry has it. */
const RUN = ["--host", "cloudflare", "--deploys", "local"];
const ACCESS_SSO = `{"access":{"team":"acme","aud":"${AUD}"}}`;
const ENDPOINTS = { authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token` };
const OIDC_SSO = `{"oidc":{"issuer":"${ISSUER}","authorize":"${ISSUER}/authorize","token":"${ISSUER}/token","client":"erga-client"}}`;

const account = (login: string, o: Partial<Account> = {}): Account => ({ login, admin: false, sso: false, emails: [], keeps: null, ...o });
/** An admin whose sign-in before was GitHub's: Erga has no address for them. */
const ADA = account("ada", { admin: true });
/** An admin who signs in with the organization's sign-in already. */
const SIGNED = account("ada", { admin: true, sso: true });

/** The instance runs, with an admin, this clone's entry and a release that has the entry's settings. */
const admin = (vars: Record<string, string> = {}, accounts: Account[] = [ADA]): Partial<Seen> => ({
  ...RUNS,
  ...entry(vars),
  live: { version: "abc123", healthy: true, signIn: "ok", sso: vars.SSO ?? "", pages: PAGES },
  admin: true,
  accounts,
});
/** The release that runs knows the rows that keep an account for its person. */
const KEEPS = { keepable: true };
const withSso = (sso: string, more: Record<string, string> = {}) => ({ SSO: sso, SERVER_DEFAULTS: SSO_DEFAULTS, ...more });

/** Each option of the sign-in, with a value. */
const SIGN_IN_OPTIONS: [string, string, Record<string, string>][] = [
  ["--sign-in", "sso", { signIn: "sso" }],
  ["--team", "acme", { team: "acme" }],
  ["--aud", AUD, { aud: AUD }],
  ["--issuer", ISSUER, { issuer: ISSUER }],
  ["--client", "erga-client", { client: "erga-client" }],
  ["--logout-param", "logout_uri", { logoutParam: "logout_uri" }],
  ["--sign-in-days", "3", { signInDays: "3" }],
];

/** The accounts of the move's plan: one for each way that an account keeps its person, or does not. */
const PEOPLE: Account[] = [
  ADA,
  account("bo", { keeps: "bo@example.com" }),
  account("cy", { keeps: "cy@example.com", admin: true }),
  account("dee", { keeps: "ada@example.com", emails: ["dee@example.com"] }),
  account("eve", { emails: ["eve@example.com"] }),
  account("fay", { emails: ["ada@example.com"] }),
  account("gus", { emails: ["cy@example.com"] }),
  account("hal", { emails: ["shared@example.com"] }),
  account("ian", { emails: ["shared@example.com"] }),
  // (kit has the address that jo took to the organization's sign-in: it is jo's there, and no row gives it to kit.)
  account("jo", { sso: true, emails: ["kit@example.com"] }),
  account("kit", { emails: ["kit@example.com"] }),
  account("lee", { emails: ["lee@example.com", "lee@example.net"] }),
];

export const ADMIN_SITUATIONS: Situation[] = [
  // ---------------------------------------------------------------- a left-out option is as the entry has it
  {
    name: "a run with no option of the sign-in changes nothing: each left-out answer is the entry's",
    args: RUN,
    seen: {
      ...admin(
        withSso(`{"access":{"team":"acme","aud":"${AUD}","hours":168}}`, {
          EXTERNAL_AGENTS: "bridge",
          OAUTH_REDIRECTS: '["https://app.example.net/cb"]',
          OAUTH_TRUSTED_REDIRECTS: "https://app.example.net/cb, http://localhost:8080/cb",
        }),
        [SIGNED]
      ),
      choices: [
        { id: LAB, name: "Example Lab" },
        { id: ORG, name: "Example Org" },
      ],
      accessAud: AUD_NEW,
    },
    says: {
      answers: {
        signIn: "sso",
        team: "acme",
        aud: AUD,
        signInDays: "7",
        agents: "bridge",
        pages: "example-pages.com",
        account: ORG,
        oauthRedirects: ["https://app.example.net/cb"],
        trustedRedirects: ["https://app.example.net/cb", "http://localhost:8080/cb"],
      },
      state: { at: "done" },
      checks: ["Signed in to Cloudflare", "The account Example Org holds example.com"],
    },
  },
  {
    name: "a run with no option of the sign-in keeps the entry's issuer, with its sign-out parameter",
    args: RUN,
    seen: admin(
      withSso(
        `{"oidc":{"issuer":"${ISSUER}","authorize":"${ISSUER}/authorize","token":"${ISSUER}/token","client":"erga-client","logoutParam":"logout_uri"}}`
      )
    ),
    says: {
      answers: {
        signIn: "sso",
        issuer: "https://idp.example.com",
        client: "erga-client",
        logoutParam: "logout_uri",
        agents: "",
        oauthRedirects: [],
      },
      state: { at: "done" },
    },
  },
  {
    name: "an option that the run gives is the answer, not the entry's",
    args: [...RUN, "--agents", "off", "--oauth-redirect", "https://new.example.net/cb", "--trusted-redirect", "https://new.example.net/cb"],
    seen: admin({
      EXTERNAL_AGENTS: "bridge",
      OAUTH_REDIRECTS: '["https://app.example.net/cb"]',
      OAUTH_TRUSTED_REDIRECTS: '["https://app.example.net/cb"]',
    }),
    says: {
      answers: { agents: "off", oauthRedirects: ["https://new.example.net/cb"], trustedRedirects: ["https://new.example.net/cb"] },
      state: { at: "done" },
    },
  },
  ...SIGN_IN_OPTIONS.map(
    ([option, value, own]): Situation => ({
      name: `${option} alone gives the sign-in whole: the entry's is not filled in`,
      args: [...RUN, option, value],
      seen: admin(withSso(`{"access":{"team":"acme","aud":"${AUD}","hours":168}}`), [SIGNED]),
      says: { answers: { signIn: "", team: "", aud: "", issuer: "", client: "", logoutParam: "", signInDays: "", ...own } },
    })
  ),
  {
    name: "an instance from before with shared pages stays as it is",
    args: RUN,
    seen: { ...admin(), pages: "shared", live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: "shared" } },
    says: { answers: { pages: "shared" }, state: { at: "done" } },
  },
  {
    name: "an entry whose redirect URIs are no list: the command stops and names the setting",
    args: RUN,
    seen: admin({ OAUTH_REDIRECTS: "[bad" }),
    says: {
      state: {
        at: "stop",
        why: "This clone's entry of erga.example.com has a setting that setup can't read: OAUTH_REDIRECTS must be a JSON array of redirect URIs or a comma/space-separated list. Correct it in .erga/config.json, then run this again.",
      },
    },
  },
  {
    name: "an entry with a trusted redirect URI that is none: the command stops and names it",
    args: RUN,
    seen: admin({ OAUTH_TRUSTED_REDIRECTS: "https://app.example.net/cb, http://app.example.net/cb" }),
    says: {
      state: {
        at: "stop",
        why: "This clone's entry of erga.example.com has a setting that setup can't read: OAUTH_TRUSTED_REDIRECTS has an invalid redirect URI (\"http://app.example.net/cb\"): use https:// or http://localhost, with no # fragment. Correct it in .erga/config.json, then run this again.",
      },
    },
  },
  // ---------------------------------------------------------------- a given option applies, or stops
  {
    name: "--branch on an instance with an admin stops: setup does not change what it tracks",
    args: [...RUN, "--branch", "staging"],
    seen: admin(),
    says: {
      state: {
        at: "stop",
        why: "erga.example.com tracks main of github.com/example/erga, and it has an admin: setup does not change what it tracks. Leave --repo and --branch out; bun erga track erga.example.com changes them.",
      },
    },
  },
  {
    name: "--repo on an instance with an admin stops too",
    args: [...RUN, "--repo", "github.com/example/fork"],
    seen: admin(),
    says: {
      state: {
        at: "stop",
        why: "erga.example.com tracks main of github.com/example/erga, and it has an admin: setup does not change what it tracks. Leave --repo and --branch out; bun erga track erga.example.com changes them.",
      },
    },
  },
  {
    name: "--repo and --branch as the instance tracks them change nothing",
    args: [...RUN, "--repo", REPO, "--branch", "main"],
    seen: admin(),
    says: { state: { at: "done" } },
  },
  {
    name: "--account with another account than the entry's stops",
    args: [...RUN, "--account", LAB],
    seen: { ...admin(), choices: [...RUNS.choices!, { id: LAB, name: "Example Lab" }] },
    says: { state: { at: "stop", why: `erga.example.com is in the Cloudflare account ${ORG}, as its entry says: leave --account out.` } },
  },
  {
    name: "--account with the name of the entry's account is that account",
    args: [...RUN, "--account", "Example Org"],
    seen: admin(),
    says: { answers: { account: ORG }, state: { at: "done" } },
  },
  {
    name: "--keep without single sign-on stops",
    args: [...RUN, "--keep", "ada=ada@example.com"],
    seen: admin(),
    says: {
      state: {
        at: "stop",
        why: "--keep goes with single sign-on, where an account keeps its person by their address, and erga.example.com signs people in with GitHub or Google: leave --keep out, or give --sign-in sso with its options.",
      },
    },
  },
  {
    name: "--pages with another domain stops: a running instance's pages stay",
    args: [...RUN, "--pages", "example.net"],
    seen: { ...admin(), zones: ["example.com", PAGES, "example.net"] },
    says: {
      state: {
        at: "stop",
        why: "The documents' pages of erga.example.com are on example-pages.com. Setup does not move a running instance to another pages domain: give --pages example-pages.com, as it is.",
      },
    },
  },
  {
    name: "--pages with a domain that is not the account's stops before that",
    args: [...RUN, "--pages", "example.net"],
    seen: admin(),
    says: {
      state: {
        at: "stop",
        why: "example.net isn't a domain of this Cloudflare account: the pages need a whole domain of their own. Give another --pages.",
      },
    },
  },
  // ---------------------------------------------------------------- --keep
  {
    name: "--keep with no account of that name names the accounts",
    args: [...RUN, ...ACCESS, "--keep", "zed=zed@example.com"],
    seen: admin({}, [ADA, account("bo", { sso: true })]),
    says: {
      state: { at: "stop", why: "erga.example.com has no account zed: its accounts are ada, bo. Give --keep an account's username." },
    },
  },
  {
    name: "--keep with no account of that name names the first 12 accounts of many",
    args: [...RUN, ...ACCESS, "--keep", "zed=zed@example.com"],
    seen: admin(
      {},
      Array.from({ length: 14 }, (_, i) => account(`user${i + 1}`, { admin: i == 0 }))
    ),
    says: {
      state: {
        at: "stop",
        why: "erga.example.com has no account zed: its accounts are user1, user2, user3, user4, user5, user6, user7, user8, user9, user10, user11, user12, and 2 more. Give --keep an account's username.",
      },
    },
  },
  {
    name: "--keep with exactly 12 accounts names them all",
    args: [...RUN, ...ACCESS, "--keep", "zed=zed@example.com"],
    seen: admin(
      {},
      Array.from({ length: 12 }, (_, i) => account(`user${i + 1}`, { admin: i == 0 }))
    ),
    says: {
      state: {
        at: "stop",
        why: "erga.example.com has no account zed: its accounts are user1, user2, user3, user4, user5, user6, user7, user8, user9, user10, user11, user12. Give --keep an account's username.",
      },
    },
  },
  {
    name: "--keep on an instance with no accounts",
    args: [...RUN, ...ACCESS, "--keep", "zed=zed@example.com"],
    seen: admin({}, []),
    says: { state: { at: "stop", why: "erga.example.com has no account zed. Give --keep an account's username." } },
  },
  {
    name: "--keep for an account that signs in with the organization's sign-in already",
    args: [...RUN, ...ACCESS, "--keep", "bo=bo@example.com"],
    seen: admin({}, [ADA, account("bo", { sso: true })]),
    says: { state: { at: "stop", why: "bo signs in with the organization's sign-in already: leave its --keep out." } },
  },
  {
    name: "--keep two times for one account",
    args: [...RUN, ...ACCESS, "--keep", "bo=bo@example.com", "--keep", "ada=ada@example.com", "--keep", "ada=ada@example.net"],
    seen: admin({}, [ADA, account("bo")]),
    says: { state: { at: "stop", why: "--keep names ada 2 times: an account keeps one person." } },
  },
  {
    name: "--keep with one address for two accounts",
    args: [...RUN, ...ACCESS, "--keep", "ada=ada@example.com", "--keep", "bo=ada@example.com"],
    seen: admin({}, [ADA, account("bo")]),
    says: { state: { at: "stop", why: "--keep gives ada@example.com to ada and to bo: one address is one person's." } },
  },
  // ---------------------------------------------------------------- the move to single sign-on
  {
    name: "the move to single sign-on with no address for an admin stops, and names the admins",
    args: [...RUN, ...ACCESS],
    seen: admin({}, [ADA, account("bo", { emails: ["bo@example.com"] }), account("cy", { admin: true })]),
    says: {
      state: {
        at: "stop",
        why: "With single sign-on, a person takes their account by their email address at the organization's sign-in, and Erga has no address for an admin of erga.example.com (GitHub's sign-in gives none). Without one, nobody is its admin after the move. Add --keep <username>=<address> for an admin (ada, cy), and for each other account that its person keeps.",
      },
    },
  },
  {
    name: "the move to single sign-on of an instance whose accounts were not read stops for an admin's address",
    args: [...RUN, ...ACCESS],
    seen: { ...admin(), accounts: null },
    says: {
      state: {
        at: "stop",
        why: "With single sign-on, a person takes their account by their email address at the organization's sign-in, and Erga has no address for an admin of erga.example.com (GitHub's sign-in gives none). Without one, nobody is its admin after the move. Add --keep <username>=<address> for an admin, and for each other account that its person keeps.",
      },
      accounts: [],
    },
  },
  {
    name: "the plan of the move to Cloudflare Access: each account, and who keeps it",
    args: [...RUN, ...ACCESS, "--keep", "ada=ada@example.com", "--keep", "bo=bo@example.com", "--agents", "off"],
    seen: { ...admin({}, PEOPLE), ...KEEPS },
    says: {
      state: {
        at: "keep",
        rows: [
          { login: "ada", email: "ada@example.com" },
          { login: "dee", email: "dee@example.com" },
          { login: "eve", email: "eve@example.com" },
        ],
      },
      checks: ["Signed in to Cloudflare", "The account Example Org holds example.com"],
      move: [
        "erga.example.com runs, with an admin. I will change it as you chose. Its accounts and its documents stay:",
        "• sign-in: from GitHub or Google sign-in to your organization's sign-in, with Cloudflare Access in front of erga.example.com (the team acme). After the deploy, Erga takes only a request with Access's proof for the application with your Audience tag. GitHub and Google sign-in stop",
        "• Cloudflare Access: I will enable Managed OAuth on the erga.example.com Access application and configure the Bypass application for /api/health (preserving your identity providers and allow policies)",
        "• external agents: off",
        "• the settings' defaults: sharing with anyone with the link is off. A setting that an admin set on the server stays as it is",
        "• its 12 accounts: with single sign-on a person is known by their email address there. Each person takes their account at their first sign-in:",
        "  - by the address that you gave (--keep): ada (an admin), bo",
        "  - by the address that a run before gave: cy (an admin)",
        "  - by an address that Google (or the server's extra OIDC issuer) verified at their sign-in before: dee, eve",
        "  - with the organization's sign-in already: jo",
        "  - with no address: fay, gus, hal, ian, kit, lee. Erga has none for them (GitHub's sign-in gives none). Each stays, with its documents, and nobody signs in to it until a run gives its person's address: bun erga setup erga.example.com --keep <username>=<address>",
        "• with single sign-on, anyone your organization's sign-in admits can sign in as a user",
        "• I write the change into this clone's entry of erga.example.com, and deploy the newest commit of the branch that it tracks",
      ],
      accounts: [
        "by the address that you gave (--keep): ada (an admin), bo",
        "by the address that a run before gave: cy (an admin)",
        "by an address that Google (or the server's extra OIDC issuer) verified at their sign-in before: dee, eve",
        "with the organization's sign-in already: jo",
        "with no address: fay, gus, hal, ian, kit, lee. Erga has none for them (GitHub's sign-in gives none). Each stays, with its documents, and nobody signs in to it until a run gives its person's address: bun erga setup erga.example.com --keep <username>=<address>",
      ],
    },
  },
  {
    // The fix of a takeover: ada took her account at the organization's sign-in. ada2 has the same address from a
    // Google sign-in before. A row for ada2 would wait for whoever gets that address there under a new subject.
    name: "a second account with an address that is another's at the organization's sign-in is kept for nobody",
    args: RUN,
    seen: {
      ...admin({ SSO: ACCESS_SSO, SERVER_DEFAULTS: SSO_DEFAULTS }, [
        account("ada", { admin: true, sso: true, emails: ["ada@example.com"] }),
        account("ada2", { emails: ["ada@example.com"] }),
      ]),
      ...KEEPS,
    },
    says: {
      state: { at: "done" },
      accounts: [
        "with the organization's sign-in already: ada (an admin)",
        "with no address: ada2. Erga has none for them (GitHub's sign-in gives none). Each stays, with its documents, and nobody signs in to it until a run gives its person's address: bun erga setup erga.example.com --keep <username>=<address>",
      ],
    },
  },
  {
    name: "the rows are written: the move",
    args: [...RUN, ...ACCESS, "--keep", "ada=ada@example.com"],
    seen: admin({}, [account("ada", { admin: true, keeps: "ada@example.com" })]),
    says: { state: { at: "move", vars: ["SSO", "SERVER_DEFAULTS"], pages: null } },
  },
  {
    name: "a release that can't keep an account yet: the move first, the rows after it",
    args: [...RUN, ...ACCESS, "--keep", "ada=ada@example.com"],
    seen: admin(),
    says: { state: { at: "move", vars: ["SSO", "SERVER_DEFAULTS"], pages: null } },
  },
  {
    name: "the move to an issuer: the client's secret first",
    args: [...RUN, ...OIDC, "--keep", "ada=ada@example.com"],
    seen: { ...admin(), oidc: ENDPOINTS },
    says: { state: { at: "app", kind: "oidc" } },
  },
  {
    name: "the plan of the move to an issuer",
    args: [...RUN, ...OIDC],
    seen: {
      ...admin({}, [account("ada", { admin: true, emails: ["ada@example.com"] }), account("bo", { sso: true })]),
      oidc: ENDPOINTS,
      app: true,
      ...KEEPS,
    },
    says: {
      state: { at: "keep", rows: [{ login: "ada", email: "ada@example.com" }] },
      move: [
        "erga.example.com runs, with an admin. I will change it as you chose. Its accounts and its documents stay:",
        "• sign-in: from GitHub or Google sign-in to your organization's sign-in, at https://idp.example.com. After the deploy, Erga's gate, inside its Worker, lets in only who signs in there. GitHub and Google sign-in stop",
        "• the settings' defaults: sharing with anyone with the link is off. A setting that an admin set on the server stays as it is",
        "• its 2 accounts: with single sign-on a person is known by their email address there. Each person takes their account at their first sign-in:",
        "  - by an address that Google (or the server's extra OIDC issuer) verified at their sign-in before: ada (an admin)",
        "  - with the organization's sign-in already: bo",
        "• with single sign-on, anyone your organization's sign-in admits can sign in as a user",
        "• I write the change into this clone's entry of erga.example.com, and deploy the newest commit of the branch that it tracks",
      ],
    },
  },
  {
    name: "the plan of the move of an instance with one account: its 1 account",
    args: [...RUN, ...ACCESS, "--keep", "ada=ada@example.com"],
    seen: { ...admin(), ...KEEPS },
    says: {
      state: { at: "keep", rows: [{ login: "ada", email: "ada@example.com" }] },
      move: [
        "erga.example.com runs, with an admin. I will change it as you chose. Its accounts and its documents stay:",
        "• sign-in: from GitHub or Google sign-in to your organization's sign-in, with Cloudflare Access in front of erga.example.com (the team acme). After the deploy, Erga takes only a request with Access's proof for the application with your Audience tag. GitHub and Google sign-in stop",
        "• Cloudflare Access: I will enable Managed OAuth on the erga.example.com Access application and configure the Bypass application for /api/health (preserving your identity providers and allow policies)",
        "• the settings' defaults: sharing with anyone with the link is off. A setting that an admin set on the server stays as it is",
        "• its 1 account: with single sign-on a person is known by their email address there. Each person takes their account at their first sign-in:",
        "  - by the address that you gave (--keep): ada (an admin)",
        "• with single sign-on, anyone your organization's sign-in admits can sign in as a user",
        "• I write the change into this clone's entry of erga.example.com, and deploy the newest commit of the branch that it tracks",
      ],
    },
  },
  {
    name: "the move to an issuer that publishes no endpoints stops",
    args: [...RUN, ...OIDC],
    seen: { ...admin(), oidc: { why: `${ISSUER} publishes no OpenID configuration.` } },
    says: { state: { at: "stop", why: "https://idp.example.com publishes no OpenID configuration. Give another --issuer." } },
  },
  // ---------------------------------------------------------------- an instance with single sign-on already
  {
    name: "another Access application of the same team: the move, and the tag that Access has for the address",
    args: [...RUN, "--sign-in", "sso", "--team", "acme"],
    seen: { ...admin(withSso(ACCESS_SSO), [SIGNED, account("bo", { sso: true })]), accessAud: AUD_NEW },
    says: {
      answers: { aud: AUD_NEW },
      state: { at: "move", vars: ["SSO"], pages: null },
      move: [
        "erga.example.com runs, with an admin. I will change it as you chose. Its accounts and its documents stay:",
        "• sign-in: from another setting of the organization's sign-in to your organization's sign-in, with Cloudflare Access in front of erga.example.com (the team acme). After the deploy, Erga takes only a request with Access's proof for the application with your Audience tag",
        "• Cloudflare Access: I will enable Managed OAuth on the erga.example.com Access application and configure the Bypass application for /api/health (preserving your identity providers and allow policies)",
        "• its 2 accounts: with single sign-on a person is known by their email address there. Each person takes their account at their first sign-in:",
        "  - with the organization's sign-in already: ada (an admin), bo",
        "• I write the change into this clone's entry of erga.example.com, and deploy the newest commit of the branch that it tracks",
      ],
    },
  },
  {
    name: "another client of the same issuer: the move",
    args: [...RUN, "--sign-in", "sso", "--issuer", ISSUER, "--client", "erga-client-2"],
    seen: { ...admin(withSso(OIDC_SSO), [SIGNED, account("bo", { sso: true })]), oidc: ENDPOINTS, app: true },
    says: {
      state: { at: "move", vars: ["SSO"], pages: null },
      move: [
        "erga.example.com runs, with an admin. I will change it as you chose. Its accounts and its documents stay:",
        "• sign-in: from another setting of the organization's sign-in to your organization's sign-in, at https://idp.example.com. After the deploy, Erga's gate, inside its Worker, lets in only who signs in there",
        "• its 2 accounts: with single sign-on a person is known by their email address there. Each person takes their account at their first sign-in:",
        "  - with the organization's sign-in already: ada (an admin), bo",
        "• I write the change into this clone's entry of erga.example.com, and deploy the newest commit of the branch that it tracks",
      ],
    },
  },
  {
    name: "the same sign-in again, as the entry has it: nothing to do",
    args: [...RUN, ...OIDC],
    seen: { ...admin(withSso(OIDC_SSO), [SIGNED]), oidc: ENDPOINTS },
    says: { state: { at: "done" } },
  },
  {
    name: "the entry's issuer publishes no endpoints now, and the run names no sign-in: it is no answer of this run",
    args: RUN,
    seen: { ...admin(withSso(OIDC_SSO), [SIGNED]), oidc: { why: "no answer" } },
    says: { state: { at: "done" } },
  },
  {
    name: "another team's Cloudflare Access is another organization's sign-in: no move",
    args: [...RUN, "--sign-in", "sso", "--team", "other", "--aud", AUD_NEW],
    seen: admin(withSso(ACCESS_SSO), [SIGNED]),
    says: {
      state: {
        at: "stop",
        why: "erga.example.com signs people in at the Cloudflare Zero Trust team acme, and each account is known by its person's id there. Setup does not move it to another organization's sign-in: the accounts would have no person. It changes the Access application (--aud) of the same team, or the client (--client) of the same issuer.",
      },
    },
  },
  {
    name: "another issuer is another organization's sign-in: no move",
    args: [...RUN, "--sign-in", "sso", "--issuer", "https://login.example.net", "--client", "erga-client"],
    seen: { ...admin(withSso(OIDC_SSO), [SIGNED]), oidc: ENDPOINTS, app: true },
    says: {
      state: {
        at: "stop",
        why: "erga.example.com signs people in at https://idp.example.com, and each account is known by its person's id there. Setup does not move it to another organization's sign-in: the accounts would have no person. It changes the Access application (--aud) of the same team, or the client (--client) of the same issuer.",
      },
    },
  },
  {
    name: "from Cloudflare Access to an issuer: no move",
    args: [...RUN, ...OIDC],
    seen: { ...admin(withSso(ACCESS_SSO), [SIGNED]), oidc: ENDPOINTS, app: true },
    says: {
      state: {
        at: "stop",
        why: "erga.example.com signs people in at the Cloudflare Zero Trust team acme, and each account is known by its person's id there. Setup does not move it to another organization's sign-in: the accounts would have no person. It changes the Access application (--aud) of the same team, or the client (--client) of the same issuer.",
      },
    },
  },
  {
    name: "from an issuer to Cloudflare Access: no move",
    args: [...RUN, ...ACCESS],
    seen: admin(withSso(OIDC_SSO), [SIGNED]),
    says: {
      state: {
        at: "stop",
        why: "erga.example.com signs people in at https://idp.example.com, and each account is known by its person's id there. Setup does not move it to another organization's sign-in: the accounts would have no person. It changes the Access application (--aud) of the same team, or the client (--client) of the same issuer.",
      },
    },
  },
  {
    name: "--keep on an instance with single sign-on: the row of an account that has none",
    args: [...RUN, "--keep", "eve=eve@example.com"],
    seen: { ...admin(withSso(ACCESS_SSO), [SIGNED, account("eve")]), ...KEEPS },
    says: {
      state: { at: "keep", rows: [{ login: "eve", email: "eve@example.com" }] },
      accounts: ["by the address that you gave (--keep): eve", "with the organization's sign-in already: ada (an admin)"],
    },
  },
  {
    name: "--keep on a release that can't keep an account yet stops",
    args: [...RUN, "--keep", "eve=eve@example.com"],
    seen: admin(withSso(ACCESS_SSO), [SIGNED, account("eve")]),
    says: {
      state: {
        at: "stop",
        why: "The release that erga.example.com runs can't keep an account for its person yet (its database has no place for it). Deploy a newer release first (bun erga deploy erga.example.com), then run this again.",
      },
    },
  },
  // ---------------------------------------------------------------- a move that did not end
  {
    name: "the entry has a sign-in that the release lacks, and the run names none: it stops",
    args: RUN,
    seen: { ...admin(withSso(ACCESS_SSO)), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: PAGES } },
    says: {
      state: {
        at: "stop",
        why: "This clone's entry of erga.example.com has the single sign-on setting, and the release that runs does not: a run of setup did not end, or the entry changed by hand. Run setup again with the options of that change (it deploys the entry), or deploy the entry as it is: bun erga deploy erga.example.com --write-spec.",
      },
    },
  },
  {
    name: "the entry has a sign-in and pages that the release lacks: it stops and names both",
    args: RUN,
    seen: { ...admin(withSso(ACCESS_SSO)), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: "example.net" } },
    says: {
      state: {
        at: "stop",
        why: "This clone's entry of erga.example.com has the single sign-on setting and the documents' pages (example-pages.com), and the release that runs does not: a run of setup did not end, or the entry changed by hand. Run setup again with the options of that change (it deploys the entry), or deploy the entry as it is: bun erga deploy erga.example.com --write-spec.",
      },
    },
  },
  {
    name: "the entry has pages that the release lacks, and the run names none: it stops",
    args: RUN,
    seen: { ...admin(), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: "example.net" } },
    says: {
      state: {
        at: "stop",
        why: "This clone's entry of erga.example.com has the documents' pages (example-pages.com), and the release that runs does not: a run of setup did not end, or the entry changed by hand. Run setup again with the options of that change (it deploys the entry), or deploy the entry as it is: bun erga deploy erga.example.com --write-spec.",
      },
    },
  },
  {
    name: "the same sign-in options again end the move",
    args: [...RUN, ...ACCESS],
    seen: { ...admin(withSso(ACCESS_SSO)), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: PAGES } },
    says: { state: { at: "move", vars: ["SSO"], pages: null } },
  },
  {
    name: "the same --pages again ends the pages' move",
    args: [...RUN, "--pages", PAGES],
    seen: { ...admin(), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: "example.net" } },
    says: { state: { at: "move", vars: [], pages: "example-pages.com" } },
  },
  {
    name: "the sign-in options again, with pages that the release lacks too and no --pages: it stops",
    args: [...RUN, ...ACCESS],
    seen: { ...admin(withSso(ACCESS_SSO)), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: "example.net" } },
    says: {
      state: {
        at: "stop",
        why: "This clone's entry of erga.example.com has the single sign-on setting and the documents' pages (example-pages.com), and the release that runs does not: a run of setup did not end, or the entry changed by hand. Run setup again with the options of that change (it deploys the entry), or deploy the entry as it is: bun erga deploy erga.example.com --write-spec.",
      },
    },
  },
  {
    name: "the options of both again end the move of both",
    args: [...RUN, ...ACCESS, "--pages", PAGES],
    seen: { ...admin(withSso(ACCESS_SSO)), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: "example.net" } },
    says: { state: { at: "move", vars: ["SSO"], pages: "example-pages.com" } },
  },
  {
    name: "a move that did not end, and the address is in use now: it stops there",
    args: [...RUN, ...ACCESS],
    seen: {
      ...admin(withSso(ACCESS_SSO)),
      live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: PAGES },
      taken: "another Worker (shop) has its route",
    },
    says: {
      state: { at: "stop", why: "erga.example.com is in use: another Worker (shop) has its route. Free it, or choose another address." },
    },
  },
  {
    name: "a release that says no pages, or no release at all, lacks nothing",
    args: RUN,
    seen: { ...admin(withSso(ACCESS_SSO)), live: { version: null, healthy: true, signIn: "ok", sso: "", pages: "example.net" } },
    says: { state: { at: "done" } },
  },
  {
    name: "a release whose pages are not known lacks none",
    args: RUN,
    seen: { ...admin(), live: { version: "abc123", healthy: true, signIn: "ok", sso: "", pages: null } },
    says: { state: { at: "done" } },
  },
  // ---------------------------------------------------------------- the pages' address, and the deployer
  {
    name: "the pages' domain lacks its record and its route: the command makes them, and the plan says so",
    args: RUN,
    seen: { ...admin(), pagesAddress: { record: false, route: false, taken: null } },
    says: {
      state: { at: "pages" },
      move: [
        "erga.example.com runs, with an admin. I will change it as you chose. Its accounts and its documents stay:",
        "• the documents' pages are on example-pages.com, and that domain has no DNS record *.example-pages.com and no route *.example-pages.com/* to the Worker erga-example-com: no page answers there. I make what it lacks",
      ],
    },
  },
  {
    name: "the pages' domain lacks its route only",
    args: RUN,
    seen: { ...admin(), pagesAddress: { record: true, route: false, taken: null } },
    says: {
      state: { at: "pages" },
      move: [
        "erga.example.com runs, with an admin. I will change it as you chose. Its accounts and its documents stay:",
        "• the documents' pages are on example-pages.com, and that domain has no route *.example-pages.com/* to the Worker erga-example-com: no page answers there. I make what it lacks",
      ],
    },
  },
  {
    name: "with an admin too, a pages' route to another Worker is the user's to remove",
    args: RUN,
    seen: { ...admin(), pagesAddress: { record: false, route: false, taken: "shop" } },
    says: {
      state: {
        at: "stop",
        why: "*.example-pages.com/* sends requests to another Worker (shop), so the documents' pages do not answer on example-pages.com. Remove that route on Cloudflare, then run this again.",
      },
    },
  },
  {
    name: "the pages' address is whole though another Worker is named: nothing to do",
    args: RUN,
    seen: { ...admin(), pagesAddress: { record: true, route: true, taken: "shop" } },
    says: { state: { at: "done" } },
  },
  {
    name: "--deploys cloud on an instance with an admin and no deployer: the command installs it, and keeps the mode",
    args: ["--host", "cloudflare", "--deploys", "cloud"],
    seen: admin(),
    says: {
      state: { at: "deployer", do: "install" },
      deploys:
        "• a deployer (the Worker erga-example-com-deployer) in your account: it deploys by itself what the server's auto-deploy mode says. I do not change that mode (a server with no mode yet gets releases: each new release); --auto-deploy off|releases|commits sets another. It needs a token for two Workers only (erga-example-com and erga-example-com-deployer), which you make on Cloudflare and paste on the server: on its Deploy page (/admin/deploy)",
    },
  },
  {
    name: "an account that the login does not list is named by its id",
    args: ["--host", "cloudflare", "--deploys", "cloud"],
    seen: { ...admin(), choices: [{ id: LAB, name: "Example Lab" }], deployer: true },
    says: { state: { at: "deployer", do: "install" }, checks: ["Signed in to Cloudflare", `The account ${ORG} holds example.com`] },
  },
  {
    name: "--deploys local on an instance with a deployer: the command removes it",
    args: RUN,
    seen: { ...admin(), deployer: true, bound: true },
    says: { state: { at: "deployer", do: "remove" } },
  },
  {
    name: "the pages' address comes before the deployer",
    args: ["--host", "cloudflare", "--deploys", "cloud"],
    seen: { ...admin(), pagesAddress: { record: false, route: true, taken: null } },
    says: { state: { at: "pages" } },
  },
];
