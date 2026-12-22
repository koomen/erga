// Protocol & boundary verification helpers for `security.grants.revocation`.
// Pure helper module (no defineOracle), imported only by `dev/oracles/security/grants-revocation.ts`.

import * as Effect from "effect/Effect";
import { TestAgents } from "../../../tests/helpers/person-agents.ts";
import type { BridgeSocketEntry, PanelSocketEntry } from "../../../agents/person/sockets.ts";
import { PING, PONG } from "../../../contracts/room/socket.ts";
import { Participants, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import type { Proven } from "../../../gate/caller.ts";
import { ACCESS_SIGN_OUT, ASK } from "../../../gate/core.ts";
import type { Param } from "../../../server/directory/index.ts";
import { NotAllowed } from "../../../server/directory/users.ts";
import { text } from "../../../server/http.ts";
import { accessAgentLabel, actingAdmin, refusedAgent, sessionOf, signedOut, viewRequest } from "../../../server/identity/admit.ts";
import {
  CODE_USED_TWICE,
  type Grant,
  Grants,
  HANDOFF_TTL_MS,
  type Maker,
  NOT_FOR_AGENTS,
  ScopeError,
} from "../../../server/identity/grants.ts";
import { VIA } from "../../../shared/attribution.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { APP_HOST, asCaller, makeHttpsApp, PLAN_NOW_MS, PLAN_NOW_S } from "../https-app.ts";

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

/** Whether a grant is refused (a ScopeError) with these words. */
const refused = (made: Effect.Effect<unknown, ScopeError>, words: string) =>
  Effect.runPromise(made).then(
    () => false,
    (e) => e instanceof ScopeError && e.message.includes(words)
  );

/** Exercises Grants (make/check/maxDays/good/live/revoke/list/setScope/forAccessClient/handoffs) and Admit + Users invariants. */
export async function checkGrantsAdmitAndUsers(scope: "document" | "documents" | "admin", failures: string[]): Promise<void> {
  let now = PLAN_NOW_MS;
  Date.now = () => now;
  try {
    const revokedEvents: [string, string][] = [];
    const published: { key: string; to?: "admins" | readonly string[] }[] = [];
    const h = makeHttpsApp({
      signInMode: "oauth",
      onRevoked: async (login, id) => {
        revokedEvents.push([login, id]);
      },
    });
    const origPublish = h.dir.publish.bind(h.dir);
    h.dir.publish = (items) => {
      for (const it of items) published.push(it);
      return origPublish(items);
    };
    const root = { login: "root", admin: true };
    const ada = await h.seedUser("ada", { role: "admin" });
    const bob = await h.seedUser("bob", { role: "user" });
    await h.seedDoc("ada", "docada01", "ada-secret");
    await h.seedDoc("bob", "docbob01", "bob-notes");

    const adaMaker: Maker = { login: "ada", provider: ada.provider, subject: ada.sub };
    const bobMaker: Maker = { login: "bob", provider: bob.provider, subject: bob.sub };

    // 1. maxDays(), check(), make() scope/expiry/Rule-1/label/publish boundaries.
    await Effect.runPromise(h.dir.config.set(root, "sign_in_days", 5));
    const maxD = await h.grants.maxDays();
    const capped = await Effect.runPromise(h.grants.check(bobMaker, { scope: "documents", expires: now + 90 * 86_400_000 }, now));
    const shortExp = await Effect.runPromise(h.grants.check(bobMaker, { scope: "documents", expires: now + 60_000 }, now));
    const badScope = await refused(h.grants.check(bobMaker, { scope: "bogus" as never }, now), "isn't a scope");
    const pastExp = await refused(h.grants.check(bobMaker, { scope: "documents", expires: now - 1 }, now), "must be in the future");
    const eqExp = await refused(h.grants.check(bobMaker, { scope: "documents", expires: now }, now), "must be in the future");
    const nonAdminAdm = await refused(h.grants.check(bobMaker, { scope: "admin" }, now), "Only an admin can make an admin token");
    const noDocId = await refused(h.grants.check(bobMaker, { scope: "document" }, now), "needs a document you may open");
    const unownedDoc = await refused(h.grants.check(bobMaker, { scope: "document", docId: "docada01" }, now), "you may open");
    const agentMake = await refused(
      h.grants.make({ ...adaMaker, via: "a shared agent (Bot)" }, "Bad", { scope: "documents" }),
      NOT_FOR_AGENTS
    );

    published.length = 0;
    const gBlank = await Effect.runPromise(h.grants.make(bobMaker, null, { scope: "documents" }));
    const gDoc = await Effect.runPromise(h.grants.make(bobMaker, "  My   Doc  ", { scope: "document", docId: "docbob01" }));
    const gAdm = await Effect.runPromise(h.grants.make(adaMaker, "Ada Admin", { scope: "admin" }));
    check(
      failures,
      maxD === 5 &&
        capped.expires === now + 5 * 86_400_000 &&
        shortExp.expires === now + 60_000 &&
        badScope &&
        pastExp &&
        eqExp &&
        nonAdminAdm &&
        noDocId &&
        unownedDoc &&
        agentMake &&
        gBlank.label === "Agent" &&
        gDoc.label === "My Doc" &&
        gDoc.docId === "docbob01" &&
        published.some((p) => p.key === `token:${gBlank.id}` && Array.isArray(p.to) && p.to.includes("bob")),
      "grants check/make/maxDays/publish boundaries failed"
    );

    // 2. good() + live(): provider/subject/scope/TOUCH_MS/code-replay-revocation.
    const goodWrongP = await h.grants.good({ p: "other", sub: bob.sub, g: gBlank.id }, now);
    const goodWrongSub = await h.grants.good({ p: bob.provider, sub: "wrong", g: gBlank.id }, now);
    const liveEmpty = await h.grants.live("bob", "", now);
    const liveWrongUser = await h.grants.live("ada", gBlank.id, now);
    const liveOk = await h.grants.live("bob", gBlank.id, now);
    const good1 = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gBlank.id }, now);
    const goodAtTouch = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gBlank.id }, now + 5 * 60_000);
    const goodPastTouch = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gBlank.id }, now + 5 * 60_000 + 1);
    check(
      failures,
      goodWrongP === null &&
        goodWrongSub === null &&
        liveEmpty === false &&
        liveWrongUser === false &&
        liveOk === true &&
        good1?.lastUsed === now &&
        goodAtTouch?.lastUsed === now &&
        goodPastTouch?.lastUsed === now + 5 * 60_000 + 1,
      "grants good/live/TOUCH_MS checks failed"
    );

    // Code-exchange replay revokes grant immediately with CODE_USED_TWICE (both mismatched x and missing x after x set).
    const gCode = await Effect.runPromise(h.grants.make(bobMaker, "OAuth CLI", { scope: "documents" }));
    const ex1a = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gCode.id, x: "ex1" }, now);
    const ex1b = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gCode.id, x: "ex1" }, now);
    revokedEvents.length = 0;
    const exReplay = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gCode.id, x: "ex2" }, now);
    const exAfterReplay = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gCode.id, x: "ex1" }, now);
    const gCodeNull = await Effect.runPromise(h.grants.make(bobMaker, "OAuth NullX", { scope: "documents" }));
    const exNullSet = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gCodeNull.id, x: "exA" }, now);
    const exMissingX = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gCodeNull.id }, now);
    const replayLog = await h.sql.all<{ via: string | null }>("SELECT via FROM server_config_versions WHERE via = ?1", CODE_USED_TWICE);
    check(
      failures,
      ex1a?.id === gCode.id &&
        ex1b?.id === gCode.id &&
        exReplay === null &&
        exAfterReplay === null &&
        exNullSet?.id === gCodeNull.id &&
        exMissingX === null &&
        revokedEvents.some(([u, id]) => u === "bob" && id === gCode.id) &&
        replayLog.length === 2,
      "grants code-exchange replay revocation failed"
    );

    // The age of its person's last sign-in stops no grant: only its own end, or a revoke, does.
    await h.sql.run("UPDATE identities SET last_used = ?1 WHERE login = 'bob'", now - 400 * 86_400_000);
    const goodOld = await h.grants.good({ p: bob.provider, sub: bob.sub, g: gBlank.id }, now);
    const liveOld = await h.grants.live("bob", gBlank.id, now);
    await h.sql.run("UPDATE identities SET last_used = ?1 WHERE login = 'bob'", now);
    check(failures, goodOld?.id === gBlank.id && liveOld === true, "a grant must not follow the age of its person's last sign-in");

    // A grant's end, as a room reads it again for an agent's open connection: its row's, and none once it is over.
    check(
      failures,
      (await h.grants.ends("Bob", gBlank.id, now)) === gBlank.expires &&
        (await h.grants.ends("bob", gBlank.id, gBlank.expires - 1)) === gBlank.expires &&
        (await h.grants.ends("bob", gBlank.id, gBlank.expires)) === null &&
        (await h.grants.ends("ada", gBlank.id, now)) === null &&
        (await h.grants.ends("bob", "", now)) === null,
      "a grant's end must be its row's, and none once it has ended, for another person, or with no id"
    );

    // 3. list(), setScope(), revoke(), forAccessClient(), and OAuth handoffs.
    const listed1 = await h.grants.list("bob", 1, 0, now);
    const listedAll = await h.grants.list("bob", 10, 0, now);
    const scopeViaErr = await refused(h.grants.setScope({ ...adaMaker, via: "agent" }, gAdm.id, "documents", now), NOT_FOR_AGENTS);
    const scopeBadErr = await refused(h.grants.setScope(adaMaker, gAdm.id, "bogus" as never, now), "isn't a scope");
    const scopeNonAdm = await refused(h.grants.setScope(bobMaker, gBlank.id, "admin", now), "give an agent admin power");
    const scopeWidenDoc = await refused(h.grants.setScope(bobMaker, gDoc.id, "documents", now), "can't be widened");
    const scopeMiss = await Effect.runPromise(h.grants.setScope(adaMaker, "nope", "documents", now));
    const logBeforeSame = (await h.sql.all("SELECT rowid FROM server_config_versions")).length;
    const scopeSame = await Effect.runPromise(h.grants.setScope(adaMaker, gAdm.id, "admin", now));
    const logAfterSame = (await h.sql.all("SELECT rowid FROM server_config_versions")).length;
    const scopeDown = await Effect.runPromise(h.grants.setScope(adaMaker, gAdm.id, "documents", now));
    const goodDown = await h.grants.good({ p: ada.provider, sub: ada.sub, g: gAdm.id }, now);
    const scopeUp = await Effect.runPromise(h.grants.setScope(adaMaker, gAdm.id, "admin", now));
    const goodUp = await h.grants.good({ p: ada.provider, sub: ada.sub, g: gAdm.id }, now);

    const revWrongUser = await h.grants.revoke("ada", gBlank.id, null, now);
    const revOk = await h.grants.revoke("bob", gBlank.id, "via-test", now, "g-actor");
    const revTwice = await h.grants.revoke("bob", gBlank.id, null, now);
    const listedAfterRev = await h.grants.list("bob", 10, 0, now);
    const cfgRows = await h.sql.all<{ changes: string }>("SELECT changes FROM server_config_versions ORDER BY rowid ASC");
    const cfgChanges = cfgRows.flatMap((r) => JSON.parse(r.changes) as { key?: string; token?: { id?: string; event?: string } }[]);
    const hasScopeLog = cfgChanges.some((c) => c.key === "token" && c.token?.id === gAdm.id && c.token?.event === "scope");
    const hasRevokeLog = cfgChanges.some((c) => c.key === "token" && c.token?.id === gBlank.id && c.token?.event === "revoked");

    // forAccessClient: empty client -> null, auto-create, TOUCH_MS, exact expiry renewal, never recreate after revoke.
    const accEmpty = await h.grants.forAccessClient({ p: "access", sub: bob.sub, c: "   " }, "bob", "CLI", now);
    const acc1 = await h.grants.forAccessClient({ p: "access", sub: bob.sub, c: "cli-1" }, "bob", "Claude", now);
    const told = () => published.filter((p) => p.key === `token:${acc1?.id}`).length;
    const toldMade = told();
    const acc2 = await h.grants.forAccessClient({ p: "access", sub: bob.sub, c: "cli-1" }, "bob", "Claude", now + 5 * 60_000);
    const accTouched = await h.grants.forAccessClient({ p: "access", sub: bob.sub, c: "cli-1" }, "bob", "Claude", now + 5 * 60_000 + 1);
    const [accRow] = await h.sql.all<{ last_used: number }>("SELECT last_used FROM agent_grants WHERE id = ?1", acc1!.id);
    const accWrongLogin = await h.grants.forAccessClient({ p: "access", sub: bob.sub, c: "cli-1" }, "ada", "Claude", now);
    const accRenewed = await h.grants.forAccessClient({ p: "access", sub: bob.sub, c: "cli-1" }, "bob", "Claude", acc1?.expires ?? now);
    const toldRenewed = told();
    await h.grants.revoke("bob", acc1!.id, null, (acc1?.expires ?? now) + 2000);
    const accAfterRev = await h.grants.forAccessClient(
      { p: "access", sub: bob.sub, c: "cli-1" },
      "bob",
      "Claude",
      (acc1?.expires ?? now) + 3000
    );

    // Single-use OAuth handoffs (empty challenge/redirect, approved, denied, exact HANDOFF_TTL_MS boundary).
    const hoEmpty = await h.grants.handoffOutcome("", "http://127.0.0.1/cb", "s", now);
    const hoEmptyUri = await h.grants.handoffOutcome("ch1", "", "s", now);
    const hoNone = await h.grants.handoffOutcome("ch1", "http://127.0.0.1/cb", "s", now);
    const clEmpty = await h.grants.claimHandoff("", "http://127.0.0.1/cb", "s", "approved", now);
    const clEmptyUri = await h.grants.claimHandoff("ch1", "", "s", "approved", now);
    const cl1 = await h.grants.claimHandoff("ch1", "http://127.0.0.1/cb", "s", "approved", now);
    const hoApproved = await h.grants.handoffOutcome("ch1", "http://127.0.0.1/cb", "s", now);
    const cl2 = await h.grants.claimHandoff("ch1", "http://127.0.0.1/cb", "s", "denied", now);
    const clBeforeExp = await h.grants.claimHandoff("ch1", "http://127.0.0.1/cb", "s", "denied", now + HANDOFF_TTL_MS - 1);
    const clExpired = await h.grants.claimHandoff("ch1", "http://127.0.0.1/cb", "s", "denied", now + HANDOFF_TTL_MS);
    const hoDenied = await h.grants.handoffOutcome("ch1", "http://127.0.0.1/cb", "s", now + HANDOFF_TTL_MS + 1);
    check(
      failures,
      listed1.grants.length === 1 &&
        listed1.total === 2 &&
        listedAll.grants.length === 2 &&
        scopeViaErr &&
        scopeBadErr &&
        scopeNonAdm &&
        scopeWidenDoc &&
        scopeMiss === null &&
        scopeSame?.scope === "admin" &&
        logAfterSame === logBeforeSame &&
        scopeDown?.scope === "documents" &&
        goodDown?.scope === "documents" &&
        scopeUp?.scope === "admin" &&
        goodUp?.scope === "admin" &&
        hasScopeLog &&
        revWrongUser === false &&
        revOk === true &&
        revTwice === false &&
        hasRevokeLog &&
        listedAfterRev.total === 1 &&
        accEmpty === null &&
        acc1 != null &&
        acc1.scope === "documents" &&
        acc2?.id === acc1.id &&
        acc2.expires === acc1.expires &&
        acc2.lastUsed === now &&
        accTouched?.lastUsed === now + 5 * 60_000 + 1 &&
        accRow?.last_used === now + 5 * 60_000 + 1 &&
        toldMade === 1 &&
        toldRenewed === 2 &&
        accWrongLogin === null &&
        accRenewed?.id === acc1.id &&
        (accRenewed?.expires ?? 0) > acc1.expires &&
        accAfterRev === null &&
        hoEmpty === null &&
        hoEmptyUri === null &&
        hoNone === null &&
        !clEmpty.claimed &&
        clEmpty.outcome === "denied" &&
        !clEmptyUri.claimed &&
        clEmptyUri.outcome === "denied" &&
        cl1.claimed &&
        hoApproved === "approved" &&
        !cl2.claimed &&
        cl2.outcome === "approved" &&
        !clBeforeExp.claimed &&
        clBeforeExp.outcome === "approved" &&
        clExpired.claimed &&
        hoDenied === "denied",
      "grants list/setScope/revoke/forAccessClient/handoff checks failed"
    );

    // Two requests of one Access client at once: `other` runs between this one's read and its write (`at`).
    const racing = (at: string, other: () => Promise<unknown>) => {
      let ran = false;
      const all = async <T>(q: string, ...p: Param[]) => {
        if (!ran && q.startsWith(at)) {
          ran = true;
          await other();
        }
        return h.sql.all<T>(q, ...p);
      };
      return new Grants({ ...h.sql, all }, h.dir);
    };
    const cli = { p: "access", sub: bob.sub, c: "cli-race" };
    const theirs: (Grant | null)[] = [];
    const once = async (t: number) => void theirs.push(await h.grants.forAccessClient(cli, "bob", "Race", t));
    // First of both: the other's grant.
    const first = await racing("INSERT INTO agent_grants", () => once(now)).forAccessClient(cli, "bob", "Race", now);
    // It ended, and the other renewed it first: this one has it, as renewed.
    const t2 = first?.expires ?? now;
    const lost = await racing("UPDATE agent_grants SET expires", () => once(t2)).forAccessClient(cli, "bob", "Race", t2);
    // It ended again; the other renewed it, and it was revoked, in between: nothing.
    const t3 = lost?.expires ?? now;
    const gone = await racing("UPDATE agent_grants SET expires", async () => {
      await once(t3);
      await h.sql.run("UPDATE agent_grants SET revoked = ?2 WHERE id = ?1", first?.id ?? "", t3);
    }).forAccessClient(cli, "bob", "Race", t3);
    await h.sql.run("DELETE FROM agent_grants WHERE oauth_client_id = 'cli-race'");
    check(
      failures,
      first != null &&
        first.id === theirs[0]?.id &&
        lost?.id === first.id &&
        lost.expires === theirs[1]?.expires &&
        lost.expires > first.expires &&
        gone === null,
      "two requests of an Access client at once: one grant, one renewal, and none once it is revoked"
    );

    // 4. Admit boundaries: scope admin/onlyDoc, agents=off vs privateHost, Access agent, viewRequest, exact-eq sign-out, unknown sub, memoization.
    const mcp = (c: Proven, extra?: Record<string, string>, host = APP_HOST) =>
      asCaller(`https://${host}/mcp`, c, extra ? { headers: extra } : undefined);
    const docSess = await sessionOf(h.platform, mcp({ kind: "agent", p: bob.provider, sub: bob.sub, g: gDoc.id }));
    const admSess = await sessionOf(h.platform, mcp({ kind: "agent", p: ada.provider, sub: ada.sub, g: gAdm.id }));
    const docOnlyAdmin = await actingAdmin(h.dir.users, docSess);
    const admIsAdmin = await actingAdmin(h.dir.users, admSess);

    const offPlat = {
      ...h.platform,
      agents: "off" as const,
      oauth: { redirects: [], privateHost: "mcp.app.example.com" },
    };
    const offPubRefused = await refusedAgent(offPlat, mcp({ kind: "agent", p: ada.provider, sub: ada.sub, g: gAdm.id }));
    const offPrivSess = await sessionOf(
      offPlat,
      mcp({ kind: "agent", p: ada.provider, sub: ada.sub, g: gAdm.id }, undefined, "mcp.app.example.com")
    );

    // Access OAuth client via admit.ts (`who.p == "access" && who.c`) + all accessAgentLabel branches + admin/revoked/non-access guards.
    const uaReq = (ua?: string) => new Request(`https://${APP_HOST}/mcp`, ua ? { headers: { "user-agent": ua } } : undefined);
    const uaLabelsOk =
      accessAgentLabel(uaReq("erga-bridge/1.0"), "c1") === "Erga Bridge" &&
      accessAgentLabel(uaReq("claude-code/1.0"), "c1") === "Claude Code" &&
      accessAgentLabel(uaReq("Anthropic-SDK"), "c1") === "Claude" &&
      accessAgentLabel(uaReq("codex-cli"), "c1") === "Codex" &&
      accessAgentLabel(uaReq("openai-node"), "c1") === "ChatGPT" &&
      accessAgentLabel(uaReq("curl/8"), "abc123456789") === "Access agent (abc12345)" &&
      accessAgentLabel(uaReq(), "!!!") === "Access agent";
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
    const accAgentSess = await sessionOf(
      h.platform,
      mcp({ kind: "agent", p: "access", sub: "acc-ada", g: "", c: "acc-client-9" }, { "user-agent": "claude-code/1.0" })
    );
    await Effect.runPromise(h.grants.setScope(adaMaker, accAgentSess!.agent!.id, "admin", now));
    const accAdminSess = await sessionOf(h.platform, mcp({ kind: "agent", p: "access", sub: "acc-ada", g: "", c: "acc-client-9" }));
    await h.grants.revoke("ada", accAgentSess!.agent!.id, null, now);
    const accRevokedSess = await sessionOf(h.platform, mcp({ kind: "agent", p: "access", sub: "acc-ada", g: "", c: "acc-client-9" }));
    const accUnknownSess = await sessionOf(h.platform, mcp({ kind: "agent", p: "access", sub: "nobody", g: "", c: "acc-client-9" }));
    const nonAccessWithC = await sessionOf(h.platform, mcp({ kind: "agent", p: "github", sub: ada.sub, g: "", c: "acc-client-9" }));

    // viewRequest mark: strips forged caller, allows /d/<doc>, /api/tools/*, and doc address; blocks other docs, /, and anonymous.
    const bobAvatar = "https://avatars.githubusercontent.com/u/42";
    await h.sql.run("UPDATE users SET avatar = ?1 WHERE login = 'bob'", bobAvatar);
    h.dir.users.forget("bob");
    const vReq = (path: string, as: { login: string; doc: string } | null = { login: "bob", doc: "docbob01" }, hdrs = new Headers()) =>
      viewRequest(`https://${APP_HOST}${path}`, { method: "GET", headers: hdrs }, as);
    const forgedHdr = new Headers({
      "x-erga-caller": Buffer.from(
        JSON.stringify({ kind: "person", p: ada.provider, sub: ada.sub, email: "a@e", name: "Ada", i: now, e: PLAN_NOW_S + 3600 })
      ).toString("base64url"),
    });
    const viewOkSess = await sessionOf(h.platform, vReq("/d/docbob01/files/index.html", { login: "bob", doc: "docbob01" }, forgedHdr));
    const viewToolsSess = await sessionOf(h.platform, vReq("/api/tools/list_files"));
    const viewAddrSess = await sessionOf(h.platform, vReq("/bob/bob-notes"));
    const viewRootSess = await sessionOf(h.platform, vReq("/"));
    const viewAnonSess = await sessionOf(h.platform, vReq("/d/docbob01/index.html", null));
    const viewOtherSess = await sessionOf(h.platform, vReq("/d/docada01/files/index.html"));

    // Person: unknown subject, WeakMap memoization, exact-equality sign-out (`account.sessionsEnded` AND `user.ended` independently), signedOut modes.
    const pReq = (p: string, sub: string, name: string, path = "/documents", method = "GET", dest?: string) =>
      asCaller(
        `https://${APP_HOST}${path}`,
        { kind: "person", p, sub, email: "b@e", name, i: now, e: PLAN_NOW_S + 3600 },
        { method, ...(dest ? { headers: { "sec-fetch-dest": dest } } : {}) }
      );
    const unkSess = await sessionOf(h.platform, pReq("github", "unknown-sub", ""));
    const bobFirstReq = pReq(bob.provider, bob.sub, "Bob Builder");
    const p1 = sessionOf(h.platform, bobFirstReq);
    const p2 = sessionOf(h.platform, bobFirstReq);
    const bobFirstSess = await p1;
    const notEndedOut = signedOut(h.platform, bobFirstReq, text("ok", 200));
    const bobBlankName = await sessionOf(h.platform, pReq(bob.provider, bob.sub, "   "));
    await h.dir.users.endSessions("bob", now);
    let signedInCalls = 0;
    const origSignedIn = h.dir.users.signedIn.bind(h.dir.users);
    h.dir.users.signedIn = (...args) => {
      signedInCalls++;
      return origSignedIn(...args);
    };
    const eqEndReq = pReq(bob.provider, bob.sub, "Bob", "/documents?a=1", "GET", "document");
    const eqEndSess = await sessionOf(h.platform, eqEndReq);
    const signedInCallsOnEnded = signedInCalls;
    h.dir.users.signedIn = origSignedIn;
    const eqEndOut200 = signedOut(h.platform, eqEndReq, text("ok", 200));
    const eqEndOut400 = signedOut(h.platform, eqEndReq, text("no", 400));
    const eqEndPostReq = pReq(bob.provider, bob.sub, "Bob", "/documents", "POST", "document");
    await sessionOf(h.platform, eqEndPostReq);
    const eqEndPost401 = signedOut(h.platform, eqEndPostReq, text("no", 401));
    const accessPlat = {
      signIn: { mode: "gate" as const, at: "inside" as const, sso: { idp: "access" } as never, devLogin: null, encryptionKey: null },
    };
    const accEndPageResp = signedOut(accessPlat, eqEndReq, text("no", 401));
    const accEndPostResp = signedOut(accessPlat, eqEndPostReq, text("no", 401));

    // Concurrent race where identities.find saw sessionsEnded=0 while users.signedIn sees ended === who.i (kills admit.ts line 161 independently).
    const origFind = h.dir.identities.find.bind(h.dir.identities);
    h.dir.identities.find = async (p, s) => {
      const r = await origFind(p, s);
      return r ? { ...r, sessionsEnded: 0 } : null;
    };
    const raceEndReq = pReq(bob.provider, bob.sub, "Bob");
    const raceEndSess = await sessionOf(h.platform, raceEndReq);
    const raceEndOut = signedOut(h.platform, raceEndReq, text("ok", 200));
    h.dir.identities.find = origFind;

    check(
      failures,
      docSess?.onlyDoc === "docbob01" &&
        docSess?.admin === undefined &&
        !docOnlyAdmin &&
        admSess?.admin === true &&
        admSess?.onlyDoc === undefined &&
        admIsAdmin &&
        offPubRefused &&
        offPrivSess?.agent?.id === gAdm.id &&
        uaLabelsOk &&
        accAgentSess?.agent?.label === "Claude Code" &&
        accAgentSess?.admin === undefined &&
        accAdminSess?.admin === true &&
        accRevokedSess === null &&
        accUnknownSess === null &&
        nonAccessWithC === null &&
        viewOkSess?.login === "bob" &&
        viewOkSess?.onlyDoc === "docbob01" &&
        viewOkSess?.view === true &&
        viewOkSess?.avatar === bobAvatar &&
        viewToolsSess?.login === "bob" &&
        viewAddrSess?.login === "bob" &&
        viewRootSess === null &&
        viewAnonSess === null &&
        viewOtherSess === null &&
        unkSess === null &&
        p1 === p2 &&
        bobFirstSess?.name === "Bob" &&
        bobFirstSess?.admin === true &&
        bobFirstSess?.avatar === bobAvatar &&
        notEndedOut.headers[ASK] === undefined &&
        bobBlankName?.name === "bob" &&
        eqEndSess === null &&
        signedInCallsOnEnded === 0 &&
        eqEndOut200.headers[ASK] === "out" &&
        eqEndOut400.status === 302 &&
        eqEndOut400.headers[ASK] === "out" &&
        eqEndOut400.headers["cache-control"] === "no-store" &&
        eqEndPost401.status === 401 &&
        eqEndPost401.headers[ASK] === undefined &&
        accEndPageResp.status === 302 &&
        Boolean(accEndPageResp.headers.location?.startsWith(`${ACCESS_SIGN_OUT}?returnTo=`)) &&
        accEndPostResp.status === 401 &&
        raceEndSess === null &&
        raceEndOut.headers[ASK] === "out" &&
        scope.length > 0,
      "admit scope/agents-off/privateHost/access-client/viewRequest/person checks failed"
    );

    // 5. Users boundaries: cache TTL (exact 10_000ms & fresh), bootstrap admin, actsAsAdmin, allowed negative re-read, rememberRow, signedIn, add.
    let evictCount = 0;
    const origAc = h.dir.users.accessChanged;
    h.dir.users.accessChanged = (l) => {
      evictCount++;
      origAc(l);
    };
    const rootBoot = await h.dir.users.get("root");
    const cachedAda = await h.dir.users.get("ada");
    await h.dir.users.get("bob", { fresh: true });
    await h.sql.run("UPDATE users SET role = 'admin' WHERE login = 'bob'");
    now += 9_999;
    const bobStillCached = await h.dir.users.get("bob");
    const bobFreshBeforeTtl = await h.dir.users.get("bob", { fresh: true });
    await h.sql.run("UPDATE users SET role = 'user' WHERE login = 'bob'");
    now += 10_000;
    const bobExpiredCache = await h.dir.users.get("bob");
    const actsStr = await h.dir.users.actsAsAdmin("ada");
    const actsNoFlag = await h.dir.users.actsAsAdmin({ login: "ada", admin: false });
    const actsUser = await h.dir.users.actsAsAdmin({ login: "bob", admin: true });
    const actsAda = await h.dir.users.actsAsAdmin({ login: "ada", admin: true });
    const badLogin = await throwsOf(() => Effect.runPromise(h.dir.users.add(root, "BAD_LOGIN!")), NotAllowed);
    const demoteBoot = await throwsOf(() => Effect.runPromise(h.dir.users.add(root, "root", { role: "user" })), NotAllowed);
    const noAccessUser = await Effect.runPromise(h.dir.users.add({ ...root, via: "admin-cli" }, "carol", { role: "user", access: false }));
    const carolDeniedSignedIn = await h.dir.users.signedIn("carol", "Carol", { create: false });
    const carolDeniedAllowed = await h.dir.users.allowed("carol");
    await h.sql.run("UPDATE users SET access = 1 WHERE login = 'carol'");
    const carolAllowedAfterSql = await h.dir.users.allowed("carol");
    await Effect.runPromise(h.dir.users.add(root, "carol", { role: "admin" }));
    const userLogRows = await h.sql.all<{ changes: string; via: string | null }>(
      "SELECT changes, via FROM server_config_versions WHERE changes LIKE '%carol%' ORDER BY rowid ASC"
    );
    const carolRow = (await h.sql.all<Record<string, unknown>>("SELECT * FROM users WHERE login = 'carol'"))[0]!;
    evictCount = 0;
    h.dir.users.rememberRow(carolRow as never);
    const evAfterSame = evictCount;
    h.dir.users.rememberRow({ ...carolRow, sessions: now + 10 } as never);
    const evAfterEnded = evictCount;
    h.dir.users.rememberRow({ ...carolRow, sessions: now + 10, role: "user" } as never);
    const evAfterRole = evictCount;
    const unkSignedIn = await h.dir.users.signedIn("nobody-yet", "Nobody", { create: false });
    const createdUser = await h.dir.users.signedIn("dave", "Dave", { create: true });
    const createdBoot = await h.dir.users.signedIn("root", "Root", { create: true });
    let bgCalled = false;
    const adaSeen1 = await h.dir.users.signedIn("ada", "Ada", { create: false });
    now += 5 * 60_000 - 1;
    const adaSeenBeforeStep = await h.dir.users.signedIn("ada", "Ada", { create: false });
    now += 1;
    const adaSeenAtStep = await h.dir.users.signedIn("ada", "Ada", {
      create: false,
      background: (p) => {
        bgCalled = true;
        void p;
      },
    });
    const adaRenamed = await h.dir.users.signedIn("ada", "Ada L", { create: false });
    check(
      failures,
      rootBoot?.bootstrap === true &&
        rootBoot?.role === "admin" &&
        cachedAda?.login === "ada" &&
        bobStillCached?.role === "user" &&
        bobFreshBeforeTtl?.role === "admin" &&
        bobExpiredCache?.role === "user" &&
        !actsStr &&
        !actsNoFlag &&
        !actsUser &&
        actsAda &&
        badLogin &&
        demoteBoot &&
        noAccessUser?.access === false &&
        carolDeniedSignedIn === null &&
        carolDeniedAllowed === false &&
        carolAllowedAfterSql === true &&
        userLogRows.some((r) => r.via === "admin-cli" && r.changes.includes('"added"')) &&
        userLogRows.some((r) => r.changes.includes('"role"')) &&
        evAfterSame === 0 &&
        evAfterEnded === 1 &&
        evAfterRole === 2 &&
        unkSignedIn === null &&
        createdUser?.role === "user" &&
        createdBoot?.role === "admin" &&
        adaSeen1?.lastSeen != null &&
        adaSeenBeforeStep?.lastSeen === adaSeen1.lastSeen &&
        (adaSeenAtStep?.lastSeen ?? 0) > adaSeen1.lastSeen &&
        bgCalled &&
        adaRenamed?.name === "Ada L",
      "users cache/actsAsAdmin/add/rememberRow/signedIn checks failed"
    );
  } finally {
    Date.now = REAL_DATE_NOW;
  }
}

/** Exercises Participants.evict + closed presence & PersonAgents bridge/panel/tombstone/in-flight eviction boundaries. */
export async function checkSocketEvictionBoundaries(failures: string[]): Promise<void> {
  let now = PLAN_NOW_MS;
  Date.now = () => now;
  try {
    // 1. Participants.evict: exact targeting by login/who.login/grant, close code 4403 + reason "revoked", closed presence cleanup, other user untouched.
    interface RoomSock extends TabSocket {
      closedCode: number | null;
      closedReason: string | null;
      sent: (string | Uint8Array)[];
    }
    const tabs = new Map<RoomSock, Tab | null>();
    const makeSock = (tab: Tab | null): RoomSock => {
      const s: RoomSock = {
        closedCode: null,
        closedReason: null,
        sent: [],
        send: (m) => s.sent.push(m),
        close: (code = 1000, reason = "") => {
          s.closedCode = code;
          s.closedReason = reason;
          tabs.delete(s);
        },
      };
      tabs.set(s, tab);
      return s;
    };
    const participants = new Participants<RoomSock>(
      {
        all: () => [...tabs.keys()],
        tabOf: (s) => tabs.get(s) ?? null,
        keep: (s, t) => void tabs.set(s, t),
      },
      {
        isOpen: () => false,
        reopen: () => {
          throw new Error("no");
        },
        activity: () => {},
        viewed: () => {
          throw new Error("no");
        },
        greet: () => {},
        avatarOf: () => undefined,
        hello: async () => ({}),
        joined: () => {},
        left: () => {},
        cutVersion: async () => null,
        setTitle: async () => false,
      }
    );
    const sBobG1 = makeSock({
      id: "t1",
      readOnly: false,
      epoch: null,
      person: { id: "bob", name: "Bob" },
      via: VIA.token("A"),
      grant: "g1",
      events: false,
    });
    const sBobG2 = makeSock({
      id: "t2",
      readOnly: false,
      epoch: null,
      person: { id: "bob", name: "Bob" },
      via: VIA.token("B"),
      grant: "g2",
      events: false,
    });
    const sBobWho = makeSock({
      id: "t3",
      readOnly: false,
      epoch: null,
      person: { id: "alias", name: "Bob" },
      who: { login: "bob" },
      events: false,
      presence: { "1": { user: { id: "bob", name: "Bob", color: "#000" } } },
    });
    const sAdaEditor = makeSock({
      id: "t4e",
      readOnly: false,
      epoch: null,
      person: { id: "ada", name: "Ada" },
      events: false,
      presence: { "2": { user: { id: "ada", name: "Ada", color: "#111" } } },
    });
    const sAdaShell = makeSock({ id: "t4", readOnly: false, epoch: null, person: { id: "ada", name: "Ada" }, events: true, shell: true });
    const sNull = makeSock(null);

    const nGrant = participants.evict("bob", "g1");
    const sentAfterG1 = sAdaShell.sent.length;
    const nPerson = participants.evict("bob");
    const sentAfterBob = sAdaShell.sent.length;
    const lastPres = sAdaShell.sent.at(-1);
    const nAda = participants.evict("ada");
    check(
      failures,
      nGrant === 1 &&
        sentAfterG1 === 0 &&
        sBobG1.closedCode === 4403 &&
        sBobG1.closedReason === "revoked" &&
        sBobG2.closedCode === 4403 &&
        sBobWho.closedCode === 4403 &&
        nPerson === 2 &&
        typeof lastPres === "string" &&
        lastPres.includes('"type":"presence"') &&
        lastPres.includes('"ada"') &&
        !lastPres.includes('"bob"') &&
        sentAfterBob === 1 &&
        nAda === 2 &&
        sAdaEditor.closedCode === 4403 &&
        sAdaShell.closedCode === 4403 &&
        sNull.closedCode === null,
      "participants.evict targeted/person/presence/other-user check failed"
    );

    // 2. PersonAgents bridge & panel eviction, PING/PONG, onlyDoc, event caching, tombstones, and in-flight race.
    const h = makeHttpsApp({ signInMode: "oauth" });
    const ada = await h.seedUser("ada", { role: "admin" });
    const bob = await h.seedUser("bob", { role: "user" });
    await h.seedDoc("bob", "docgr001", "notes");
    const bobMaker: Maker = { login: "bob", provider: bob.provider, subject: bob.sub };
    const adaMaker: Maker = { login: "ada", provider: ada.provider, subject: ada.sub };
    const g1 = await Effect.runPromise(h.grants.make(bobMaker, "B1", { scope: "document", docId: "docgr001" }));
    const g2 = await Effect.runPromise(h.grants.make(bobMaker, "B2", { scope: "documents" }));
    const gAda = await Effect.runPromise(h.grants.make(adaMaker, "AdaB", { scope: "documents" }));

    let liveCalls = 0;
    let holdLive: (() => void) | null = null;
    let liveHeldEntered: (() => void) | null = null;
    const origLive = h.grants.live.bind(h.grants);
    h.grants.live = async (login, id, t) => {
      liveCalls++;
      if (holdLive) {
        liveHeldEntered?.();
        await new Promise<void>((r) => {
          const prev = holdLive;
          holdLive = () => {
            prev?.();
            r();
          };
        });
      }
      return origLive(login, id, t);
    };

    const hibBridges: (BridgeSocketEntry & { code: number | null; reason: string | null })[] = [];
    const hibPanels: (PanelSocketEntry & { code: number | null; reason: string | null; sent: string[] })[] = [];
    const makeHibBridge = (sockId: string, login: string, grantId: string) => {
      const b = {
        sockId,
        info: { login, grantId, label: "Hib", onlyDoc: null, origin: `https://${APP_HOST}` },
        code: null as number | null,
        reason: null as string | null,
        send: () => {},
        close: (code = 1000, reason = "") => {
          b.code = code;
          b.reason = reason;
        },
      };
      hibBridges.push(b);
      return b;
    };
    const makeHibPanel = (login: string) => {
      const p = {
        kind: "panel" as const,
        login,
        doc: "docgr001",
        scope: `thread:docgr001:${login}`,
        origin: `https://${APP_HOST}`,
        code: null as number | null,
        reason: null as string | null,
        sent: [] as string[],
        send: (t: string) => p.sent.push(t),
        close: (code = 1000, reason = "") => {
          p.code = code;
          p.reason = reason;
        },
      };
      hibPanels.push(p);
      return p;
    };
    const hbBobG1 = makeHibBridge("hib-bob-g1", "bob", g1.id);
    const hbAda = makeHibBridge("hib-ada", "ada", gAda.id);
    const hpBob = makeHibPanel("bob");
    const hpAda = makeHibPanel("ada");

    const agents = new TestAgents({ sql: objectSql(), platform: h.platform });
    for (const b of hibBridges) agents.bridges.set(b.sockId, b);
    for (const p of hibPanels) agents.panels.add(p);

    const sent1: string[] = [];
    let c1Code: number | null = null;
    let c1Reason: string | null = null;
    const c1 = agents.joinBridge(
      { login: "bob", grantId: g1.id, label: g1.label, onlyDoc: "docgr001", origin: `https://${APP_HOST}` },
      (m) => sent1.push(m),
      (code, reason) => {
        c1Code = code ?? 1000;
        c1Reason = reason ?? "";
      }
    );
    let c2Code: number | null = null;
    const c2 = agents.joinBridge(
      { login: "bob", grantId: g2.id, label: g2.label, onlyDoc: null, origin: `https://${APP_HOST}` },
      () => {},
      (code) => {
        c2Code = code ?? 1000;
      }
    );
    let cAdaCode: number | null = null;
    const cAda = agents.joinBridge(
      { login: "ada", grantId: gAda.id, label: gAda.label, onlyDoc: null, origin: `https://${APP_HOST}` },
      () => {},
      (code) => {
        cAdaCode = code ?? 1000;
      }
    );

    // PING -> PONG, PONG no-op, invalid JSON no-op, onlyDoc refuses foreign doc on hello/bind/event, accepts own doc.
    await c1.message(PING);
    await c1.message(PONG);
    await c1.message("{not-json");
    await c1.message(JSON.stringify({ type: "hello", id: "b1-bad", agent: "claude", label: "B1", doc: "otherdoc" }));
    await c1.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1" }));
    await c1.message(JSON.stringify({ type: "bind", doc: "otherdoc" }));
    await c1.message(JSON.stringify({ type: "event", doc: "otherdoc", ev: { t: "text", text: "nope" } }));
    await c2.message(JSON.stringify({ type: "hello", id: "b2", agent: "codex", label: "B2", doc: "docgr001" }));
    await cAda.message(JSON.stringify({ type: "hello", id: "ba", agent: "claude", label: "AdaB", doc: "docgr001" }));

    // bind + event + unbind panel notifications & isolation (Bob's panel receives model/agent frames, Ada's does not receive Bob's).
    hpBob.sent.length = 0;
    hpAda.sent.length = 0;
    await c2.message(JSON.stringify({ type: "bind", doc: "docgr001" }));
    const bobPanelModelAfterBind = hpBob.sent.some((m) => m.includes('"type":"model"'));
    const adaPanelHeardBobBind = hpAda.sent.length > 0;

    // Event frame within BRIDGE_CHECK_MS (3000ms) reuses cached live check; at BRIDGE_CHECK_MS re-checks.
    const callsBeforeEv = liveCalls;
    now += 2_999;
    await c2.message(JSON.stringify({ type: "event", doc: "docgr001", ev: { t: "busy", busy: true } }));
    const callsAfterCachedEv = liveCalls;
    const bobPanelHeardAgentEv = hpBob.sent.some((m) => m.includes('"type":"agent"'));
    now += 1;
    await c2.message(JSON.stringify({ type: "event", doc: "docgr001", ev: { t: "text", text: "hello" } }));
    const callsAfterExpiredEv = liveCalls;
    await c2.message(JSON.stringify({ type: "unbind", doc: "docgr001" }));

    // Duplicate bridgeId on a new socket replaces and closes the older socket.
    let dupOldClosed = false;
    const cDup1 = agents.joinBridge(
      { login: "ada", grantId: gAda.id, label: "Dup1", onlyDoc: null, origin: `https://${APP_HOST}` },
      () => {},
      () => {
        dupOldClosed = true;
      }
    );
    const cDup2 = agents.joinBridge(
      { login: "ada", grantId: gAda.id, label: "Dup2", onlyDoc: null, origin: `https://${APP_HOST}` },
      () => {},
      () => {}
    );
    await cDup1.message(JSON.stringify({ type: "hello", id: "b-dup", agent: "claude", label: "Dup" }));
    await cDup2.message(JSON.stringify({ type: "hello", id: "b-dup", agent: "claude", label: "Dup" }));

    // Targeted evict(bob, g1.id) closes live c1 + hibernated hbBobG1 (4401 "revoked"), keeps hpBob open, clears live check cache while preserving c1's -1 tombstone.
    const evG1Count = await agents.evict("bob", g1.id);
    const hpBobOpenAfterGrantEvict = hpBob.code === null;
    const callsBeforeTomb = liveCalls;
    await c1.message(JSON.stringify({ type: "bind", doc: "docgr001" }));
    const callsAfterTomb = liveCalls;
    now += 1;
    await c2.message(JSON.stringify({ type: "event", doc: "docgr001", ev: { t: "busy", busy: false } }));
    const callsAfterEvictClearedCache = liveCalls;

    // In-flight race: evict(bob, g2.id) during pending grants.live() sets tombstone (-1) so frame is dropped.
    let enteredResolve!: () => void;
    const entered = new Promise<void>((r) => {
      enteredResolve = r;
    });
    holdLive = () => {};
    liveHeldEntered = enteredResolve;
    const pendingFrame = c2.message(JSON.stringify({ type: "hello", id: "b2-race", agent: "claude", label: "B2-Race", doc: "docgr001" }));
    let enteredLive = false;
    let evG2Count = -1;
    let raceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      enteredLive = await Promise.race([
        entered.then(() => true),
        pendingFrame.then(() => false),
        new Promise<boolean>((r) => {
          raceTimer = setTimeout(() => r(false), 150);
        }),
      ]);
      evG2Count = await agents.evict("bob", g2.id);
    } finally {
      if (raceTimer) clearTimeout(raceTimer);
      const release = holdLive;
      holdLive = null;
      liveHeldEntered = null;
      release?.();
      await pendingFrame;
    }

    // Person-wide evict(bob) closes Bob's panel socket (4401 "revoked") while leaving Ada's panel & bridge open.
    await agents.evict("bob");
    const cAdaOpenAfterEvict = cAdaCode === null;
    const stateBob = await agents.agentState("bob", "docgr001", `https://${APP_HOST}`);
    const stateAda = await agents.agentState("ada", "docgr001", `https://${APP_HOST}`);

    // Dismissed bridge reconnect receives { type: "disconnect" } and closes; bridgeClosed marks bridge disconnected.
    const dismissRes = await agents.disconnectAgent("ada", "docgr001", "local:b-dup");
    const dismissedSent: string[] = [];
    let dismissedClosed = false;
    const cDismissed = agents.joinBridge(
      { login: "ada", grantId: gAda.id, label: "Dup", onlyDoc: null, origin: `https://${APP_HOST}` },
      (m) => dismissedSent.push(m),
      () => {
        dismissedClosed = true;
      }
    );
    await cDismissed.message(JSON.stringify({ type: "hello", id: "b-dup", agent: "claude", label: "Dup", reconnect: true }));
    await cAda.close();
    const stateAdaAfterClose = await agents.agentState("ada", "docgr001", `https://${APP_HOST}`);

    // Defense-in-depth on unwired sockets: revoked grant closes (4401) AND revoked user access closes (4401) with live grant.
    let unwiredCode: number | null = null;
    let unwiredReason: string | null = null;
    const unwired = new TestAgents({ sql: objectSql(), platform: h.platform });
    const g3 = await Effect.runPromise(h.grants.make(bobMaker, "B3", { scope: "documents" }));
    const c3 = unwired.joinBridge(
      { login: "bob", grantId: g3.id, label: g3.label, onlyDoc: null, origin: `https://${APP_HOST}` },
      () => {},
      (code, reason) => {
        unwiredCode = code ?? 1000;
        unwiredReason = reason ?? "";
      }
    );
    await c3.message(JSON.stringify({ type: "hello", id: "b3", agent: "claude", label: "B3" }));
    await h.grants.revoke("bob", g3.id);
    await c3.message(PING);

    let noAccCode: number | null = null;
    const g4 = await Effect.runPromise(h.grants.make(bobMaker, "B4", { scope: "documents" }));
    const c4 = unwired.joinBridge(
      { login: "bob", grantId: g4.id, label: g4.label, onlyDoc: null, origin: `https://${APP_HOST}` },
      () => {},
      (code) => {
        noAccCode = code ?? 1000;
      }
    );
    await c4.message(JSON.stringify({ type: "hello", id: "b4", agent: "claude", label: "B4" }));
    await Effect.runPromise(h.dir.users.add({ login: "root", admin: true }, "bob", { access: false }));
    await c4.message(PING);

    // No-auth platform fast path handles hello without grants/users.
    const noAuthAgents = new TestAgents({
      sql: objectSql(),
      platform: { ...h.platform, grants: undefined as never, directory: {} as never },
    });
    const noAuthConn = noAuthAgents.joinBridge(
      { login: "ada", grantId: "", label: "NoAuth", onlyDoc: null, origin: `https://${APP_HOST}` },
      () => {},
      () => {}
    );
    await noAuthConn.message(JSON.stringify({ type: "hello", id: "b-na", agent: "claude", label: "NoAuth" }));

    check(
      failures,
      sent1.includes(PONG) &&
        !stateBob.models?.some((m) => m.id === "local:b1-bad") &&
        !stateBob.models?.some((m) => m.id === "local:b2-race") &&
        bobPanelModelAfterBind &&
        !adaPanelHeardBobBind &&
        bobPanelHeardAgentEv &&
        dupOldClosed,
      "PersonAgents panel/bind/event/dup checks failed"
    );
    check(
      failures,
      enteredLive &&
        callsAfterCachedEv === callsBeforeEv &&
        callsAfterExpiredEv === callsBeforeEv + 1 &&
        evG1Count === 2 &&
        hpBobOpenAfterGrantEvict &&
        c1Code === 4401 &&
        c1Reason === "revoked" &&
        hbBobG1.code === 4401 &&
        hbBobG1.reason === "revoked" &&
        callsAfterTomb === callsBeforeTomb &&
        callsAfterEvictClearedCache === callsAfterTomb + 1 &&
        evG2Count === 1 &&
        c2Code === 4401 &&
        hpBob.code === 4401 &&
        hpBob.reason === "revoked" &&
        hpAda.code === null &&
        hbAda.code === null &&
        cAdaOpenAfterEvict,
      "PersonAgents evict/tombstone/in-flight checks failed"
    );
    check(
      failures,
      Boolean(stateAda.models?.some((m) => m.id === "local:ba" && !m.disconnected)) &&
        dismissRes.ok &&
        dismissedClosed &&
        dismissedSent.some((m) => m.includes('"disconnect"')) &&
        Boolean(stateAdaAfterClose.models?.some((m) => m.id === "local:ba" && m.disconnected)),
      "PersonAgents dismiss/bridgeClosed checks failed"
    );
    check(
      failures,
      unwiredCode === 4401 && unwiredReason === "revoked" && noAccCode === 4401,
      "PersonAgents unwired grant/access checks failed"
    );
  } finally {
    Date.now = REAL_DATE_NOW;
  }
}
