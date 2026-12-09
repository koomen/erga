// Protocol & boundary verification helpers for `security.access.no-admin-remove` and `security.grants.readd-callback-succeeds-at-once`.
// Pure helper module (no defineOracle), imported only by `dev/oracles/security/sign-in-decides.ts`.

import { ALB_HEADERS } from "../../../gate/alb.ts";
import { callerOf, type Proven } from "../../../gate/caller.ts";
import { fromPrivate } from "../../../gate/private.ts";
import {
  ACCESS_SIGN_OUT,
  ASK,
  HEALTH,
  type Config as GateConfig,
  type Req as GateRequest,
  PRIVATE,
  RESOURCE,
  SIGN_IN,
  after,
  edge,
  gate,
  seal,
} from "../../../gate/core.ts";
import { webPort } from "../../../gate/port.ts";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { Directory, NotAllowed, NotFound, roleMay } from "../../../server/directory/index.ts";
import { runOn, text, toWeb } from "../../../server/http.ts";
import { serverApi } from "../../../server/api.ts";
import { accessAgentLabel, actingAdmin, refusedAgent, sessionOf, signedOut, viewRequest } from "../../../server/identity/admit.ts";
import { SIGNED_OUT } from "../../../server/identity/caller.ts";
import { cookieName } from "../../../server/identity/cookies.ts";
import { type Maker } from "../../../server/identity/grants.ts";
import { gated } from "../../../server/identity/mount.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { APP_HOST, asCaller, makeHttpsApp, PAGES_DOMAIN, PLAN_KEY, PLAN_NOW_MS, PLAN_NOW_S, planGateConfig } from "../https-app.ts";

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
async function checkUsersDirectoryAdmitCore(failures: string[]): Promise<void> {
  let now = PLAN_NOW_MS;
  Date.now = () => now;
  try {
    const newsSeen: string[] = [];
    const permsSeen: [string, number][] = [];
    const h = makeHttpsApp({ signInMode: "oauth" });
    const dir = new Directory(h.sql, {
      admins: ["root"],
      providers: ["github", "google"],
      lookup: async (_p, login) => (login === "octocat" ? { subject: "gh-octo", handle: "Octocat" } : null),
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
    const badLogin = await throwsOf(() => dir.users.add(root, "BAD!"), NotAllowed);
    const demoteBootAdd = await throwsOf(() => dir.users.add(root, "root", { role: "user" }), NotAllowed);
    const demoteBootRole = await throwsOf(() => dir.users.setRole(root, "root", "user"), NotAllowed);
    const roleUnknown = await throwsOf(() => dir.users.setRole(root, "ghost-user", "admin"), NotFound);
    const nonAdminSetRole = await throwsOf(() => dir.users.setRole({ login: "bob", admin: true }, "ada", "user"), NotAllowed);
    const nonAdminLocked = await throwsOf(() => dir.users.setRole({ login: "ada", admin: false }, "bob", "admin"), NotAllowed);

    // Last-admin refusal on a directory without bootstrap admins.
    const soloSql = memory();
    const solo = new Directory(soloSql);
    await soloSql.run("INSERT INTO users (login, name, role, access, created) VALUES ('sole', 'Sole', 'admin', 'user', 1)");
    const lastAdminBlocked = await throwsOf(() => solo.users.setRole({ login: "sole", admin: true }, "sole", "user"), NotAllowed);

    // Users.add (added vs role changelog, access:false, allowed negative re-read), rememberRow, evictBefore, signedIn, avatars.
    const carol = await dir.users.add({ ...root, via: "admin-cli" }, "carol", { role: "user", access: false });
    const carolDeniedIn = await dir.users.signedIn("carol", "Carol", { create: false });
    const carolDeniedAllow = await dir.users.allowed("carol");
    await h.sql.run("UPDATE users SET access = 1 WHERE login = 'carol'");
    const carolAllowedAfterSql = await dir.users.allowed("carol");
    await dir.users.setRole(root, "carol", "admin");
    const carolSameAdm = await dir.users.setRole(root, "carol", "admin");
    const carolDemoted = await dir.users.setRole(root, "carol", "user");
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
    const userList = await dir.users.list(root);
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

    // 2. Directory: maySignIn cache/version/forgetAccess/fresh, addUser (login lookup, email, keeps, bootstrap, errors), setAnyoneSignIn (OAuth vs SSO), whyNoShare, joining, access/decide/homeRole/share.
    await dir.users.add(root, "bob", { access: false });
    const bobUser = (await dir.users.get("bob", { fresh: true }))!;
    const mayBeforeRule = await dir.maySignIn(bobUser);
    await h.sql.run("INSERT INTO access_rules (kind, value, created) VALUES ('workspace', 'example.com', 1)");
    now += 9_999;
    const mayStillCached = await dir.maySignIn(bobUser);
    const mayFreshBypass = await dir.maySignIn(bobUser, { fresh: true });
    dir.forgetAccess("bob");
    now += 10_000;
    const mayAfterForget = await dir.maySignIn(bobUser);
    await h.sql.run("DELETE FROM access_rules");
    dir.rules.forget();
    const mayAfterRuleGone = await dir.maySignIn(bobUser);
    await dir.setAnyoneSignIn(root, true);
    const mayAfterOpen = await dir.maySignIn(bobUser);
    await dir.setAnyoneSignIn(root, false);
    const mayAfterClose = await dir.maySignIn(bobUser);

    const addBoot = await dir.addUser(root, { provider: "github", handle: "root" }, "admin");
    const addMissGh = await throwsOf(() => dir.addUser(root, { provider: "github", handle: "nobody-gh" }, "user"), NotAllowed);
    const addWaitGh = await dir.addUser(root, { provider: "github", handle: "octocat" }, "user");
    const addExistingEmail = await dir.addUser(root, { provider: "google", handle: "ada@example.com" }, "admin");
    await dir.identities.link("ada", {
      provider: "google",
      subject: "g-ada",
      handle: "ada@example.com",
      name: "Ada",
      emails: [{ email: "ada@example.com", verified: true }],
      groups: [],
    });
    const addKnownEmail = await dir.addUser(root, { provider: "google", handle: "ada@example.com" }, "admin");
    await h.sql.run(
      "INSERT INTO people (provider, handle, role, created, login) VALUES ('google', 'bob-keep@example.com', 'user', 1, 'bob')"
    );
    const addKeeps = await dir.addUser(root, { provider: "google", handle: "bob-keep@example.com" }, "user");
    const addWaitEmail = await dir.addUser(root, { provider: "google", handle: "newbie@example.com" }, "user");
    const noLookupDir = new Directory(h.sql, { admins: ["root"], providers: ["github"] });
    const addNoLookup = await throwsOf(() => noLookupDir.addUser(root, { provider: "github", handle: "octocat" }, "user"), NotAllowed);
    const ssoDir = new Directory(h.sql, { admins: ["root"], providers: ["sso"] });
    const ssoNoAnyone = await throwsOf(() => ssoDir.setAnyoneSignIn(root, true), NotAllowed);
    const ssoAlwaysMay = await ssoDir.maySignIn({ ...bobUser, access: false });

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
    const whyNoBob = await dir.whyNoShare("bob");
    const whyNoUnknown = await dir.whyNoShare("never-signed");
    const whyNoAda = await dir.whyNoShare("ada");
    const docBob = (await dir.get("docsi001"))!;
    const accOnlyWrong = await dir.access({ login: "bob", onlyDoc: "docsi002" }, docBob);
    const accOnlyRight = await dir.access({ login: "bob", onlyDoc: "docsi001" }, docBob);
    const homeAdm = await dir.homeRole({ login: "ada", admin: true }, { owner: HOME_OWNER }, null);
    const homeUser = await dir.homeRole({ login: "bob", admin: true }, { owner: HOME_OWNER }, null);
    await dir.setPublicSharing(root, true);
    await dir.share({ login: "bob" }, "docsi001", "*", "viewer");
    const pubBeforeOff = await dir.isPublic("docsi001");
    const adaViaLink = await dir.access({ login: "ada" }, docBob);
    await dir.setPublicSharing(root, false);
    const pubAfterOff = await dir.isPublic("docsi001");
    const adaAfterOff = await dir.access({ login: "ada" }, docBob);
    check(
      failures,
      mayBeforeRule === false &&
        mayStillCached === false &&
        mayFreshBypass === true &&
        mayAfterForget === true &&
        mayAfterRuleGone === false &&
        mayAfterOpen === true &&
        mayAfterClose === false &&
        Boolean(addBoot.note?.includes("already an admin")) &&
        addMissGh &&
        addWaitGh.person?.handle === "octocat" &&
        addExistingEmail.person?.handle === "ada@example.com" &&
        Boolean(addKnownEmail.note?.includes("already an admin")) &&
        addKeeps.user?.login === "bob" &&
        addWaitEmail.person?.handle === "newbie@example.com" &&
        addNoLookup &&
        ssoNoAnyone &&
        ssoAlwaysMay === true &&
        joinNewbie.may === true &&
        joinNewbie.person?.handle === "newbie@example.com" &&
        joinStranger === false &&
        whyNoBob === null &&
        whyNoUnknown != null &&
        whyNoAda === null &&
        accOnlyWrong === null &&
        accOnlyRight === "owner" &&
        roleMay("editor", "edit") &&
        !roleMay("viewer", "edit") &&
        homeAdm === "editor" &&
        homeUser === "viewer" &&
        pubBeforeOff === true &&
        adaViaLink === "viewer" &&
        pubAfterOff === false &&
        adaAfterOff === null &&
        permsSeen.some(([id]) => id === "docsi001") &&
        newsSeen.length > 0,
      "core directory boundaries failed"
    );

    // 3. Admit: memoization, unknown sub, exact sessionsEnded & independent user.ended, signedOut (200/400/POST/Access/non-ended), tooOld (page hours/2 vs API hours, /auth, gate), agents=off/privateHost, Access OAuth + labels, viewRequest, actingAdmin.
    const adaMaker: Maker = { login: "ada", provider: ada.provider, subject: ada.sub };
    const bobMaker: Maker = { login: "bob", provider: bob.provider, subject: bob.sub };
    const gDoc = await h.grants.make(bobMaker, "DocTok", { scope: "document", docId: "docsi001" });
    const gAdm = await h.grants.make(adaMaker, "AdmTok", { scope: "admin" });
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

    await h.dir.identities.link("ada", {
      provider: "access",
      subject: "acc-ada",
      handle: "ada@example.com",
      name: "Ada",
      emails: [{ email: "ada@example.com", verified: true }],
      groups: [],
    });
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
    await h.grants.setScope(adaMaker, accSess!.agent!.id, "admin", now);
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

    // tooOld: hours = 2 -> 1h page redirected, 1.5h /auth & API admitted, 2h API refused, gate mode redirects to SIGN_IN.
    await h.dir.config.set(root, "sign_in_recheck_hours", 2);
    await h.dir.identities.link("bob", {
      provider: "sso",
      subject: bob.sub,
      handle: "bob@example.com",
      name: "Bob",
      emails: [{ email: "bob@example.com", verified: true }],
      groups: [],
    });
    const halfPageReq = pReq(bob.provider, bob.sub, "Bob", "/documents", "GET", "document", now - 3_600_000);
    const halfPageSess = await sessionOf(h.platform, halfPageReq);
    const halfPageResp = signedOut(h.platform, halfPageReq, text("ok", 200));
    const midAuthSess = await sessionOf(
      h.platform,
      pReq(bob.provider, bob.sub, "Bob", "/auth/github", "GET", "document", now - 90 * 60_000)
    );
    const midApiSess = await sessionOf(h.platform, pReq(bob.provider, bob.sub, "Bob", "/api/tools", "GET", undefined, now - 90 * 60_000));
    const exactApiReq = pReq(bob.provider, bob.sub, "Bob", "/api/tools", "GET", undefined, now - 2 * 3_600_000);
    const exactApiSess = await sessionOf(h.platform, exactApiReq);
    const gatePlat = {
      ...h.platform,
      signIn: makeHttpsApp({ signInMode: "gate" }).platform.signIn,
    };
    const gateOldReq = pReq(bob.provider, bob.sub, "Bob", "/documents", "GET", "document", now - 2 * 3_600_000);
    await sessionOf(gatePlat, gateOldReq);
    const gateOldResp = signedOut(gatePlat, gateOldReq, text("ok", 200));
    await h.dir.config.set(root, "sign_in_recheck_hours", null);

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
        halfPageSess === null &&
        halfPageResp.status === 302 &&
        Boolean(halfPageResp.headers.location?.startsWith("/auth/github?next=")) &&
        midAuthSess?.login === "bob" &&
        midApiSess?.login === "bob" &&
        exactApiSess === null &&
        gateOldResp.status === 302 &&
        Boolean(gateOldResp.headers.location?.startsWith(`${SIGN_IN}?next=`)) &&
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

/** Exercises `server/api.ts`, `server/operations/admin.ts`, and shared core boundaries for `security.access.no-admin-remove`. */
export async function checkNoAdminRemoveBoundaries(failures: string[]): Promise<void> {
  await checkUsersDirectoryAdmitCore(failures);

  const h = makeHttpsApp({ signInMode: "oauth" });
  const root = { login: "root", admin: true };
  const ada = await h.seedUser("ada", { role: "admin", email: "ada@example.com" });
  const bob = await h.seedUser("bob", { role: "user", email: "bob@example.com" });
  await h.seedUser("eve", { role: "user", email: "eve@example.com" });
  await h.dir.users.add(root, "eve", { access: false });
  const adaMaker: Maker = { login: "ada", provider: ada.provider, subject: ada.sub };
  const gAdaDocs = await h.grants.make(adaMaker, "AdaDocs", { scope: "documents" });
  const gAdaAdm = await h.grants.make(adaMaker, "AdaAdm", { scope: "admin" });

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

  // 2. server/operations/admin.ts: set_user (add/role/remove waiting invite ONLY/bad action/missing args), people (excludes access:false), set_access (add/remove/anyone/public/bad), settings & set_setting (coercion & reset).
  const addWait = await adaTool("set_user", { action: "add", provider: "google", handle: "waiter@example.com", role: "user" });
  const waitPersonId = (addWait.body?.result as { person?: { person?: number } } | undefined)?.person?.person;
  const roleWait = await adaTool("set_user", { action: "role", person: waitPersonId, role: "admin" });
  const roleBob = await adaTool("set_user", { action: "role", login: "bob", role: "admin" });
  const roleBobBack = await adaTool("set_user", { action: "role", login: "bob", role: "user" });
  const peopleRes = await adaTool("people", {});
  const listedUsers =
    (peopleRes.body?.result as { users?: { login?: string; waiting?: boolean; person?: number }[] } | undefined)?.users ?? [];
  const removeByLogin = await adaTool("set_user", { action: "remove", login: "bob" });
  const removeMissing = await adaTool("set_user", { action: "remove", person: 999999 });
  const removeWait = await adaTool("set_user", { action: "remove", person: waitPersonId });
  const badUserAction = await adaTool("set_user", { action: "ban", login: "bob" });
  const addMissingArg = await adaTool("set_user", { action: "add", provider: "google" });

  const addRule = await adaTool("set_access", { action: "add", kind: "workspace", value: "example.com" });
  const ruleId = (addRule.body?.result as { id?: number } | undefined)?.id;
  const remRule = await adaTool("set_access", { action: "remove", id: ruleId });
  const anyOn = await adaTool("set_access", { action: "anyone", on: true });
  const anyOff = await adaTool("set_access", { action: "anyone", on: false });
  const anyBad = await adaTool("set_access", { action: "anyone", on: "yes" });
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
      removeByLogin.status === 400 &&
      removeMissing.status === 403 &&
      removeWait.status === 200 &&
      (await h.dir.users.get("bob", { fresh: true }))?.access === true &&
      badUserAction.status === 400 &&
      addMissingArg.status === 400 &&
      addRule.status === 200 &&
      typeof ruleId === "number" &&
      remRule.status === 200 &&
      anyOn.status === 200 &&
      anyOff.status === 200 &&
      anyBad.status === 400 &&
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

/** Exercises `server/identity/mount.ts`, `gate/core.ts`, and shared core boundaries for `security.grants.readd-callback-succeeds-at-once`. */
export async function checkReAddAndMountBoundaries(failures: string[]): Promise<void> {
  await checkUsersDirectoryAdmitCore(failures);

  // 1. server/identity/mount.ts: ALB route, privateAgent listener (wrong host / missing deploy.app -> 404, http -> https + ALB stripped), SSO exchange null -> signInFailed, devRequest.
  const albBase = makeHttpsApp({ signInMode: "gate" });
  const albPlatform = {
    ...albBase.platform,
    deploy: { ...albBase.platform.deploy, app: APP_HOST },
    signIn: {
      mode: "gate" as const,
      at: "alb" as const,
      alb: {
        signer: "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/erga/abcdef0123456789",
        issuer: "https://idp.example.com",
        client: "cid",
      },
      devLogin: null,
      encryptionKey: null,
    },
  };
  const albNoHdr = await gated(albPlatform, new Request(`https://${APP_HOST}/documents`), albBase.callApp);

  // Private agent listener on ALB gate: wrong host -> 404, missing deploy.app -> 404, valid privateHost (http normalized to https + ALB/gate headers stripped) -> gate handles.
  const privHost = "mcp.app.example.com";
  const privKey = `${PLAN_KEY}-priv`;
  const privPlatform = {
    ...albPlatform,
    privateAgent: { host: privHost, key: privKey },
    oauth: { redirects: [], trustedRedirects: [], privateHost: privHost },
  };
  const privEdgeKey = await (async () => {
    const { edgeKey } = await import("../../../server/identity/caller.ts");
    return edgeKey(privPlatform.secret);
  })();
  const privTok = await seal(webPort, privEdgeKey, "a", { p: "sso", sub: "sub-ada", g: "g1" }, Math.floor(Date.now() / 1000) + 3600);

  // Regression checks for Bun empty-Headers Request copy bug: stripping ALL headers must never leak gate/ALB secrets.
  let strippedDirectSeen: Request | null = null;
  const strippedNoBearer = await fromPrivate(
    new Request(`https://${privHost}/mcp`, {
      headers: {
        [PRIVATE]: privKey,
        "x-erga-caller": "forged",
        ...Object.fromEntries(ALB_HEADERS.map((h) => [h, "forged"])),
      },
    }),
    { shell: APP_HOST, host: privHost, key: privKey, edgeKey: () => privEdgeKey },
    async (r) => {
      strippedDirectSeen = r;
      return new Response("ok", { status: 200 });
    }
  );
  const strippedWithBearer = await fromPrivate(
    new Request(`https://${privHost}/mcp`, {
      headers: {
        [PRIVATE]: privKey,
        "x-erga-caller": "forged",
        authorization: `Bearer ${privTok}`,
        ...Object.fromEntries(ALB_HEADERS.map((h) => [h, "forged"])),
      },
    }),
    { shell: APP_HOST, host: privHost, key: privKey, edgeKey: () => privEdgeKey },
    async (r) => {
      strippedDirectSeen = r;
      return new Response("ok", { status: 200 });
    }
  );
  const strippedReq = strippedDirectSeen as Request | null;
  const strippedCaller = strippedReq ? callerOf(strippedReq) : null;
  check(
    failures,
    strippedNoBearer.status === 401 &&
      strippedWithBearer.status === 200 &&
      strippedReq != null &&
      !strippedReq.headers.has(PRIVATE) &&
      !strippedReq.headers.has("authorization") &&
      strippedCaller?.kind === "agent" &&
      strippedCaller.sub === "sub-ada" &&
      ALB_HEADERS.every((h) => !strippedReq.headers.has(h)),
    "fromPrivate leaked stripped secret or ALB headers when no other headers remained"
  );

  const privWrongHost = await gated(
    privPlatform,
    new Request(`https://${APP_HOST}/mcp`, { headers: { [PRIVATE]: privKey } }),
    albBase.callApp
  );
  const privNoApp = await gated(
    { ...privPlatform, deploy: { ...privPlatform.deploy, app: null } },
    new Request(`https://${privHost}/mcp`, { headers: { [PRIVATE]: privKey } }),
    albBase.callApp
  );
  let privSeenUrl = "";
  let privHadAlb: boolean | null = null;
  const privHttpNorm = await gated(
    privPlatform,
    new Request(`http://${privHost}/mcp`, {
      method: "POST",
      headers: { [PRIVATE]: privKey, authorization: `Bearer ${privTok}`, "x-amzn-oidc-data": "forged" },
      body: "{}",
    }),
    async (req) => {
      privSeenUrl = req.url;
      privHadAlb = req.headers.has("x-amzn-oidc-data");
      return new Response("ok", { status: 200 });
    }
  );

  // Inside SSO mode: null exchange renders signInFailed error page.
  const failSsoApp = makeHttpsApp({ signInMode: "gate", ssoExchange: async () => null });
  const failStart = await gated(
    failSsoApp.platform,
    new Request(`https://${APP_HOST}/_edge/sign-in?next=%2Fdocuments`),
    failSsoApp.callApp
  );
  const failCookie =
    failStart.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-signin="))
      ?.split(";")[0] ?? "";
  const failLoc = failStart.headers.get("location");
  const failState = failLoc ? new URL(failLoc).searchParams.get("state") : "";
  const failCb = await gated(
    failSsoApp.platform,
    new Request(`https://${APP_HOST}/_edge/callback?code=bad&state=${encodeURIComponent(failState ?? "")}`, {
      headers: { cookie: failCookie },
    }),
    failSsoApp.callApp
  );

  // Local devRequest: auto-signs-in on localhost with devLogin and ?user=Ada Lovelace -> ada-lovelace; ignores non-dev HTTPS.
  const devApp = makeHttpsApp({ signInMode: "oauth" });
  const devPlat = {
    ...devApp.platform,
    deploy: { ...devApp.platform.deploy, app: null },
    dev: (u: URL) => u.hostname === "127.0.0.1",
    signIn: { ...devApp.platform.signIn, devLogin: "pete" },
  };
  let devCaller1 = { kind: "none" } as Proven;
  await gated(devPlat, new Request("http://127.0.0.1:8787/documents"), async (req) => {
    devCaller1 = callerOf(req);
    return new Response("ok");
  });
  let devCallerAs = { kind: "none" } as Proven;
  await gated(devPlat, new Request("http://127.0.0.1:8787/documents?user=Ada%20Lovelace"), async (req) => {
    devCallerAs = callerOf(req);
    return new Response("ok");
  });
  let devSignedOutKept = { kind: "none" } as Proven;
  const devOutName = cookieName(new URL("http://127.0.0.1:8787/documents"), SIGNED_OUT);
  await gated(devPlat, new Request("http://127.0.0.1:8787/documents", { headers: { cookie: `${devOutName}=1` } }), async (req) => {
    devSignedOutKept = callerOf(req);
    return new Response("ok");
  });
  const dc1 = devCaller1 as Proven;
  const dcAs = devCallerAs as Proven;
  const dcOut = devSignedOutKept as Proven;
  check(
    failures,
    privWrongHost.status === 404 &&
      privWrongHost.headers.get("cache-control") === "no-store" &&
      privNoApp.status === 404 &&
      privHttpNorm.status === 200 &&
      privSeenUrl === `https://${privHost}/mcp` &&
      privHadAlb === false &&
      failCb.status >= 400 &&
      albNoHdr.status === 401 &&
      dc1.kind === "person" &&
      dc1.sub === "pete" &&
      dcAs.kind === "person" &&
      dcAs.sub === "ada-lovelace" &&
      dcOut.kind === "none",
    "server/identity/mount.ts private/sso-fail/alb/dev checks failed"
  );

  // 2. gate/core.ts: content host NOBODY, unknown host 404, dupQuery 400, HEALTH GET vs POST, framed sign-in 401, CSRF elsewhere 403, Bearer invalid/valid/off, callback errors, signed-out, after("out"), Access mode.
  const cfg: GateConfig = planGateConfig({ key: PLAN_KEY, agents: "oauth", open: false });
  const nowS = PLAN_NOW_S;
  const gReq = (overrides: Partial<GateRequest> = {}): GateRequest =>
    ({
      method: "GET",
      host: APP_HOST,
      path: "/documents",
      query: {},
      headers: {},
      cookies: {},
      now: PLAN_NOW_MS,
      ...overrides,
    }) as GateRequest;
  const goodPersonTok = await seal(
    webPort,
    PLAN_KEY,
    "s",
    { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: PLAN_NOW_MS, e: nowS + 3600 },
    nowS + 3600
  );
  const goodAgentTok = await seal(webPort, PLAN_KEY, "a", { p: "sso", sub: "sub-ada", g: "grant-1" }, nowS + 3600);
  const gContent = await gate(
    gReq({
      host: `doc1.${PAGES_DOMAIN}`,
      path: "/",
      cookies: { "__Host-erga": [goodPersonTok] },
      headers: { authorization: `Bearer ${goodAgentTok}` },
    }),
    cfg,
    webPort
  );
  const gUnknownHost = await gate(gReq({ host: "other.example.com" }), cfg, webPort);
  const gDup = await gate(gReq({ dupQuery: true }), cfg, webPort);
  const healthCfg: GateConfig = { ...cfg, health: HEALTH };
  const gHealthGet = await gate(gReq({ path: HEALTH }), healthCfg, webPort);
  const gHealthPost = await gate(gReq({ method: "POST", path: HEALTH }), healthCfg, webPort);
  const gHealthOff = await gate(gReq({ path: HEALTH }), { ...cfg, health: undefined }, webPort);
  const gFramed = await gate(gReq({ headers: { "sec-fetch-dest": "iframe" } }), cfg, webPort);
  const gCsrf = await gate(
    gReq({
      method: "POST",
      path: "/api/tools/people",
      cookies: { "__Host-erga": [goodPersonTok] },
      headers: { origin: "https://evil.example.com" },
    }),
    cfg,
    webPort
  );
  const gBadBearer = await gate(gReq({ path: "/mcp", headers: { authorization: "Bearer not-a-token" } }), cfg, webPort);
  const gGoodBearer = await gate(gReq({ path: "/mcp", headers: { authorization: `Bearer ${goodAgentTok}` } }), cfg, webPort);
  const gOffBearer = await gate(
    gReq({ path: "/mcp", headers: { authorization: `Bearer ${goodAgentTok}` } }),
    planGateConfig({ key: PLAN_KEY, agents: "off" }),
    webPort
  );
  const gAuthzAgentBlocked = await gate(
    gReq({ path: "/oauth/authorize", headers: { authorization: `Bearer ${goodAgentTok}` } }),
    cfg,
    webPort
  );
  const gPassDup = await edge(gReq({ path: "/_edge/sign-in", dupQuery: true }), cfg, webPort);
  const gPassPost = await edge(gReq({ method: "POST", path: "/_edge/sign-in" }), cfg, webPort);
  const gPassFramed = await edge(gReq({ path: "/_edge/sign-in", headers: { "sec-fetch-dest": "iframe" } }), cfg, webPort);
  const gPassBadIdp = await edge(gReq({ path: "/_edge/sign-in", query: { idp: "nope" } }), cfg, webPort);
  const gCbNoState = await edge(gReq({ path: "/_edge/callback", query: { code: "c" } }), cfg, webPort);
  const gCbErr = await edge(gReq({ path: "/_edge/callback", query: { error: "access_denied" } }), cfg, webPort);
  const gAfterOut = await after(gReq({ cookies: { "__Host-erga": [goodPersonTok] } }), cfg, webPort, "out", { kind: "none" });
  const accessCfg: GateConfig = { ...cfg, idp: "access" };
  const gAccessOut = await after(gReq({}), accessCfg, webPort, "out", { kind: "none" });
  const gAccessSignIn = await edge(gReq({ path: "/_edge/sign-in" }), accessCfg, webPort);
  check(
    failures,
    gContent.do === "forward" &&
      gContent.caller.kind === "none" &&
      gUnknownHost.do === "respond" &&
      gUnknownHost.status === 404 &&
      gDup.do === "respond" &&
      gDup.status === 400 &&
      gHealthGet.do === "forward" &&
      gHealthPost.do === "respond" &&
      gHealthOff.do === "respond" &&
      gFramed.do === "respond" &&
      gFramed.status === 401 &&
      gCsrf.do === "respond" &&
      gCsrf.status === 403 &&
      gBadBearer.do === "respond" &&
      gBadBearer.status === 401 &&
      gGoodBearer.do === "forward" &&
      gGoodBearer.caller.kind === "agent" &&
      gOffBearer.do === "respond" &&
      gOffBearer.status === 401 &&
      gAuthzAgentBlocked.do === "respond" &&
      gAuthzAgentBlocked.status === 403 &&
      gPassDup?.do === "respond" &&
      gPassDup.status === 400 &&
      gPassPost?.do === "respond" &&
      gPassPost.status === 404 &&
      gPassFramed?.do === "respond" &&
      gPassFramed.status === 401 &&
      gPassBadIdp?.do === "respond" &&
      gPassBadIdp.status === 404 &&
      gCbNoState?.do === "respond" &&
      gCbNoState.status === 400 &&
      gCbErr?.do === "respond" &&
      gCbErr.status === 400 &&
      (gAfterOut?.cookies.length ?? 0) >= 2 &&
      (gAccessOut?.cookies.length ?? 0) === 0 &&
      gAccessSignIn?.do === "respond" &&
      gAccessSignIn.status === 404,
    "gate/core.ts content/host/dup/health/csrf/bearer/callback/access checks failed"
  );
}
