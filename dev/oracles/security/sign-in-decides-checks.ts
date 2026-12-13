// Protocol & boundary verification helpers for `security.access.one-rule-decides`, and the core of users, directory and
// admission that both sign-in-decides oracles exercise (the mount's and the gate's are in sign-in-mount-checks.ts).
// Pure helper module (no defineOracle), imported only by `dev/oracles/security/sign-in-decides.ts`,
// `sign-in-mount-checks.ts` and `isolate-caches-checks.ts`.

import * as Effect from "effect/Effect";
import { type Proven } from "../../../gate/caller.ts";
import { ACCESS_SIGN_OUT, ASK, RESOURCE } from "../../../gate/core.ts";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { Directory, NO_ORGANIZATION, NotAllowed, NotFound, roleMay } from "../../../server/directory/index.ts";
import { runOn, text, toWeb } from "../../../server/http.ts";
import { serverApi } from "../../../server/api.ts";
import { accessAgentLabel, actingAdmin, refusedAgent, sessionOf, signedOut, viewRequest } from "../../../server/identity/admit.ts";
import { type Maker } from "../../../server/identity/grants.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { APP_HOST, asCaller, makeHttpsApp, PAGES_DOMAIN, PLAN_NOW_MS, PLAN_NOW_S } from "../https-app.ts";

const REAL_DATE_NOW = Date.now.bind(Date);

export function check(failures: string[], cond: boolean, msg: string): void {
  if (!cond) failures.push(msg);
}

async function throwsOf(fn: () => Promise<unknown>, ctor: new (...args: never[]) => Error): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return e instanceof ctor;
  }
}

/** Shared core invariants for `users.ts`, `directory.ts`, and `admit.ts` exercised by both sign-in-decides oracles. */
export async function checkUsersDirectoryAdmitCore(failures: string[]): Promise<void> {
  let now = PLAN_NOW_MS;
  Date.now = () => now;
  try {
    const newsSeen: string[] = [];
    const permsSeen: [string, number][] = [];
    const h = makeHttpsApp({ signInMode: "oauth" });
    const dir = new Directory(h.sql, {
      admins: ["root"],
      providers: ["github", "google"],
      lookup: (_p, login) => Effect.succeed(login === "octocat" ? { subject: "gh-octo", handle: "Octocat" } : null),
      permissionsChanged: async (id, perms) => {
        permsSeen.push([id, perms.length]);
      },
      news: async (items) => {
        for (const it of items) newsSeen.push(it.key);
      },
    });
    const root = { login: "root", admin: true };
    const ada = await h.seedUser("ada", { role: "admin", email: "ada@example.com", groups: ["workspace:example.com"] });
    const bob = await h.seedUser("bob", { role: "user", email: "bob@example.com", groups: ["workspace:example.com"] });
    const bobAvatar = "https://avatars.githubusercontent.com/u/77";
    await h.sql.run("UPDATE users SET avatar = ?1 WHERE login = 'bob'", bobAvatar);
    await h.seedDoc("bob", "docsi001", "bob-notes");
    await h.seedDoc("ada", "docsi002", "ada-notes");

    // 1. Users: get TTL (exact 10_000ms & fresh), bootstrap admin, actsAsAdmin, setRole last-admin/NotFound/bootstrap, add, allowed, rememberRow, evictBefore, signedIn, avatars.
    let evictCount = 0;
    const origAc = dir.users.accessChanged;
    dir.users.accessChanged = (l) => {
      evictCount++;
      origAc(l);
    };
    const rootBoot = await dir.users.get("root");
    await dir.users.get("bob", { fresh: true });
    await h.sql.run("UPDATE users SET role = 'admin' WHERE login = 'bob'");
    now += 9_999;
    const bobCached = await dir.users.get("bob");
    const bobFresh = await dir.users.get("bob", { fresh: true });
    await h.sql.run("UPDATE users SET role = 'user' WHERE login = 'bob'");
    now += 10_000;
    const bobExpired = await dir.users.get("bob");

    const actsStr = await dir.users.actsAsAdmin("ada");
    const actsNoFlag = await dir.users.actsAsAdmin({ login: "ada", admin: false });
    const actsUser = await dir.users.actsAsAdmin({ login: "bob", admin: true });
    const actsAda = await dir.users.actsAsAdmin({ login: "ada", admin: true });
    const badLogin = await throwsOf(() => Effect.runPromise(dir.users.add(root, "BAD!")), NotAllowed);
    const demoteBootAdd = await throwsOf(() => Effect.runPromise(dir.users.add(root, "root", { role: "user" })), NotAllowed);
    const demoteBootRole = await throwsOf(() => Effect.runPromise(dir.users.setRole(root, "root", "user")), NotAllowed);
    const roleUnknown = await throwsOf(() => Effect.runPromise(dir.users.setRole(root, "ghost-user", "admin")), NotFound);
    const nonAdminSetRole = await throwsOf(
      () => Effect.runPromise(dir.users.setRole({ login: "bob", admin: true }, "ada", "user")),
      NotAllowed
    );
    const nonAdminLocked = await throwsOf(
      () => Effect.runPromise(dir.users.setRole({ login: "ada", admin: false }, "bob", "admin")),
      NotAllowed
    );

    // Last-admin refusal on a directory without bootstrap admins.
    const soloSql = memory();
    const solo = new Directory(soloSql);
    await soloSql.run("INSERT INTO users (login, name, role, access, created) VALUES ('sole', 'Sole', 'admin', 'user', 1)");
    const lastAdminBlocked = await throwsOf(
      () => Effect.runPromise(solo.users.setRole({ login: "sole", admin: true }, "sole", "user")),
      NotAllowed
    );

    // Users.add (added vs role changelog, access:false, allowed negative re-read), rememberRow, evictBefore, signedIn, avatars.
    const carol = await Effect.runPromise(dir.users.add({ ...root, via: "admin-cli" }, "carol", { role: "user", access: false }));
    const carolDeniedIn = await dir.users.signedIn("carol", "Carol", { create: false });
    const carolDeniedAllow = await dir.users.allowed("carol");
    await h.sql.run("UPDATE users SET access = 1 WHERE login = 'carol'");
    const carolAllowedAfterSql = await dir.users.allowed("carol");
    await Effect.runPromise(dir.users.setRole(root, "carol", "admin"));
    const carolSameAdm = await Effect.runPromise(dir.users.setRole(root, "carol", "admin"));
    const carolDemoted = await Effect.runPromise(dir.users.setRole(root, "carol", "user"));
    const carolRow = (await h.sql.all<Record<string, unknown>>("SELECT * FROM users WHERE login = 'carol'"))[0]!;
    evictCount = 0;
    dir.users.rememberRow(carolRow as never);
    const evSame = evictCount;
    dir.users.rememberRow({ ...carolRow, sessions: now + 5 } as never);
    const evEnded = evictCount;
    dir.users.rememberRow({ ...carolRow, sessions: now + 5, role: "admin" } as never);
    const evRole = evictCount;
    dir.users.rememberRow({ ...carolRow, sessions: now + 5, role: "admin", access: null } as never);
    const evAcc = evictCount;
    dir.users.evictBefore("carol", now + 20);
    const evBefore = evictCount;
    const unkIn = await dir.users.signedIn("nobody-here", "Nobody", { create: false });
    const daveNew = await dir.users.signedIn("dave", "Dave", { create: true });
    let bgRan = false;
    const adaIn1 = await dir.users.signedIn("ada", "Ada", { create: false });
    now += 5 * 60_000 - 1;
    const adaInSoon = await dir.users.signedIn("ada", "Ada", { create: false });
    now += 1;
    const adaInStep = await dir.users.signedIn("ada", "Ada", {
      create: false,
      background: (p) => {
        bgRan = true;
        void p;
      },
    });
    const adaRen = await dir.users.signedIn("ada", "Ada Lovelace", { create: false });
    const avMap = await dir.users.avatars(["bob", "*"]);
    const userList = await Effect.runPromise(dir.users.list(root));
    check(
      failures,
      rootBoot?.bootstrap === true &&
        bobCached?.role === "user" &&
        bobFresh?.role === "admin" &&
        bobExpired?.role === "user" &&
        !actsStr &&
        !actsNoFlag &&
        !actsUser &&
        actsAda &&
        badLogin &&
        demoteBootAdd &&
        demoteBootRole &&
        roleUnknown &&
        nonAdminSetRole &&
        nonAdminLocked &&
        lastAdminBlocked &&
        carol.access === false &&
        carolDeniedIn === null &&
        carolDeniedAllow === false &&
        carolAllowedAfterSql === true &&
        carolSameAdm.role === "admin" &&
        carolDemoted.role === "user" &&
        carolDemoted.access === true &&
        evSame === 0 &&
        evEnded === 1 &&
        evRole === 2 &&
        evAcc === 3 &&
        evBefore === 4 &&
        unkIn === null &&
        daveNew?.role === "user" &&
        adaIn1?.lastSeen != null &&
        adaInSoon?.lastSeen === adaIn1.lastSeen &&
        (adaInStep?.lastSeen ?? 0) > adaIn1.lastSeen &&
        bgRan &&
        adaRen?.name === "Ada Lovelace" &&
        avMap.bob === bobAvatar &&
        !("*" in avMap) &&
        userList.some((u) => u.login === "root" && u.bootstrap),
      "core users boundaries failed"
    );

    // 2. Directory: maySignIn (the one rule: group, people, anyone; cache/version/forgetAccess/fresh), People.addUser (login lookup, email, keeps, bootstrap, errors), setSignIn (OAuth vs SSO), whyNoShare, joining, access/decide/homeRole/share.
    await Effect.runPromise(dir.users.unlist(root, "bob"));
    await Effect.runPromise(dir.setSignIn(root, "group"));
    const bobUser = (await dir.users.get("bob", { fresh: true }))!;
    const mayBeforeGroup = await dir.maySignIn(bobUser);
    await h.sql.run("INSERT INTO access_rules (kind, value, created) VALUES ('workspace', 'example.com', 1)");
    now += 9_999;
    const mayStillCached = await dir.maySignIn(bobUser);
    const mayFreshBypass = await dir.maySignIn(bobUser, { fresh: true });
    dir.forgetAccess("bob");
    now += 10_000;
    const mayAfterForget = await dir.maySignIn(bobUser);
    await h.sql.run("DELETE FROM access_rules");
    dir.rules.forget();
    const mayAfterGroupGone = await dir.maySignIn(bobUser);
    // Only the one rule that is set: on the list and outside the group under `group`, in the group and off the list
    // under `people`, and with the group taken away.
    await Effect.runPromise(dir.rules.set(root, { kind: "workspace", value: "other.example.com" }));
    const mayListedOutsideGroup = await dir.maySignIn({ ...bobUser, access: true }, { fresh: true });
    await Effect.runPromise(dir.rules.set(root, { kind: "workspace", value: "example.com" }));
    const mayInGroup = await dir.maySignIn(bobUser);
    await Effect.runPromise(dir.setSignIn(root, "people"));
    const mayGroupMemberUnderPeople = await dir.maySignIn(bobUser);
    const mayListedUnderPeople = await dir.maySignIn({ ...bobUser, access: true }, { fresh: true });
    await Effect.runPromise(dir.setSignIn(root, "group"));
    const mayInGroupAgain = await dir.maySignIn(bobUser);
    await Effect.runPromise(dir.rules.clear(root));
    const mayGroupCleared = await dir.maySignIn(bobUser);
    const mayListedGroupCleared = await dir.maySignIn({ ...bobUser, access: true }, { fresh: true });
    const mayAdminGroupCleared = await dir.maySignIn({ ...bobUser, role: "admin" }, { fresh: true });
    await Effect.runPromise(dir.setSignIn(root, "anyone"));
    const mayAfterOpen = await dir.maySignIn(bobUser);
    await Effect.runPromise(dir.setSignIn(root, "people"));
    const mayAfterClose = await dir.maySignIn(bobUser);
    const unlistAdmin = await throwsOf(() => Effect.runPromise(dir.users.unlist(root, "ada")), NotAllowed);
    const unlistUnknown = await throwsOf(() => Effect.runPromise(dir.users.unlist(root, "ghost-user")), NotFound);
    const unlistNonAdmin = await throwsOf(() => Effect.runPromise(dir.users.unlist({ login: "bob", admin: true }, "carol")), NotAllowed);

    const addBoot = await Effect.runPromise(dir.people.addUser(root, { provider: "github", handle: "root" }, "admin"));
    // Only an admin: nobody else hears even that root is one already.
    const addByNonAdmin = await throwsOf(
      () => Effect.runPromise(dir.people.addUser({ login: "bob", admin: true }, { provider: "github", handle: "root" }, "admin")),
      NotAllowed
    );
    const addMissGh = await throwsOf(
      () => Effect.runPromise(dir.people.addUser(root, { provider: "github", handle: "nobody-gh" }, "user")),
      NotAllowed
    );
    const addWaitGh = await Effect.runPromise(dir.people.addUser(root, { provider: "github", handle: "octocat" }, "user"));
    const addExistingEmail = await Effect.runPromise(dir.people.addUser(root, { provider: "google", handle: "ada@example.com" }, "admin"));
    await Effect.runPromise(
      dir.identities.link("ada", {
        provider: "google",
        subject: "g-ada",
        handle: "ada@example.com",
        name: "Ada",
        emails: [{ email: "ada@example.com", verified: true }],
        groups: [],
      })
    );
    const addKnownEmail = await Effect.runPromise(dir.people.addUser(root, { provider: "google", handle: "ada@example.com" }, "admin"));
    await h.sql.run(
      "INSERT INTO people (provider, handle, role, created, login) VALUES ('google', 'bob-keep@example.com', 'user', 1, 'bob')"
    );
    const addKeeps = await Effect.runPromise(dir.people.addUser(root, { provider: "google", handle: "bob-keep@example.com" }, "user"));
    const addWaitEmail = await Effect.runPromise(dir.people.addUser(root, { provider: "google", handle: "newbie@example.com" }, "user"));
    const noLookupDir = new Directory(h.sql, { admins: ["root"], providers: ["github"] });
    const addNoLookup = await throwsOf(
      () => Effect.runPromise(noLookupDir.people.addUser(root, { provider: "github", handle: "octocat" }, "user")),
      NotAllowed
    );
    const ssoDir = new Directory(h.sql, { admins: ["root"], providers: ["sso"] });
    const ssoNoRule = await throwsOf(() => Effect.runPromise(ssoDir.setSignIn(root, "anyone")), NotAllowed);
    // (Who is no admin hears only that, there too.)
    const ssoNonAdmin = await Effect.runPromise(Effect.flip(ssoDir.setSignIn({ login: "bob", admin: true }, "anyone")));
    const ssoAlwaysMay = await ssoDir.maySignIn({ ...bobUser, access: false });
    const nonAdminRule = await throwsOf(() => Effect.runPromise(dir.setSignIn({ login: "bob", admin: true }, "anyone")), NotAllowed);

    const joinNewbie = await dir.joining({
      provider: "google",
      subject: "sub-new",
      handle: "newbie@example.com",
      name: "New",
      emails: [{ email: "newbie@example.com", verified: true }],
      groups: [],
    });
    const joinStranger = await dir.mayJoin({
      provider: "google",
      subject: "sub-str",
      handle: "str@other.com",
      name: "Str",
      emails: [{ email: "str@other.com", verified: true }],
      groups: [],
    });
    // A first sign-in under `group`: only the group's member makes an account, invited as a user or not; an invited
    // admin always does. Under `people` the group's member with no invite makes none.
    const vouched = (handle: string, groups: string[], subject = `sub-${handle}`) => ({
      provider: "google",
      subject,
      handle,
      name: handle,
      emails: [{ email: handle, verified: true }],
      groups,
    });
    const joinMemberUnderPeople = await dir.mayJoin(vouched("member@example.com", ["workspace:example.com"]));
    await Effect.runPromise(dir.people.addUser(root, { provider: "google", handle: "boss@other.com" }, "admin"));
    await Effect.runPromise(dir.rules.set(root, { kind: "workspace", value: "example.com" }));
    await Effect.runPromise(dir.setSignIn(root, "group"));
    const joinInvitedOutsideGroup = await dir.joining(vouched("newbie@example.com", [], "sub-new"));
    const joinInvitedOtherGroup = await dir.mayJoin(vouched("newbie@example.com", ["workspace:other.com"], "sub-new"));
    const joinInvitedInGroup = await dir.mayJoin(vouched("newbie@example.com", ["workspace:example.com"], "sub-new"));
    const joinMember = await dir.mayJoin(vouched("member@example.com", ["workspace:example.com"]));
    const joinInvitedAdmin = await dir.mayJoin(vouched("boss@other.com", []));
    await Effect.runPromise(dir.rules.clear(root));
    const joinMemberNoGroup = await dir.mayJoin(vouched("member@example.com", ["workspace:example.com"]));
    const joinInvitedNoGroup = await dir.mayJoin(vouched("newbie@example.com", [], "sub-new"));
    const joinAdminNoGroup = await dir.mayJoin(vouched("boss@other.com", []));
    await Effect.runPromise(dir.setSignIn(root, "anyone"));
    const joinStrangerAnyone = await dir.mayJoin(vouched("str@other.com", []));
    await Effect.runPromise(dir.setSignIn(root, "people"));
    const whyNoBob = await dir.whyNoShare("bob");
    const whyNoUnknown = await dir.whyNoShare("never-signed");
    const whyNoAda = await dir.whyNoShare("ada");
    const docBob = (await dir.get("docsi001"))!;
    const accOnlyWrong = await dir.access({ login: "bob", onlyDoc: "docsi002" }, docBob);
    const accOnlyRight = await dir.access({ login: "bob", onlyDoc: "docsi001" }, docBob);
    const homeAdm = await dir.homeRole({ login: "ada", admin: true }, { owner: HOME_OWNER }, null);
    const homeUser = await dir.homeRole({ login: "bob", admin: true }, { owner: HOME_OWNER }, null);
    // A share with everyone on the server ("*"): it counts for someone signed in, only while not anyone signs in (the
    // one rule), whatever the link-sharing switch says; signed out nobody reads by it. Where anyone signs in it is
    // refused, and one made before counts nothing and is not deleted: it counts again under `people`.
    await Effect.runPromise(dir.share({ login: "bob" }, "docsi001", "*", "viewer"));
    const adaByEveryone = await dir.access({ login: "ada" }, docBob);
    const nobodyByEveryone = await dir.access(null, docBob);
    await Effect.runPromise(dir.setPublicSharing(root, true));
    const adaLinkSharingOn = await dir.access({ login: "ada" }, docBob);
    await Effect.runPromise(dir.setPublicSharing(root, false));
    const adaLinkSharingOff = await dir.access({ login: "ada" }, docBob);
    await Effect.runPromise(dir.setSignIn(root, "anyone"));
    const adaWhereAnyoneSignsIn = await dir.access({ login: "ada" }, docBob);
    const everyoneRefused = await Effect.runPromise(dir.share({ login: "bob" }, "docsi001", "*", "editor")).then(
      () => false,
      (e) => e instanceof NotAllowed && e.message == NO_ORGANIZATION
    );
    const everyoneKept = (await dir.permissions("docsi001")).some((p) => p.login == "*" && p.role == "viewer");
    await Effect.runPromise(dir.setSignIn(root, "people"));
    const adaEveryoneAgain = await dir.access({ login: "ada" }, docBob);
    await Effect.runPromise(dir.share({ login: "bob" }, "docsi001", "*", null));
    const adaEveryoneGone = await dir.access({ login: "ada" }, docBob);
    check(
      failures,
      mayBeforeGroup === false &&
        mayStillCached === false &&
        mayFreshBypass === true &&
        mayAfterForget === true &&
        mayAfterGroupGone === false &&
        mayListedOutsideGroup === false &&
        mayInGroup === true &&
        mayGroupMemberUnderPeople === false &&
        mayListedUnderPeople === true &&
        mayInGroupAgain === true &&
        mayGroupCleared === false &&
        mayListedGroupCleared === false &&
        mayAdminGroupCleared === true &&
        mayAfterOpen === true &&
        mayAfterClose === false &&
        unlistAdmin &&
        unlistUnknown &&
        unlistNonAdmin &&
        Boolean(addBoot.note?.includes("already an admin")) &&
        addByNonAdmin &&
        addMissGh &&
        addWaitGh.person?.handle === "octocat" &&
        addExistingEmail.person?.handle === "ada@example.com" &&
        Boolean(addKnownEmail.note?.includes("already an admin")) &&
        addKeeps.user?.login === "bob" &&
        addWaitEmail.person?.handle === "newbie@example.com" &&
        addNoLookup &&
        ssoNoRule &&
        ssoNonAdmin.message == "Only an admin can do that." &&
        ssoAlwaysMay === true &&
        nonAdminRule &&
        joinNewbie.may === true &&
        joinNewbie.person?.handle === "newbie@example.com" &&
        joinStranger === false &&
        joinMemberUnderPeople === false &&
        joinInvitedOutsideGroup.may === false &&
        // (Refused, the person an admin added is not theirs: the invite waits on.)
        joinInvitedOutsideGroup.person === null &&
        joinInvitedOtherGroup === false &&
        joinInvitedInGroup === true &&
        joinMember === true &&
        joinInvitedAdmin === true &&
        joinMemberNoGroup === false &&
        joinInvitedNoGroup === false &&
        joinAdminNoGroup === true &&
        joinStrangerAnyone === true &&
        whyNoBob === null &&
        whyNoUnknown != null &&
        whyNoAda === null &&
        accOnlyWrong === null &&
        accOnlyRight === "owner" &&
        roleMay("editor", "edit") &&
        !roleMay("viewer", "edit") &&
        homeAdm === "editor" &&
        homeUser === "viewer" &&
        adaByEveryone === "viewer" &&
        nobodyByEveryone === null &&
        adaLinkSharingOn === "viewer" &&
        adaLinkSharingOff === "viewer" &&
        adaWhereAnyoneSignsIn === null &&
        everyoneRefused &&
        everyoneKept &&
        adaEveryoneAgain === "viewer" &&
        adaEveryoneGone === null &&
        permsSeen.some(([id]) => id === "docsi001") &&
        newsSeen.length > 0,
      "core directory boundaries failed"
    );

    // 3. Admit: memoization, unknown sub, exact sessionsEnded & independent user.ended, signedOut (200/400/POST/Access/non-ended), tooOld (page hours/2 vs API hours, /auth, gate), agents=off/privateHost, Access OAuth + labels, viewRequest, actingAdmin.
    const adaMaker: Maker = { login: "ada", provider: ada.provider, subject: ada.sub };
    const bobMaker: Maker = { login: "bob", provider: bob.provider, subject: bob.sub };
    const gDoc = await Effect.runPromise(h.grants.make(bobMaker, "DocTok", { scope: "document", docId: "docsi001" }));
    const gAdm = await Effect.runPromise(h.grants.make(adaMaker, "AdmTok", { scope: "admin" }));
    const mcp = (c: Proven, extra?: Record<string, string>, host = APP_HOST) =>
      asCaller(`https://${host}/mcp`, c, extra ? { headers: extra } : undefined);
    const pReq = (p: string, sub: string, name: string, path = "/documents", method = "GET", dest?: string, issuedAt = now) =>
      asCaller(
        `https://${APP_HOST}${path}`,
        { kind: "person", p, sub, email: "b@e", name, i: issuedAt, e: PLAN_NOW_S + 3600 },
        { method, ...(dest ? { headers: { "sec-fetch-dest": dest } } : {}) }
      );
    const docSess = await sessionOf(h.platform, mcp({ kind: "agent", p: bob.provider, sub: bob.sub, g: gDoc.id }));
    const admSess = await sessionOf(h.platform, mcp({ kind: "agent", p: ada.provider, sub: ada.sub, g: gAdm.id }));
    const offPlat = {
      ...h.platform,
      agents: "off" as const,
      oauth: { redirects: [], trustedRedirects: [], privateHost: "mcp.app.example.com" },
    };
    const offRefused = await refusedAgent(offPlat, mcp({ kind: "agent", p: ada.provider, sub: ada.sub, g: gAdm.id }));
    const offPriv = await sessionOf(
      offPlat,
      mcp({ kind: "agent", p: ada.provider, sub: ada.sub, g: gAdm.id }, undefined, "mcp.app.example.com")
    );

    await Effect.runPromise(
      h.dir.identities.link("ada", {
        provider: "access",
        subject: "acc-ada",
        handle: "ada@example.com",
        name: "Ada",
        emails: [{ email: "ada@example.com", verified: true }],
        groups: [],
      })
    );
    const uaReq = (ua?: string) => new Request(`https://${APP_HOST}/mcp`, ua ? { headers: { "user-agent": ua } } : undefined);
    const uaOk =
      accessAgentLabel(uaReq("erga-bridge/1"), "c") === "Erga Bridge" &&
      accessAgentLabel(uaReq("claude-code/1"), "c") === "Claude Code" &&
      accessAgentLabel(uaReq("anthropic"), "c") === "Claude" &&
      accessAgentLabel(uaReq("codex"), "c") === "Codex" &&
      accessAgentLabel(uaReq("openai"), "c") === "ChatGPT" &&
      accessAgentLabel(uaReq("curl"), "abcd123456") === "Access agent (abcd1234)" &&
      accessAgentLabel(uaReq(), "!!!") === "Access agent";
    const accSess = await sessionOf(
      h.platform,
      mcp({ kind: "agent", p: "access", sub: "acc-ada", g: "", c: "acc-c1" }, { "user-agent": "claude-code/1" })
    );
    await Effect.runPromise(h.grants.setScope(adaMaker, accSess!.agent!.id, "admin", now));
    const accAdmSess = await sessionOf(h.platform, mcp({ kind: "agent", p: "access", sub: "acc-ada", g: "", c: "acc-c1" }));
    const nonAccWithC = await sessionOf(h.platform, mcp({ kind: "agent", p: "github", sub: ada.sub, g: "", c: "acc-c1" }));

    h.dir.users.forget("bob");
    const vReq = (path: string, as: { login: string; doc: string } | null = { login: "bob", doc: "docsi001" }) =>
      viewRequest(`https://${APP_HOST}${path}`, { method: "GET", headers: new Headers() }, as);
    const vOk = await sessionOf(h.platform, vReq("/d/docsi001/index.html"));
    const vTools = await sessionOf(h.platform, vReq("/api/tools/list_files"));
    const vAddr = await sessionOf(h.platform, vReq("/bob/bob-notes"));
    const vOther = await sessionOf(h.platform, vReq("/d/docsi002/index.html"));
    const vRoot = await sessionOf(h.platform, vReq("/"));
    const vAnon = await sessionOf(h.platform, vReq("/d/docsi001/index.html", null));

    const bobReq = pReq(bob.provider, bob.sub, "Bob Builder");
    const m1 = sessionOf(h.platform, bobReq);
    const m2 = sessionOf(h.platform, bobReq);
    const bobSess = await m1;
    const nonEndOut = signedOut(h.platform, bobReq, text("ok", 200));
    const blankName = await sessionOf(h.platform, pReq(bob.provider, bob.sub, "   "));
    const unkSess = await sessionOf(h.platform, pReq("github", "no-such-sub", ""));

    // Exact sessionsEnded before signedIn + independent user.ended race + signedOut 200/400/POST/Access.
    await h.dir.users.endSessions("bob", now);
    let siCalls = 0;
    const origSi = h.dir.users.signedIn.bind(h.dir.users);
    h.dir.users.signedIn = (...a) => {
      siCalls++;
      return origSi(...a);
    };
    const endPageReq = pReq(bob.provider, bob.sub, "Bob", "/documents?t=1", "GET", "document", now);
    const endPageSess = await sessionOf(h.platform, endPageReq);
    const siOnEnded = siCalls;
    h.dir.users.signedIn = origSi;
    const endOut200 = signedOut(h.platform, endPageReq, text("ok", 200));
    const endOut400 = signedOut(h.platform, endPageReq, text("no", 400));
    const endPostReq = pReq(bob.provider, bob.sub, "Bob", "/documents", "POST", "document", now);
    await sessionOf(h.platform, endPostReq);
    const endPost401 = signedOut(h.platform, endPostReq, text("no", 401));
    const accPlat = {
      signIn: { mode: "gate" as const, at: "inside" as const, sso: { idp: "access" } as never, devLogin: null, encryptionKey: null },
    };
    const accPageOut = signedOut(accPlat, endPageReq, text("no", 401));
    const accPostOut = signedOut(accPlat, endPostReq, text("no", 401));
    const origFind = h.dir.identities.find.bind(h.dir.identities);
    h.dir.identities.find = async (p, s) => {
      const r = await origFind(p, s);
      return r ? { ...r, sessionsEnded: 0 } : null;
    };
    const raceReq = pReq(bob.provider, bob.sub, "Bob", "/documents", "GET", undefined, now);
    const raceSess = await sessionOf(h.platform, raceReq);
    const raceOut = signedOut(h.platform, raceReq, text("ok", 200));
    h.dir.identities.find = origFind;

    check(
      failures,
      docSess?.onlyDoc === "docsi001" &&
        docSess?.admin === undefined &&
        !(await actingAdmin(h.dir.users, docSess)) &&
        admSess?.admin === true &&
        (await actingAdmin(h.dir.users, admSess)) &&
        offRefused &&
        offPriv?.agent?.id === gAdm.id &&
        uaOk &&
        accSess?.agent?.label === "Claude Code" &&
        accSess?.admin === undefined &&
        accAdmSess?.admin === true &&
        nonAccWithC === null &&
        vOk?.login === "bob" &&
        vOk?.avatar === bobAvatar &&
        vTools?.login === "bob" &&
        vAddr?.login === "bob" &&
        vOther === null &&
        vRoot === null &&
        vAnon === null &&
        m1 === m2 &&
        bobSess?.name === "Bob" &&
        bobSess?.avatar === bobAvatar &&
        nonEndOut.headers[ASK] === undefined &&
        blankName?.name === "bob" &&
        unkSess === null &&
        endPageSess === null &&
        siOnEnded === 0 &&
        endOut200.headers[ASK] === "out" &&
        endOut400.status === 302 &&
        endOut400.headers[ASK] === "out" &&
        endOut400.headers["cache-control"] === "no-store" &&
        endPost401.status === 401 &&
        endPost401.headers[ASK] === undefined &&
        accPageOut.status === 302 &&
        Boolean(accPageOut.headers.location?.startsWith(`${ACCESS_SIGN_OUT}?returnTo=`)) &&
        accPostOut.status === 401 &&
        raceSess === null &&
        raceOut.headers[ASK] === "out",
      "core admit boundaries failed"
    );
  } finally {
    Date.now = REAL_DATE_NOW;
  }
}

/** Exercises `server/api.ts`, `server/operations/admin.ts`, and shared core boundaries for `security.access.one-rule-decides`. */
export async function checkOneRuleBoundaries(failures: string[]): Promise<void> {
  await checkUsersDirectoryAdmitCore(failures);

  const h = makeHttpsApp({ signInMode: "oauth" });
  const root = { login: "root", admin: true };
  const ada = await h.seedUser("ada", { role: "admin", email: "ada@example.com" });
  const bob = await h.seedUser("bob", { role: "user", email: "bob@example.com" });
  await h.seedUser("eve", { role: "user", email: "eve@example.com" });
  await Effect.runPromise(h.dir.users.unlist(root, "eve"));
  const adaMaker: Maker = { login: "ada", provider: ada.provider, subject: ada.sub };
  const gAdaDocs = await Effect.runPromise(h.grants.make(adaMaker, "AdaDocs", { scope: "documents" }));
  const gAdaAdm = await Effect.runPromise(h.grants.make(adaMaker, "AdaAdm", { scope: "admin" }));

  const nowMs = PLAN_NOW_MS;
  const nowS = PLAN_NOW_S;
  const personCaller = (u: { provider: string; sub: string }, email: string, name: string): Proven => ({
    kind: "person",
    p: u.provider,
    sub: u.sub,
    email,
    name,
    i: nowMs,
    e: nowS + 3600,
  });
  const adaCaller = personCaller(ada, "ada@example.com", "Ada");
  const bobCaller = personCaller(bob, "bob@example.com", "Bob");
  const admTokCaller: Proven = { kind: "agent", p: ada.provider, sub: ada.sub, g: gAdaAdm.id };
  const docsTokCaller: Proven = { kind: "agent", p: ada.provider, sub: ada.sub, g: gAdaDocs.id };

  const callJson = async (
    method: string,
    url: string,
    caller: Proven | null,
    headers: Record<string, string>,
    body?: string
  ): Promise<{ status: number; headers: Headers; body: Record<string, unknown> | null }> => {
    const req = new Request(url, { method, headers, ...(body !== undefined ? { body } : {}) });
    const res = await h.callApp(caller ? asCaller(url, caller, { method, headers, ...(body !== undefined ? { body } : {}) }) : req);
    const txt = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = txt ? (JSON.parse(txt) as Record<string, unknown>) : null;
    } catch {}
    return { status: res.status, headers: res.headers, body: parsed };
  };
  const adaTool = (name: string, payload: unknown) =>
    callJson(
      "POST",
      `https://${APP_HOST}/api/tools/${name}`,
      adaCaller,
      { origin: `https://${APP_HOST}`, "content-type": "application/json" },
      JSON.stringify(payload)
    );

  // 1. server/api.ts: auth, pages-origin block, CSRF Origin check (browser vs agent), JSON/tool validation, GET /api/tools, /llms.txt, /mcp.
  const unauthTools = await callJson("GET", `https://${APP_HOST}/api/tools`, null, {});
  const pagesToolsRes = toWeb(await runOn(serverApi, asCaller(`https://doc1.${PAGES_DOMAIN}/api/tools`, adaCaller), h.platform));
  const pagesTools = { status: pagesToolsRes.status, headers: pagesToolsRes.headers, body: null };
  const csrfBad = await callJson(
    "POST",
    `https://${APP_HOST}/api/tools/people`,
    adaCaller,
    { origin: "https://evil.example.com", "content-type": "application/json" },
    "{}"
  );
  const agentNoOrigin = await callJson(
    "POST",
    `https://${APP_HOST}/api/tools/people`,
    admTokCaller,
    { "content-type": "application/json" },
    "{}"
  );
  const docsTokAdminBlocked = await callJson(
    "POST",
    `https://${APP_HOST}/api/tools/people`,
    docsTokCaller,
    { "content-type": "application/json" },
    "{}"
  );
  const bobAdminBlocked = await callJson(
    "POST",
    `https://${APP_HOST}/api/tools/people`,
    bobCaller,
    { origin: `https://${APP_HOST}`, "content-type": "application/json" },
    "{}"
  );
  const badJson = await callJson(
    "POST",
    `https://${APP_HOST}/api/tools/people`,
    adaCaller,
    { origin: `https://${APP_HOST}`, "content-type": "application/json" },
    "{bad"
  );
  const arrJson = await callJson(
    "POST",
    `https://${APP_HOST}/api/tools/people`,
    adaCaller,
    { origin: `https://${APP_HOST}`, "content-type": "application/json" },
    "[]"
  );
  const unkTool = await adaTool("no_such_tool", {});
  const slashTool = await callJson(
    "POST",
    `https://${APP_HOST}/api/tools/a/b`,
    adaCaller,
    { origin: `https://${APP_HOST}`, "content-type": "application/json" },
    "{}"
  );
  const adaListTools = await callJson("GET", `https://${APP_HOST}/api/tools`, adaCaller, {});
  const bobListTools = await callJson("GET", `https://${APP_HOST}/api/tools`, bobCaller, {});
  const llmsRes = await h.callApp(new Request(`https://${APP_HOST}/llms.txt`));
  const llmsBody = await llmsRes.text();

  // MCP JSON-RPC surface: 401 + resource_metadata, 405 GET, parse error, empty batch, notification 202, initialize, ping, tools/list, tools/call (ok & error), unknown method.
  const mcpUnauth = await callJson("POST", `https://${APP_HOST}/mcp`, null, {}, "{}");
  const mcpGet = await callJson("GET", `https://${APP_HOST}/mcp`, admTokCaller, {});
  const mcpParseErr = await callJson("POST", `https://${APP_HOST}/mcp`, admTokCaller, {}, "{");
  const mcpEmptyBatch = await callJson("POST", `https://${APP_HOST}/mcp`, admTokCaller, {}, "[]");
  const mcpNotify = await callJson(
    "POST",
    `https://${APP_HOST}/mcp`,
    admTokCaller,
    {},
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
  );
  const mcpInit = await callJson(
    "POST",
    `https://${APP_HOST}/mcp`,
    admTokCaller,
    {},
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })
  );
  const mcpPing = await callJson(
    "POST",
    `https://${APP_HOST}/mcp`,
    admTokCaller,
    {},
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })
  );
  const mcpList = await callJson(
    "POST",
    `https://${APP_HOST}/mcp`,
    admTokCaller,
    {},
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })
  );
  const mcpCallOk = await callJson(
    "POST",
    `https://${APP_HOST}/mcp`,
    admTokCaller,
    {},
    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "people", arguments: {} } })
  );
  const mcpCallDenied = await callJson(
    "POST",
    `https://${APP_HOST}/mcp`,
    docsTokCaller,
    {},
    JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "people", arguments: {} } })
  );
  const mcpUnkMethod = await callJson(
    "POST",
    `https://${APP_HOST}/mcp`,
    admTokCaller,
    {},
    JSON.stringify({ jsonrpc: "2.0", id: 6, method: "bogus/method" })
  );
  check(
    failures,
    unauthTools.status === 401 &&
      Boolean(unauthTools.headers.get("www-authenticate")?.includes('Bearer realm="erga"')) &&
      pagesTools.status === 401 &&
      csrfBad.status === 403 &&
      agentNoOrigin.status === 200 &&
      docsTokAdminBlocked.status === 403 &&
      bobAdminBlocked.status === 403 &&
      badJson.status === 400 &&
      arrJson.status === 400 &&
      unkTool.status === 404 &&
      slashTool.status === 404 &&
      adaListTools.status === 200 &&
      bobListTools.status === 200 &&
      llmsRes.status === 200 &&
      llmsBody.includes("/mcp") &&
      mcpUnauth.status === 401 &&
      Boolean(mcpUnauth.headers.get("www-authenticate")?.includes(RESOURCE)) &&
      mcpGet.status === 405 &&
      mcpGet.headers.get("allow") === "POST" &&
      mcpParseErr.status === 400 &&
      (mcpEmptyBatch.body?.error as { code?: number } | undefined)?.code === -32600 &&
      mcpNotify.status === 202 &&
      (mcpInit.body?.result as { protocolVersion?: string } | undefined)?.protocolVersion === "2025-06-18" &&
      mcpPing.status === 200 &&
      Array.isArray((mcpList.body?.result as { tools?: unknown[] } | undefined)?.tools) &&
      (mcpCallOk.body?.result as { isError?: boolean } | undefined)?.isError !== true &&
      (mcpCallDenied.body?.result as { isError?: boolean } | undefined)?.isError === true &&
      (mcpUnkMethod.body?.error as { code?: number } | undefined)?.code === -32601,
    "server/api.ts auth/csrf/tools/mcp checks failed"
  );

  // 2. server/operations/admin.ts: set_user (add/role/remove of a waiting invite and of a listed user/bad action/missing args), people (only admins and the listed), set_access (sign_in/group/no group/public/bad), settings & set_setting (coercion & reset).
  const emptyBatch = await adaTool("set_user", { action: "add", provider: "google", handle: [], role: "user" });
  check(failures, emptyBatch.status === 400, "set_user must reject an empty list of handles");
  const addWait = await adaTool("set_user", { action: "add", provider: "google", handle: "waiter@example.com", role: "user" });
  const waitPersonId = (addWait.body?.result as { person?: { person?: number } } | undefined)?.person?.person;
  const roleWait = await adaTool("set_user", { action: "role", person: waitPersonId, role: "admin" });
  const roleBob = await adaTool("set_user", { action: "role", login: "bob", role: "admin" });
  const roleBobBack = await adaTool("set_user", { action: "role", login: "bob", role: "user" });
  const peopleRes = await adaTool("people", {});
  const listedUsers =
    (peopleRes.body?.result as { users?: { login?: string; waiting?: boolean; person?: number }[] } | undefined)?.users ?? [];
  const removeByEmail = await adaTool("set_user", { action: "remove", email: "bob@example.com" });
  const removeAdmin = await adaTool("set_user", { action: "remove", login: "ada" });
  const removeUnknown = await adaTool("set_user", { action: "remove", login: "ghost-user" });
  const bobBefore = await h.dir.users.get("bob", { fresh: true });
  const removeByLogin = await adaTool("set_user", { action: "remove", login: "bob" });
  const bobAfter = await h.dir.users.get("bob", { fresh: true });
  const listedAfter = ((await adaTool("people", {})).body?.result as { users?: { login?: string }[] } | undefined)?.users ?? [];
  const removeMissing = await adaTool("set_user", { action: "remove", person: 999999 });
  const removeWait = await adaTool("set_user", { action: "remove", person: waitPersonId });
  const badUserAction = await adaTool("set_user", { action: "ban", login: "bob" });
  const addMissingArg = await adaTool("set_user", { action: "add", provider: "google" });

  const accessOf = (r: { body: Record<string, unknown> | null }) =>
    r.body?.result as { signIn?: string; before?: unknown; group?: unknown; kind?: string; value?: string } | undefined;
  const setGroup = await adaTool("set_access", { action: "group", kind: "workspace", value: "example.com" });
  const ruleGroup = await adaTool("set_access", { action: "sign_in", rule: "group" });
  const groupSeen =
    ((await adaTool("people", {})).body?.result as { group?: { kind?: string; value?: string } | null; signIn?: string }) ?? {};
  const clearGroup = await adaTool("set_access", { action: "group" });
  const groupAfterClear = await h.dir.rules.all({ fresh: true });
  const noGroupSeen = ((await adaTool("people", {})).body?.result as { group?: unknown; signIn?: string }) ?? {};
  const ruleAnyone = await adaTool("set_access", { action: "sign_in", rule: "anyone" });
  const rulePeople = await adaTool("set_access", { action: "sign_in", rule: "people" });
  const ruleBad = await adaTool("set_access", { action: "sign_in", rule: "everyone" });
  const ruleNone = await adaTool("set_access", { action: "sign_in" });
  const groupBadKind = await adaTool("set_access", { action: "group", kind: "team", value: "example.com" });
  const retired = [
    await adaTool("set_access", { action: "add", kind: "workspace", value: "example.com" }),
    await adaTool("set_access", { action: "remove", id: 1 }),
    await adaTool("set_access", { action: "anyone", on: true }),
  ];
  const signInAfter = [await h.dir.signIn({ fresh: true }), (await h.dir.rules.all({ fresh: true })).length];
  const pubOn = await adaTool("set_access", { action: "public", on: true });
  const pubBad = await adaTool("set_access", { action: "public", on: 1 });
  const accBad = await adaTool("set_access", { action: "nope" });

  const setStrNum = await adaTool("set_setting", { key: "sign_in_days", value: "7" });
  const setReset = await adaTool("set_setting", { key: "sign_in_days", reset: true });
  const setNoVal = await adaTool("set_setting", { key: "sign_in_days" });
  const changesRes = await adaTool("settings", { changes: true, limit: 10 });
  const settingsRes = await adaTool("settings", {});
  const signInRes = await adaTool("sign_in", {});
  check(
    failures,
    addWait.status === 200 &&
      typeof waitPersonId === "number" &&
      roleWait.status === 200 &&
      (roleWait.body?.result as { role?: string } | undefined)?.role === "admin" &&
      roleBob.status === 200 &&
      roleBobBack.status === 200 &&
      peopleRes.status === 200 &&
      listedUsers.some((u) => u.login === "ada") &&
      listedUsers.some((u) => u.login === "bob") &&
      listedUsers.some((u) => u.waiting === true && u.person === waitPersonId) &&
      !listedUsers.some((u) => u.login === "eve") &&
      removeByEmail.status === 400 &&
      removeAdmin.status === 403 &&
      removeUnknown.status === 404 &&
      bobBefore?.access === true &&
      removeByLogin.status === 200 &&
      (removeByLogin.body?.result as { login?: string } | undefined)?.login === "bob" &&
      bobAfter?.access === false &&
      bobAfter.role === "user" &&
      bobAfter.ended === 0 &&
      listedAfter.some((u) => u.login === "ada") &&
      !listedAfter.some((u) => u.login === "bob") &&
      (await h.dir.users.get("ada", { fresh: true }))?.role === "admin" &&
      removeMissing.status === 403 &&
      removeWait.status === 200 &&
      badUserAction.status === 400 &&
      addMissingArg.status === 400 &&
      setGroup.status === 200 &&
      accessOf(setGroup)?.kind === "workspace" &&
      accessOf(setGroup)?.value === "example.com" &&
      ruleGroup.status === 200 &&
      accessOf(ruleGroup)?.signIn === "group" &&
      accessOf(ruleGroup)?.before === "people" &&
      groupSeen.signIn === "group" &&
      groupSeen.group?.kind === "workspace" &&
      groupSeen.group?.value === "example.com" &&
      clearGroup.status === 200 &&
      accessOf(clearGroup)?.group === null &&
      groupAfterClear.length === 0 &&
      noGroupSeen.signIn === "group" &&
      noGroupSeen.group === null &&
      ruleAnyone.status === 200 &&
      accessOf(ruleAnyone)?.signIn === "anyone" &&
      accessOf(ruleAnyone)?.before === "group" &&
      rulePeople.status === 200 &&
      accessOf(rulePeople)?.signIn === "people" &&
      ruleBad.status === 400 &&
      ruleNone.status === 400 &&
      groupBadKind.status === 400 &&
      retired.every((r) => r.status === 400) &&
      signInAfter.join() === "people,0" &&
      pubOn.status === 200 &&
      pubBad.status === 400 &&
      accBad.status === 400 &&
      setStrNum.status === 200 &&
      (setStrNum.body?.result as { value?: number } | undefined)?.value === 7 &&
      setReset.status === 200 &&
      setNoVal.status === 400 &&
      changesRes.status === 200 &&
      Array.isArray((changesRes.body?.result as { changes?: unknown[] } | undefined)?.changes) &&
      settingsRes.status === 200 &&
      signInRes.status === 200,
    "server/operations/admin.ts set_user/people/set_access/settings checks failed"
  );
}
