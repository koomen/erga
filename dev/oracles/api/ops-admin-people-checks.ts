// Deep behavioral checks for server/operations/admin.ts wired into ops-admin-comments-laws.ts: sign_in and
// set_sign_in, people, analytics, set_user and set_access (who can sign in: the one rule, the one group, the list).
// Those of settings and set_setting, and the helpers, are in ops-admin-checks.ts.
// Survivors (faults planted by hand that change no answer): in analytics, a negative offset passed on (SQLite reads
// a negative OFFSET as 0); in people, the group as the last rule (the directory holds one rule at most: setting the
// group deletes every rule first, server/directory/access.ts).

import * as Effect from "effect/Effect";
import { Directory, KIND_LABEL, ROLE_LABEL } from "../../../server/directory/index.ts";
import { RULE_ENDS, type AuthOps } from "../../../server/identity/index.ts";
import { runOperation, type Caller } from "../../../server/operations/operation.ts";
import { SSO } from "../../../shared/sign-in.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { disposeServer } from "./fixtures.ts";
import { adminOp, askText, assert, makeAuthStatus, safe } from "./ops-admin-checks.ts";

export async function runAdminSignInPeopleAccessChecks(): Promise<void> {
  // 3. sign_in, set_sign_in, people, analytics, set_user, set_access
  const signInOp = adminOp("sign_in");
  const setSignInOp = adminOp("set_sign_in");
  const peopleOp = adminOp("people");
  const analyticsOp = adminOp("analytics");
  const setUserOp = adminOp("set_user");
  const setAccessOp = adminOp("set_access");

  // asks() checks for set_sign_in, set_user, set_access
  assert(
    askText(setSignInOp, { provider: "github", action: "clear", force: true }).includes("even if nobody"),
    "set_sign_in asks clear force"
  );
  assert(!askText(setSignInOp, { provider: "github", action: "clear" }).includes("even if nobody"), "set_sign_in asks clear no force");
  assert(askText(setSignInOp, { provider: "google", action: "discard" }).includes("Discard the Google"), "set_sign_in asks discard");
  assert(
    askText(setSignInOp, { provider: "google", action: "on", proceed: true }).includes("Google on") &&
      askText(setSignInOp, { provider: "google", action: "on", proceed: true }).includes("usernames rule"),
    "set_sign_in asks on+proceed"
  );
  assert(askText(setSignInOp, { provider: "unknown", action: "off" }).includes("GitHub"), "set_sign_in asks fallback provider");

  assert(
    askText(setUserOp, { action: "add", handle: "carol" }) === "Add the user carol with the role none",
    "set_user asks add default role"
  );
  assert(
    askText(setUserOp, { action: "add", handle: "carol", role: "admin" }) === "Add the user carol with the role admin",
    "set_user asks add role"
  );
  assert(
    askText(setUserOp, { action: "remove", login: "bob" }) === "Take the user bob off the list of people who can sign in",
    "set_user asks remove login"
  );
  assert(
    askText(setUserOp, { action: "role", login: "bob", role: "admin" }) === "Change the role of the user bob to admin",
    "set_user asks role login"
  );

  assert(askText(setAccessOp, { action: "public", on: true }) == "Turn link sharing on for the whole server", "set_access asks public on");
  // Off deletes every share link at one click: the question says so.
  assert(
    askText(setAccessOp, { action: "public", on: false }) == "Turn link sharing off for the whole server: this deletes every share link",
    "set_access asks public off, and says that the links go"
  );
  // Back to its default is off wherever the deploy gave no other default: the question says what that deletes.
  assert(
    askText(adminOp("set_setting"), { key: "public_sharing", reset: true }) ==
      "Put the server's setting public_sharing back to its default: if that turns it off, this deletes every share link",
    `set_setting asks a reset of public_sharing: ${askText(adminOp("set_setting"), { key: "public_sharing", reset: true })}`
  );
  assert(
    askText(adminOp("set_setting"), { key: "feedback", reset: true }) == "Put the server's setting feedback back to its default",
    "a reset of another setting says nothing of links"
  );
  assert(
    askText(setAccessOp, { action: "sign_in", rule: "anyone" }) === "Let anyone sign in to the server",
    "set_access asks sign_in anyone"
  );
  assert(
    askText(setAccessOp, { action: "sign_in", rule: "group" }) ===
      "Let only the members of the group sign in to the server: a share with everyone that a document kept while anyone could sign in counts again",
    "set_access asks sign_in group, and says that kept shares with everyone count again"
  );
  assert(
    askText(setAccessOp, { action: "sign_in", rule: "people", proceed: true }) ===
      "Let only the listed people sign in to the server: a share with everyone that a document kept while anyone could sign in counts again, and let new users choose their usernames if that stops the usernames rule",
    "set_access asks sign_in people+proceed, and says that kept shares with everyone count again"
  );
  assert(
    !askText(setAccessOp, { action: "sign_in", rule: "anyone", proceed: true }).includes("counts again"),
    "letting anyone sign in makes no kept share count"
  );
  assert(askText(setAccessOp, { action: "sign_in", rule: "everyone" }).includes("everyone"), "set_access asks an unknown rule by its name");
  assert(
    askText(setAccessOp, { action: "group", kind: "workspace", value: "example.com" }) ===
      "Make workspace example.com the group whose members can sign in",
    "set_access asks group"
  );
  assert(
    askText(setAccessOp, { action: "group", kind: "github_org", value: "example-org", proceed: true }).includes("usernames rule"),
    "set_access asks group+proceed"
  );
  assert(askText(setAccessOp, { action: "group" }) === "Take away the group whose members can sign in", "set_access asks no group");
  assert(
    askText(setAccessOp, { action: "group", kind: "workspace", value: "", proceed: true }).startsWith("Take away the group") &&
      askText(setAccessOp, { action: "group", proceed: true }).includes("usernames rule"),
    "set_access asks no group+proceed"
  );

  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await s.dir.users.signedIn("cara", "Cara", { create: true });
    await s.sql.run("UPDATE users SET access = NULL WHERE login IN ('bob', 'cara')");
    s.dir.users.forget("bob");
    s.dir.users.forget("cara");
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));

    // auth missing -> 404
    const baseCaller: Caller = { dir: s.dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: s.platform };
    const missingRule = await safe(() => Effect.runPromise(setAccessOp.beforeAsk!({ action: "sign_in" }, baseCaller)));
    assert(
      !missingRule.ok && missingRule.status === 400 && missingRule.message === "sign_in needs rule.",
      "no sign-in question without a rule"
    );
    const noAuth = await safe(() => runOperation(signInOp, {}, baseCaller));
    assert(!noAuth.ok && noAuth.status === 404 && noAuth.message.includes("aren't reachable"), "sign_in without auth 404");

    // sign_in gate mode
    const gateAuth = {
      status: () => Effect.succeed({ mode: "gate" as const }),
    } as unknown as AuthOps;
    const gateRes = (await runOperation(signInOp, {}, { ...baseCaller, auth: gateAuth })) as { mode: string; note: string };
    assert(gateRes.mode === "gate" && gateRes.note.includes("gate"), "sign_in gate mode");

    // sign_in oauth mode (exercise page/deploy, dev true/false, pending with/without test, updatedVia present/absent)
    const calls = { provider: [] as unknown[], clear: [] as unknown[], discard: [] as unknown[] };
    const oauthAuth = {
      status: () =>
        Effect.succeed({
          mode: "oauth" as const,
          providers: ["github"],
          apps: {
            github: makeAuthStatus("github", {
              source: "page",
              dev: true,
              withPage: true,
              withPageVia: true,
              withPending: true,
              withTest: true,
            }),
            google: makeAuthStatus("google", {
              source: "deploy",
              dev: false,
              withPage: true,
              withPageVia: false,
              withPending: true,
              withTest: false,
            }),
          },
        }),
      setProvider: (_w: unknown, p: string, on: boolean) =>
        Effect.sync(() => {
          calls.provider = [p, on];
          return on ? ["github", p] : [];
        }),
      discard: (_w: unknown, p: string) =>
        Effect.sync(() => {
          calls.discard = [p];
          return { discarded: true };
        }),
      clear: (_w: unknown, force: boolean, p: string) =>
        Effect.sync(() => {
          calls.clear = [force, p];
          return { cleared: true, force };
        }),
    } as unknown as AuthOps;
    const oauthRes = (await runOperation(signInOp, {}, { ...baseCaller, auth: oauthAuth })) as {
      mode: string;
      providersOn: string[];
      github: Record<string, unknown>;
      google: Record<string, unknown>;
      note: string;
    };
    assert(
      oauthRes.mode === "oauth" && oauthRes.providersOn[0] === "github" && oauthRes.note.includes("/admin/auth"),
      "sign_in oauth header"
    );
    assert(oauthRes.github.clientIdFrom === "/admin/auth" && oauthRes.github.localDevelopment === true, "signInOf page + dev");
    const ghPage = oauthRes.github.setOnPage as Record<string, unknown>;
    const ghPend = oauthRes.github.waitingForTestSignIn as Record<string, unknown>;
    assert(ghPage.updatedVia === "web" && ghPend.check === "pending ready" && ghPend.lastTest != null, "signInOf github page/pending");
    assert(oauthRes.google.clientIdFrom === "the deploy" && oauthRes.google.localDevelopment === undefined, "signInOf deploy + !dev");
    const goPage = oauthRes.google.setOnPage as Record<string, unknown>;
    const goPend = oauthRes.google.waitingForTestSignIn as Record<string, unknown>;
    assert(!("updatedVia" in goPage) && goPend.lastTest === null, "signInOf google omits updatedVia & null lastTest");

    // Also test null page & null pending
    const emptyOauthAuth = {
      ...oauthAuth,
      status: () =>
        Effect.succeed({
          mode: "oauth" as const,
          providers: [],
          apps: {
            github: makeAuthStatus("github", { withPage: false, withPending: false }),
            google: makeAuthStatus("google", { withPage: false, withPending: false }),
          },
        }),
    } as unknown as AuthOps;
    const emptyRes = (await runOperation(signInOp, {}, { ...baseCaller, auth: emptyOauthAuth })) as {
      github: { setOnPage: unknown; waitingForTestSignIn: unknown };
    };
    assert(emptyRes.github.setOnPage === null && emptyRes.github.waitingForTestSignIn === null, "signInOf null page/pending");

    // set_sign_in validation & keepsUsernames with github usernames rule
    await s.platform.own.put("auth:providers", { github: true, google: false });
    const ghOnlyPlatform = {
      ...s.platform,
      directory: s.dir,
    } as unknown as Caller["platform"];
    const adaAuth: Caller = { ...baseCaller, platform: ghOnlyPlatform, auth: oauthAuth };

    const badProv = await safe(() => runOperation(setSignInOp, { provider: "nope", action: "on" }, adaAuth));
    assert(!badProv.ok && badProv.status === 400 && badProv.message.includes('"github" or "google"'), "set_sign_in invalid provider 400");
    const badAct = await safe(() => runOperation(setSignInOp, { provider: "github", action: "bogus" }, adaAuth));
    assert(
      !badAct.ok && badAct.status === 400 && badAct.message === "action: on, off, clear, discard or skip_test.",
      "set_sign_in invalid action 400"
    );

    await Effect.runPromise(s.dir.config.set(adaAuth.who, "usernames", "github"));
    // Turning google on while usernames="github" -> 428!
    const googleOnBlocked = await safe(() => runOperation(setSignInOp, { provider: "google", action: "on" }, adaAuth));
    assert(
      !googleOnBlocked.ok && googleOnBlocked.status === 428 && googleOnBlocked.message === RULE_ENDS.github,
      "set_sign_in google on 428"
    );
    // Turning github off while usernames="github" -> 428!
    const githubOffBlocked = await safe(() => runOperation(setSignInOp, { provider: "github", action: "off" }, adaAuth));
    assert(!githubOffBlocked.ok && githubOffBlocked.status === 428, "set_sign_in github off 428");
    // Turning google off while only github is on & usernames="github" keeps github on -> NO 428!
    const googleOffOk = (await runOperation(setSignInOp, { provider: "google", action: "off" }, adaAuth)) as {
      providersOn: string[];
    };
    assert(
      Array.isArray(googleOffOk.providersOn) && (await s.dir.config.get("usernames")) === "github",
      "turning already-off google off keeps github rule"
    );
    // Turning google on with proceed: true -> succeeds, sets provider, resets usernames to choose
    const googleOnOk = (await runOperation(setSignInOp, { provider: "google", action: "on", proceed: true }, adaAuth)) as {
      providersOn: string[];
    };
    assert(googleOnOk.providersOn.includes("google") && calls.provider[0] === "google" && calls.provider[1] === true, "set_sign_in on ok");
    assert((await s.dir.config.get("usernames")) === "choose", "set_sign_in proceed resets usernames");

    // SSO mode: keepsUsernames leaves ways unchanged (doesn't throw 428 when usernames="email")
    const ssoPlatform = {
      ...s.platform,
      directory: s.dir,
      signIn: { mode: "gate" as const, provider: SSO, kind: "access" as const },
    } as unknown as Caller["platform"];
    await Effect.runPromise(s.dir.config.set(adaAuth.who, "usernames", "email"));
    const ssoOff = (await runOperation(setSignInOp, { provider: "github", action: "off" }, { ...adaAuth, platform: ssoPlatform })) as {
      providersOn: string[];
    };
    assert(Array.isArray(ssoOff.providersOn) && (calls.provider[1] as unknown) === false, "set_sign_in sso keeps email rule");
    assert((await s.dir.config.get("usernames")) === "email", "sso set_sign_in does not flip usernames");

    // discard & clear (force true vs false)
    const disc = (await runOperation(setSignInOp, { provider: "github", action: "discard" }, adaAuth)) as {
      provider: string;
      discarded: boolean;
    };
    assert(disc.provider === "github" && disc.discarded === true && calls.discard[0] === "github", "set_sign_in discard");
    const clrFalse = (await runOperation(setSignInOp, { provider: "google", action: "clear" }, adaAuth)) as {
      provider: string;
      force: boolean;
    };
    assert(clrFalse.provider === "google" && clrFalse.force === false && calls.clear[0] === false, "set_sign_in clear default force false");
    const clrTrue = (await runOperation(setSignInOp, { provider: "google", action: "clear", force: true }, adaAuth)) as {
      provider: string;
      force: boolean;
    };
    assert(clrTrue.provider === "google" && clrTrue.force === true && (calls.clear[0] as unknown) === true, "set_sign_in clear force true");

    // set_user: add (waiting person + existing user), role (person + login), remove (person), validation
    const badUserAct = await safe(() => runOperation(setUserOp, { action: "nope" }, baseCaller));
    assert(
      !badUserAct.ok && badUserAct.status === 400 && badUserAct.message === "action: add, role or remove.",
      "set_user bad action exact"
    );
    const missHandle = await safe(() => runOperation(setUserOp, { action: "add", provider: "github", role: "user" }, baseCaller));
    assert(!missHandle.ok && missHandle.status === 400 && missHandle.message === "add needs handle.", "set_user add missing handle");
    const emptyHandle = await safe(() =>
      runOperation(setUserOp, { action: "add", provider: "github", handle: "", role: "user" }, baseCaller)
    );
    assert(!emptyHandle.ok && emptyHandle.status === 400, "set_user add empty handle");

    const handles = ["amy@example.com", "bad email", "bea@example.com"];
    const batch = { action: "add", provider: "google", role: "user", handle: handles };
    for (const role of ["user", "admin"]) {
      const question = askText(setUserOp, { ...batch, role });
      assert(question === `Add 3 users with the role ${role}: amy@example.com, bad email, bea@example.com`, `wrong approval: ${question}`);
    }
    const added = (await runOperation(setUserOp, batch, baseCaller)) as { results: { handle: string; error?: string }[] };
    assert(
      added.results.map((r) => r.handle).join() === handles.join() && !!added.results[1].error,
      "set_user reports each result in order"
    );
    const listed = (await runOperation(peopleOp, {}, baseCaller)) as { users: { handle?: string; role: string }[] };
    assert(
      handles.every((h, i) => listed.users.some((u) => u.handle === h && u.role === "user") === (i !== 1)),
      "one refusal does not lose the other users"
    );
    // Add waiting invite (via mcp so addedVia is populated!)
    const adaVia: Caller = { ...baseCaller, who: { login: "ada", admin: true, via: "mcp" } };
    const addedPerson = (await runOperation(
      setUserOp,
      { action: "add", provider: "github", handle: "newhandle", role: "user" },
      adaVia
    )) as {
      person: { person: number; waiting: boolean; role: string; roleLabel: string; addedVia?: string };
      user?: unknown;
      note?: string;
    };
    assert(
      addedPerson.person.waiting === true && addedPerson.person.role === "user" && addedPerson.person.roleLabel === ROLE_LABEL.user,
      "set_user add person"
    );
    assert(addedPerson.person.addedVia === "mcp" && !("user" in addedPerson), "set_user add person addedVia & omits user");

    const waiting = addedPerson.person.person;
    for (const [args, text] of [
      [{ action: "remove", person: waiting }, "Remove the waiting invite newhandle"],
      [{ action: "role", person: waiting, role: "admin" }, "Change the role of the user newhandle to admin"],
    ] as const) {
      const display = await Effect.runPromise(setUserOp.beforeAsk!(args, baseCaller));
      assert(askText(setUserOp, display) === text, "set_user resolves the waiting account for approval");
    }
    // Change role on waiting person
    const personRole = (await runOperation(
      setUserOp,
      { action: "role", person: addedPerson.person.person, role: "admin" },
      baseCaller
    )) as { person: number; role: string; waiting: boolean };
    assert(
      personRole.person === addedPerson.person.person && personRole.role === "admin" && personRole.waiting === true,
      "set_user role person"
    );
    // A person named with a login too: the person's role is the one set, and the answer is the person.
    const personAndLogin = (await runOperation(
      setUserOp,
      { action: "role", person: addedPerson.person.person, login: "bob", role: "admin" },
      baseCaller
    )) as { person?: number; role: string };
    assert(personAndLogin.person === addedPerson.person.person, "set_user role takes the person when a login is named too");

    // Add an existing user (bob has verified google email) -> returns { user } without { person }
    await Effect.runPromise(
      s.dir.identities.link("bob", {
        provider: "google",
        subject: "bob-go-sub",
        handle: "bob@example.com",
        name: "Bob",
        emails: [{ email: "bob@example.com", verified: true }],
      })
    );
    const addedUser = (await runOperation(
      setUserOp,
      { action: "add", provider: "google", handle: "bob@example.com", role: "user" },
      adaVia
    )) as {
      user: { login: string; role: string; addedVia?: string };
      person?: unknown;
      note?: string;
    };
    assert(addedUser.user.login === "bob" && !("person" in addedUser), "set_user add existing user");
    // Exercise set_user add with and without r.note
    const noteDir = (note?: string) =>
      Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
        people: Object.assign(Object.create(Object.getPrototypeOf(s.dir.people)), s.dir.people, {
          addUser: () =>
            Effect.succeed({
              user: {
                login: "bob",
                name: "Bob",
                role: "user",
                access: "user",
                bootstrap: false,
                created: 1000,
                addedBy: "ada",
                addedVia: "mcp",
                lastSeen: 2000,
              },
              ...(note ? { note } : {}),
            }),
        }),
      }) as Directory;
    // A directory failure is not an individual refusal. Never attempt the next account.
    const broken = noteDir();
    const failure = new Error("directory unavailable");
    const attempted: unknown[] = [];
    broken.people.addUser = (_by, { handle }) =>
      Effect.suspend(() => {
        attempted.push(handle);
        return attempted.length === 2 ? Effect.die(failure) : Effect.succeed({ note: "already listed" });
      });
    const stopped = await safe(() => runOperation(setUserOp, batch, { ...baseCaller, dir: broken }));
    assert(
      !stopped.ok && stopped.err === failure && attempted.join() === handles.slice(0, 2).join(),
      "batch must stop and propagate directory failures"
    );
    const withNote = (await runOperation(
      setUserOp,
      { action: "add", provider: "google", handle: "bob@example.com", role: "user" },
      { ...adaVia, dir: noteDir("already a user") }
    )) as { user: { added: string | null; addedVia?: string }; note?: string };
    assert(
      withNote.note === "already a user" && withNote.user.added !== null && withNote.user.addedVia === "mcp",
      "set_user add includes note & userOf created/addedVia"
    );
    const noNote = (await runOperation(
      setUserOp,
      { action: "add", provider: "google", handle: "bob@example.com", role: "user" },
      { ...adaVia, dir: noteDir() }
    )) as { note?: string };
    assert(!("note" in noNote), "set_user add omits absent note");

    // people: includes admin (ada), explicit-access user (bob), waiting invite (newhandle), EXCLUDES non-explicit non-admin (cara)!
    const addedRule = (await runOperation(setAccessOp, { action: "group", kind: "workspace", value: "example.com" }, adaVia)) as {
      id: number;
      who: string;
      added: string | null;
      addedVia?: string;
    };
    assert(
      addedRule.who === `${KIND_LABEL.workspace}: example.com` && addedRule.added !== null && addedRule.addedVia === "mcp",
      "ruleOf fields"
    );

    const ppl = (await runOperation(peopleOp, {}, baseCaller)) as {
      users: {
        login?: string;
        person?: number;
        accounts?: { provider: string; handle: string }[];
        added?: string | null;
        addedVia?: string;
      }[];
      group: { id: number; kind: string; value: string; added: string | null; addedVia?: string } | null;
      signIn: string;
      publicSharing: boolean;
    };
    // The one group and the one rule (people, as a server starts: the group is set, and doesn't decide yet).
    assert(
      ppl.group?.id === addedRule.id && ppl.group.kind === "workspace" && ppl.group.value === "example.com" && ppl.group.addedVia === "mcp",
      "people answers the one group"
    );
    assert(ppl.signIn === "people" && ppl.publicSharing === (await s.dir.sharing()), "people answers the rule and public sharing");
    assert(!("rules" in ppl) && !("anyoneSignIn" in ppl), "people answers no list of rules and no open sign-in flag");
    const pplAda = ppl.users.find((u) => u.login === "ada");
    const pplBob = ppl.users.find((u) => u.login === "bob");
    const pplCara = ppl.users.find((u) => u.login === "cara");
    const pplWait = ppl.users.find((u) => u.person === addedPerson.person.person);
    assert(Boolean(pplAda) && Boolean(pplBob) && !pplCara && Boolean(pplWait), "people filters admin || access + waiting");
    assert(Array.isArray(pplAda!.accounts) && pplAda!.accounts.length === 0, "ada has empty accounts fallback");
    assert(
      pplBob!.accounts?.some((a) => a.provider === "google" && a.handle === "bob@example.com"),
      "bob includes linked identity"
    );

    // Also verify people formatting when user/rule has created: null and no addedVia
    const nullMetaDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      users: {
        actsAsAdmin: async () => true,
        list: () =>
          Effect.succeed([
            {
              login: "ada",
              name: "Ada",
              role: "admin",
              access: false,
              bootstrap: true,
              created: null,
              addedBy: null,
              addedVia: null,
              lastSeen: null,
            },
          ]),
      },
      people: {
        list: () =>
          Effect.succeed([{ id: 42, provider: "github", handle: "w", role: "user", created: 1000, addedBy: "ada", addedVia: null }]),
      },
      identities: { byLogin: async () => new Map() },
      rules: {
        list: () => Effect.succeed([{ id: 1, kind: "workspace", value: "example.com", created: null, addedBy: "ada", addedVia: null }]),
        suggestions: () => Effect.succeed([]),
      },
    }) as Directory;
    const pplNull = (await runOperation(peopleOp, {}, { ...baseCaller, dir: nullMetaDir })) as {
      users: Record<string, unknown>[];
      group: Record<string, unknown>;
    };
    assert(pplNull.users[0]!.added === null && !("addedVia" in pplNull.users[0]!), "userOf null created & no addedVia");
    assert(!("addedVia" in pplNull.users[1]!), "personOf no addedVia");
    assert(pplNull.group.added === null && !("addedVia" in pplNull.group), "ruleOf null created & no addedVia");

    // set_user remove with a login: takes a listed user off the list (their account stays); never an admin
    const rmUser = (await runOperation(setUserOp, { action: "remove", login: "BOB" }, baseCaller)) as { login: string; role: string };
    assert(rmUser.login === "bob" && rmUser.role === "user", "set_user remove login answers the user");
    const bobNow = await s.dir.users.get("bob", { fresh: true });
    assert(Boolean(bobNow) && !bobNow!.access, "set_user remove login unlists, and keeps the account");
    assert(!(await s.dir.maySignIn(bobNow!, { fresh: true })), "an unlisted user can't sign in while the listed people do");
    const pplAfter = (await runOperation(peopleOp, {}, baseCaller)) as { users: { login?: string }[] };
    assert(!pplAfter.users.some((u) => u.login === "bob"), "people no longer lists the removed user");
    const rmAdmin = await safe(() => runOperation(setUserOp, { action: "remove", login: "ada" }, baseCaller));
    assert(!rmAdmin.ok && rmAdmin.status === 403 && rmAdmin.message.includes("is an admin"), "set_user remove refuses an admin");
    assert((await s.dir.users.get("ada", { fresh: true }))?.role === "admin", "the refused admin stays one");
    const rmNobody = await safe(() => runOperation(setUserOp, { action: "remove", login: "nobody" }, baseCaller));
    assert(!rmNobody.ok && rmNobody.status === 404, "set_user remove unknown login 404");
    const rmNeither = await safe(() => runOperation(setUserOp, { action: "remove" }, baseCaller));
    assert(
      !rmNeither.ok && rmNeither.status === 400 && rmNeither.message === "remove needs person.",
      "set_user remove needs a login or a person"
    );

    // Remove waiting person
    const rmPerson = (await runOperation(setUserOp, { action: "remove", person: addedPerson.person.person }, baseCaller)) as {
      removed: { person: number };
    };
    assert(rmPerson.removed.person === addedPerson.person.person, "set_user remove person");

    // analytics: list="active" with negative offset clamped to 0, valid days=7 vs invalid days=999 -> 30, note non-empty
    const aActive = (await runOperation(analyticsOp, { list: "active", offset: -5, limit: 5 }, baseCaller)) as { people: unknown[] };
    assert(Array.isArray(aActive.people), "analytics active list");
    const a7 = (await runOperation(analyticsOp, { days: 7 }, baseCaller)) as { days: unknown[]; note: string };
    const aDefault = (await runOperation(analyticsOp, { days: 999 }, baseCaller)) as { days: unknown[]; note: string };
    assert(a7.days.length === 7 && aDefault.days.length === 30 && a7.note.includes("UTC"), "analytics span 7 vs default 30 & note");
    // A plain merge a room counted (page-runtime/room/collab.ts, adopted): by day and document, in the span asked.
    const today = new Date().toISOString().slice(0, 10);
    await s.dir.activity.mergeFellBack("doc-a");
    await s.dir.activity.mergeFellBack("doc-a");
    await s.dir.activity.mergeFellBack("doc-b", Date.now() - 10 * 86_400_000);
    await s.dir.activity.mergeFellBack("doc-c", Date.now() - 7 * 86_400_000);
    type Fell = { mergeFallbacks: { date: string; document: string; n: number }[] };
    const f7 = (await runOperation(analyticsOp, { days: 7 }, baseCaller)) as Fell;
    const f30 = (await runOperation(analyticsOp, { days: 30 }, baseCaller)) as Fell;
    assert(
      JSON.stringify(f7.mergeFallbacks) === JSON.stringify([{ date: today, document: "doc-a", n: 2 }]) &&
        f30.mergeFallbacks.map((f) => `${f.document}:${f.n}`).join() === "doc-a:2,doc-c:1,doc-b:1",
      `analytics counts plain merges by day and document in its span (${JSON.stringify(f7.mergeFallbacks)})`
    );
    // (Which documents fell back is the admin's to read: the store refuses anyone else, whatever the page asks.)
    const notAdmin = await safe(() => Effect.runPromise(s.dir.activity.mergeFallbacks({ login: "bob" }, 30)));
    assert(!notAdmin.ok && notAdmin.message.includes("Only an admin"), "merge fallbacks refuse a person who is not an admin");

    // set_access: keepsUsernames on group (the same, another Workspace, a GitHub organization, none), sign_in, public, validation
    await s.platform.own.put("auth:providers", { github: false, google: true });
    const googlePlatform = {
      ...s.platform,
      directory: s.dir,
    } as unknown as Caller["platform"];
    const adaGo: Caller = { ...baseCaller, platform: googlePlatform };
    const groupNow = async () => (await s.dir.rules.all({ fresh: true })).map((r) => `${r.kind}:${r.value}`).join();
    const usernames = () => s.dir.config.get("usernames", { fresh: true });

    // While the listed people sign in, the group doesn't decide: a change to it asks nothing
    await Effect.runPromise(s.dir.config.set(adaGo.who, "usernames", "email"));
    const idle = await safe(() => runOperation(setAccessOp, { action: "group", kind: "github_org", value: "idle-org" }, adaGo));
    assert(idle.ok && (await groupNow()) === "github_org:idle-org", "the group changes with no question while it doesn't decide");
    await runOperation(setAccessOp, { action: "group", kind: "workspace", value: "example.com" }, adaGo);

    // set_access sign_in=group: with the Workspace group, usernames="email" applies
    const toGroup = (await runOperation(setAccessOp, { action: "sign_in", rule: "group" }, adaGo)) as {
      signIn: string;
      before: string;
      publicSharing: boolean;
    };
    assert(
      toGroup.signIn === "group" && toGroup.before === "people" && typeof toGroup.publicSharing === "boolean",
      "set_access sign_in group"
    );
    assert((await s.dir.signIn({ fresh: true })) === "group", "set_access sign_in sets the rule");
    await Effect.runPromise(s.dir.config.set(adaGo.who, "usernames", "email"));

    // The same group again should NOT trigger 428, and is the same rule
    const sameGroup = (await runOperation(setAccessOp, { action: "group", kind: "workspace", value: "EXAMPLE.COM" }, adaGo)) as {
      id: number;
    };
    const oneGroup = (await s.dir.rules.all({ fresh: true }))[0]!;
    assert(sameGroup.id === oneGroup.id && (await groupNow()) === "workspace:example.com", "the same group again changes nothing");

    // Another Workspace takes the group's place: still one Workspace, so the usernames rule holds and nothing asks
    const otherWs = (await runOperation(setAccessOp, { action: "group", kind: "workspace", value: "other.example.com" }, adaGo)) as {
      kind: string;
      value: string;
    };
    assert(otherWs.kind === "workspace" && otherWs.value === "other.example.com", "another workspace answers the rule");
    assert((await groupNow()) === "workspace:other.example.com", "another workspace takes the place of the group before it");
    assert((await usernames()) === "email", "another workspace keeps the usernames rule");

    // A GitHub organization as the group stops the rule: 428 unless proceed: true, and the group stays until then
    const orgBlocked = await safe(() => runOperation(setAccessOp, { action: "group", kind: "github_org", value: "other-org" }, adaGo));
    assert(!orgBlocked.ok && orgBlocked.status === 428 && orgBlocked.message === RULE_ENDS.email, "github_org group 428");
    assert((await groupNow()) === "workspace:other.example.com" && (await usernames()) === "email", "a blocked group changes nothing");
    const orgOk = (await runOperation(setAccessOp, { action: "group", kind: "github_org", value: "other-org", proceed: true }, adaGo)) as {
      id: number;
      kind: string;
    };
    assert(orgOk.kind === "github_org" && (await usernames()) === "choose", "github_org group proceed");
    assert((await groupNow()) === "github_org:other-org", "one group at most after the change");

    // Restore the Workspace group and the email rule, then taking the group away (no value) triggers 428!
    await runOperation(setAccessOp, { action: "group", kind: "workspace", value: "example.com" }, adaGo);
    await Effect.runPromise(s.dir.config.set(adaGo.who, "usernames", "email"));
    for (const none of [{}, { kind: "workspace", value: "  " }, { kind: "workspace" }]) {
      const clearBlocked = await safe(() => runOperation(setAccessOp, { action: "group", ...none }, adaGo));
      assert(!clearBlocked.ok && clearBlocked.status === 428 && clearBlocked.message === RULE_ENDS.email, "no group 428");
      assert((await groupNow()) === "workspace:example.com" && (await usernames()) === "email", "a blocked clearing changes nothing");
    }
    const clearedOk = await runOperation(setAccessOp, { action: "group", proceed: true }, adaGo);
    assert(JSON.stringify(clearedOk) === '{"group":null}', "no group answers group: null");
    assert((await groupNow()) === "" && (await usernames()) === "choose", "no group proceed clears the group and the usernames rule");
    const pplNone = (await runOperation(peopleOp, {}, adaGo)) as { group: unknown; signIn: string };
    assert(pplNone.group === null && pplNone.signIn === "group", "people answers no group while the rule is group");
    // Only the group's members sign in, and there is no group: admins alone
    const caraNow = (await s.dir.users.get("cara", { fresh: true }))!;
    assert(!(await s.dir.maySignIn(caraNow, { fresh: true })), "the rule group with no group lets no user in");
    assert(await s.dir.maySignIn((await s.dir.users.get("ada", { fresh: true }))!, { fresh: true }), "an admin signs in with no group");
    // No group to take away: the same answer, no question, no error
    const clearedAgain = await runOperation(setAccessOp, { action: "group" }, adaGo);
    assert(JSON.stringify(clearedAgain) === '{"group":null}', "no group again answers group: null");
    // A user never takes the group away
    await runOperation(setAccessOp, { action: "group", kind: "workspace", value: "example.com" }, adaGo);
    const userClears = await safe(() => runOperation(setAccessOp, { action: "group" }, { ...adaGo, who: { login: "cara" }, name: "Cara" }));
    assert(!userClears.ok && userClears.status === 403 && (await groupNow()) === "workspace:example.com", "a user can't clear the group");

    // set_access sign_in=anyone (or people) triggers 428 without proceed, succeeds with proceed: true and returns before
    await Effect.runPromise(s.dir.config.set(adaGo.who, "usernames", "email"));
    for (const rule of ["anyone", "people"]) {
      const any428 = await safe(() => runOperation(setAccessOp, { action: "sign_in", rule }, adaGo));
      assert(!any428.ok && any428.status === 428 && any428.message === RULE_ENDS.email, `set_access sign_in ${rule} 428`);
      assert((await s.dir.signIn({ fresh: true })) === "group" && (await usernames()) === "email", "a blocked rule changes nothing");
    }
    // The setting itself asks the same, in every spelling it takes
    for (const value of ["anyone", " Anyone ", "PEOPLE"]) {
      const set428 = await safe(() => runOperation(adminOp("set_setting"), { key: "sign_in", value }, adaGo));
      assert(!set428.ok && set428.status === 428 && set428.message === RULE_ENDS.email, `set_setting sign_in ${JSON.stringify(value)} 428`);
      assert((await s.dir.signIn({ fresh: true })) === "group" && (await usernames()) === "email", "a blocked setting changes nothing");
    }
    const anyOk = (await runOperation(setAccessOp, { action: "sign_in", rule: "anyone", proceed: true }, adaGo)) as {
      signIn: string;
      before: string;
    };
    assert(anyOk.signIn === "anyone" && anyOk.before === "group", "set_access sign_in returns before");
    assert((await usernames()) === "choose" && (await s.dir.signIn({ fresh: true })) === "anyone", "set_access sign_in proceed");
    assert(await s.dir.maySignIn(caraNow, { fresh: true }), "anyone signs in under the rule anyone");

    // set_access error messages exact
    const badRuleMsg = await safe(() => runOperation(setAccessOp, { action: "sign_in", rule: "everyone" }, adaGo));
    assert(
      !badRuleMsg.ok && badRuleMsg.status === 400 && badRuleMsg.message === "rule: anyone, group, people.",
      "set_access sign_in exact error"
    );
    const noRuleMsg = await safe(() => runOperation(setAccessOp, { action: "sign_in" }, adaGo));
    assert(!noRuleMsg.ok && noRuleMsg.status === 400 && noRuleMsg.message === "sign_in needs rule.", "set_access sign_in needs rule");
    assert((await s.dir.signIn({ fresh: true })) === "anyone", "a refused rule changes nothing");
    const noKindMsg = await safe(() => runOperation(setAccessOp, { action: "group", value: "example.com" }, adaGo));
    assert(!noKindMsg.ok && noKindMsg.status === 400 && noKindMsg.message === "group needs kind.", "set_access group needs kind");
    const badKindMsg = await safe(() => runOperation(setAccessOp, { action: "group", kind: "nope", value: "example.com" }, adaGo));
    assert(
      !badKindMsg.ok && badKindMsg.status === 403 && badKindMsg.message.includes("isn't a kind of group"),
      "set_access group bad kind"
    );
    const badValueMsg = await safe(() => runOperation(setAccessOp, { action: "group", kind: "workspace", value: "not a domain" }, adaGo));
    assert(!badValueMsg.ok && badValueMsg.status === 403 && (await groupNow()) === "workspace:example.com", "set_access group bad value");
    // The actions of before are no actions any more
    for (const retired of [
      { action: "add", kind: "workspace", value: "third.example.com" },
      { action: "remove", id: 1 },
      { action: "anyone", on: false },
    ]) {
      const gone = await safe(() => runOperation(setAccessOp, retired, adaGo));
      assert(
        !gone.ok && gone.status === 400 && gone.message === "action: sign_in, group, public or signed_out.",
        `set_access ${retired.action} is retired`
      );
    }
    assert(
      (await groupNow()) === "workspace:example.com" && (await s.dir.signIn({ fresh: true })) === "anyone",
      "a retired action changes nothing"
    );
    const badPubMsg = await safe(() => runOperation(setAccessOp, { action: "public", on: 1 }, adaGo));
    assert(!badPubMsg.ok && badPubMsg.message === "public needs on: true or false.", "set_access public exact error");
    const badAccAct = await safe(() => runOperation(setAccessOp, { action: "nope" }, adaGo));
    assert(!badAccAct.ok && badAccAct.message === "action: sign_in, group, public or signed_out.", "set_access bad action exact error");

    // analytics: a list gives 50 people at most, whatever is asked.
    for (let i = 0; i < 51; i++) await s.dir.users.signedIn(`n${i}`, `N ${i}`, { create: true });
    const aMost = (await runOperation(analyticsOp, { list: "newest", limit: 5000 }, baseCaller)) as { people: unknown[]; more: boolean };
    assert(aMost.people.length === 50 && aMost.more === true, `analytics lists 50 people at most (${aMost.people.length})`);
  } finally {
    await disposeServer(s);
  }
}

export async function runAdminMemoryCheck(): Promise<void> {
  // Verify set_access public before/after in both directions on an isolated Directory
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.users.signedIn("ada", "Ada", { create: true });
  const caller: Caller = { dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT };
  const initial = await dir.sharing();
  const r1 = (await runOperation(adminOp("set_access"), { action: "public", on: !initial }, caller)) as {
    publicSharing: boolean;
    before: boolean;
  };
  assert(r1.before === initial && r1.publicSharing === !initial, "set_access public toggle 1");
  const r2 = (await runOperation(adminOp("set_access"), { action: "public", on: initial }, caller)) as {
    publicSharing: boolean;
    before: boolean;
  };
  assert(r2.before === !initial && r2.publicSharing === initial, "set_access public toggle 2");
}

/**
 * With single sign-on the organization's sign-in decides who is in: the server's own rule and its group don't change
 * (Directory.ownsSignIn), by set_access or by set_setting, with proceed or without, and nothing is written.
 */
export async function runAdminSsoRuleChecks(): Promise<void> {
  const dir = new Directory(memory(), { admins: ["ada"], providers: [SSO] });
  await dir.users.signedIn("ada", "Ada", { create: true });
  const caller: Caller = { dir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT };
  const refused: [string, Record<string, unknown>][] = [
    ["set_access", { action: "group", kind: "workspace", value: "example.com" }],
    ["set_access", { action: "group" }],
    ["set_access", { action: "group", proceed: true }],
    ["set_access", { action: "sign_in", rule: "group" }],
    ["set_access", { action: "sign_in", rule: "people", proceed: true }],
    ["set_setting", { key: "sign_in", reset: true }],
    ["set_setting", { key: "sign_in", reset: true, proceed: true }],
    ["set_setting", { key: "sign_in", value: "people" }],
    // (Every spelling the setting takes.)
    ["set_setting", { key: "sign_in", value: " People " }],
    ["set_setting", { key: "sign_in", value: "ANYONE", proceed: true }],
  ];
  for (const [name, args] of refused) {
    const r = await safe(() => runOperation(adminOp(name), args, caller));
    assert(
      !r.ok && r.message === "With single sign-on, the organization's sign-in decides who is in.",
      `single sign-on refuses ${name} ${JSON.stringify(args)}: ${r.ok ? "it went through" : r.message}`
    );
  }
  const entry = await Effect.runPromise(dir.config.entry("sign_in"));
  assert(entry.source === "default" && entry.updated == null, "single sign-on: the setting sign_in has no stored value");
  // Another setting goes back to its default there as anywhere.
  await runOperation(adminOp("set_setting"), { key: "max_file_mb", value: 50 }, caller);
  const back = (await runOperation(adminOp("set_setting"), { key: "max_file_mb", reset: true }, caller)) as { source: string };
  assert(back.source === "default", "single sign-on: another setting resets");
  assert((await dir.rules.all({ fresh: true })).length === 0, "single sign-on: no group was stored");
  assert((await dir.signIn({ fresh: true })) === "anyone", "single sign-on: everyone its sign-in lets through is in");
  // Public sharing is the server's own there too.
  const pub = (await runOperation(adminOp("set_access"), { action: "public", on: false }, caller)) as { publicSharing: boolean };
  assert(pub.publicSharing === false, "single sign-on: set_access public still sets public sharing");
}
