// Erga Oracle for Fix #2 Cross-Isolate Caches & Single-DO Signed-Out File Reads (/_home, a share link's reader):
//   - Users.known (hydrated by Identities.find -> Users.rememberRow, evicted on endSessions/role changes)
//   - Directory.known (maySignIn verdicts evicted on cross-isolate role/access/sessions changes and sign-out)
//   - Signed-out parent-fetch file reads: /_home, and a document by the cookie of its share link (link-reader.ts: live SQL
//     check of the switch and the link, 0 docs.view calls, 1 docs.fetch call, forged-header stripping). A share with
//     everyone ("*") opens nothing signed out; signed in it gives its role.
//
// Law: for any interleaving of requests across two independent isolates (A, B) with a role taken away, role demotion,
// document unsharing/re-sharing, grant revocation, and sign-out, NO request after a change is admitted with the
// old verdict — except a bearer-grant request inside the documented <10 s Users.known window on an isolate that
// cached the user before the change and has not since refreshed via Identities.find or local mutation. Every
// signed-out file read (/_home, or a share link's reader) makes 0 docs.view calls, makes 1 docs.fetch call iff live
// SQL permits (0 calls and 401 immediately across isolates when the link goes or its switch is turned off, and
// always for a share with everyone), and strips client-supplied internal x-erga-* headers.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { Permissions } from "../../../document/api/permissions.ts";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { ASK } from "../../../gate/core.ts";
import { Directory, type Param, type Sql } from "../../../server/directory/index.ts";
import { documentRoutes, forgetDecisions } from "../../../server/documents/index.ts";
import { LINK_DAYS } from "../../../server/documents/link-reader.ts";
import { runOn, text, toWeb } from "../../../server/http.ts";
import { actingAdmin, sessionOf, signedOut } from "../../../server/identity/admit.ts";
import type { Platform } from "../../../server/platform.ts";
import { signed } from "../../../server/signed.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { checkIsolateCachesBoundaries } from "./isolate-caches-checks.ts";
import { type CacheHistory, CacheHistorySchema, type Iso } from "./isolate-caches-plan.ts";

const REMEMBER_MS = 10_000;
const BASE_NOW = 1_800_000_000_000;
const DOC_ID = "orcl0001";
const HOME_DOC_ID = "home0001";
const ROOT = { login: "root", admin: true } as const;
const SECRET = "secret-".repeat(6);
const ADA = { login: "ada" } as const;

interface StepCheck {
  readonly idx: number;
  readonly op: string;
  readonly violation: string | null;
}

interface TruthState {
  now: number;
  exists: boolean;
  role: "admin" | "user";
  /** On the list of people (users.access). */
  access: boolean;
  /** The one sign-in rule that is set. */
  rule: "people" | "group";
  /** Her provider says she is in the one group. */
  inGroup: boolean;
  ended: number;
  cookieIssuedAt: number;
  aliceDocRole: "editor" | "commenter" | "viewer" | null;
  /** The role of the share with everyone ("*"): for whoever is signed in, never signed out. */
  anyoneDocRole: "editor" | "commenter" | "viewer" | null;
  /** The document's share link: "opened" is the one the signed-out browser's cookie names, "other" a newer one. */
  link: "opened" | "other" | null;
  /** The admins' switch: a share link opens signed out. */
  signedOutLinks: boolean;
  grantActive: boolean;
  /** Per-isolate snapshot of Users.known for alice (only relevant for the documented <10s bearer-grant window). */
  bearerCache: Record<Iso, { allowed: boolean; admin: boolean; role: "admin" | "user"; access: boolean; ended: number; at: number } | null>;
  /** Per-isolate Directory.known warm timestamp for group-admitted users (populated by maySignIn). */
  dirKnownAt: Record<Iso, number | null>;
}

/** Only the one rule that is set lets a user in: the list under `people`, the group under `group`. An admin always is. */
function truthAllowed(s: TruthState): boolean {
  return s.exists && (s.role == "admin" || (s.rule == "group" ? s.inGroup : s.access));
}

/** Signed out, a document's file is read only by the cookie of the link that is still the document's, while the switch is on. */
const truthReaderReads = (s: TruthState) => s.link == "opened" && s.signedOutLinks;

const DOC_ROLE_RANK = { viewer: 1, commenter: 2, editor: 3 } as const;

function truthEffectiveDocRole(s: TruthState): "editor" | "commenter" | "viewer" | null {
  const own = s.aliceDocRole;
  const any = s.anyoneDocRole;
  return own && any ? (DOC_ROLE_RANK[own] >= DOC_ROLE_RANK[any] ? own : any) : (own ?? any);
}

async function callDocRoutes(request: Request, plat: Platform): Promise<Response> {
  const res = await runOn(documentRoutes, request, plat);
  if (!res || typeof res !== "object") throw new Error("documentRoutes returned non-response");
  return toWeb(res);
}
async function driveReal(plan: CacheHistory, observe: (cp: string, v: unknown) => void): Promise<void> {
  const realDateNow = Date.now;
  let now = BASE_NOW;
  Date.now = () => now;
  forgetDecisions();

  try {
    const rawSql = memory();
    let sqlReads = 0;
    const sql: Sql = {
      ...rawSql,
      all: <T>(q: string, ...p: Param[]) => {
        sqlReads++;
        return rawSql.all<T>(q, ...p);
      },
    };
    // Seed initial DB state through a separate setup Directory so both isolates A and B start genuinely cold.
    const setupDir = new Directory(rawSql, { admins: ["root"], credentialSecret: "local:secret", defaults: { public_sharing: true } });
    await Effect.runPromise(setupDir.users.add(ROOT, "ada", { role: "admin" }));
    if (plan.initRole == "group" || plan.initRole == "listed-outside-group") {
      await Effect.runPromise(setupDir.rules.set(ROOT, { kind: "workspace", value: "example.com" }));
      await Effect.runPromise(setupDir.setSignIn(ROOT, "group"));
      await Effect.runPromise(setupDir.users.add(ROOT, "alice", { role: "user", access: plan.initRole != "group" }));
    } else {
      await Effect.runPromise(setupDir.users.add(ROOT, "alice", { role: plan.initRole, access: plan.initRole == "user" }));
    }
    await sql.run("UPDATE users SET last_seen = ?2 WHERE login = ?1", "alice", now);
    await sql.run(
      "INSERT INTO identities (provider, subject, login, handle, groups, created) VALUES ('sso', 'sub-alice', 'alice', 'alice@example.com', ?1, 1)",
      plan.initRole == "group" ? JSON.stringify(["workspace:example.com"]) : "[]"
    );
    const { doc } = await setupDir.add({ id: DOC_ID, owner: "ada", title: "Oracle Doc", created: 1, expires: null });
    await setupDir.add({ id: HOME_DOC_ID, owner: HOME_OWNER, title: "Home", created: 1, expires: null });
    // A share with a person whom the one rule does not admit is refused (whyNoShare): she starts with no role then.
    let initDocRole = plan.initDocRole;
    if (plan.initDocRole) {
      const refused = await Effect.runPromise(setupDir.share(ADA, doc.id, "alice", plan.initDocRole)).then(
        () => false,
        () => true
      );
      if (refused != (plan.initRole == "listed-outside-group"))
        throw new Error(`a share with alice (${plan.initRole}) was ${refused ? "refused" : "made"}`);
      if (refused) initDocRole = null;
    }
    if (plan.initEveryone) await Effect.runPromise(setupDir.share(ADA, doc.id, "*", "viewer"));
    // The browser where nobody is signed in opened the document's share link: its cookie, as POST /s/ gives it
    // (server/documents/link-reader.ts). Since then the link was reset, or the switch turned off, or neither.
    await Effect.runPromise(setupDir.config.set(ROOT, "signed_out_links", true));
    await Effect.runPromise(setupDir.share(ADA, doc.id, "/s", "viewer"));
    const opened = await setupDir.links.find((await setupDir.links.token(doc.id))!);
    const held = signed("link-reader", Schema.Struct({ doc: Schema.String, hash: Schema.String }), LINK_DAYS * 86_400);
    const readerCookie = `__Host-erga_link_${DOC_ID}=${await held.seal(SECRET, opened!)}`;
    if (plan.initReader == "link-reset") await Effect.runPromise(setupDir.share(ADA, doc.id, "/s", "viewer", { reset: true }));
    if (plan.initReader == "switch-off") await Effect.runPromise(setupDir.config.set(ROOT, "signed_out_links", false));

    // Two independent Directory instances sharing one SQLite DB (simulates two Worker isolates on one D1).
    const dirs: Record<Iso, Directory> = {
      A: new Directory(sql, { admins: ["root"], credentialSecret: "local:secret", defaults: { public_sharing: true } }),
      B: new Directory(sql, { admins: ["root"], credentialSecret: "local:secret", defaults: { public_sharing: true } }),
    };

    let grantActive = true;
    let viewCalls = 0;
    let fetchCalls = 0;
    let lastFetchReq: Request | null = null;
    let lastAuthReq: Request | null = null;
    const bearerScope = plan.bearerAdminScope ? "admin" : "documents";
    const makePerms = (id: string, owner: string) =>
      new Permissions({
        storage: new MemoryStorage(),
        directory: {
          decide: (who, d, perms) =>
            new Directory(rawSql, { admins: ["root"], credentialSecret: "local:secret", defaults: { public_sharing: true } }).decide(
              who,
              d,
              perms
            ),
          permissions: (docId) =>
            new Directory(rawSql, { admins: ["root"], credentialSecret: "local:secret", defaults: { public_sharing: true } }).permissions(
              docId
            ),
        },
        info: async () => ({ id, owner }),
        background: (w) => void w.catch(() => {}),
        log: () => {},
      });
    const docPerms = makePerms(DOC_ID, "ada");
    const homePerms = makePerms(HOME_DOC_ID, HOME_OWNER);
    await docPerms.setPermissions(await setupDir.permissions(DOC_ID), now);
    await homePerms.setPermissions(await setupDir.permissions(HOME_DOC_ID), now);

    const makePlatform = (iso: Iso): Platform => {
      const dir = dirs[iso];
      const plat = {
        directory: dir,
        secret: SECRET,
        dev: () => false,
        pagesDomain: () => "pages.example",
        signIn: { mode: "sso" },
        edge: { cache: null, background: (w: Promise<unknown>) => void w.catch(() => {}) },
        grants: {
          good: async (who: { g?: string }) =>
            grantActive && who.g == "g-alice" ? { id: "g-alice", login: "alice", scope: bearerScope, label: "Agent" } : null,
        },
        docs: {
          view: async () => {
            viewCalls++;
            return {
              role: "viewer",
              name: null,
              ver: "v1",
              file: "index.html",
              canonical: "",
              quiet: true,
            };
          },
          fetch: async (at: { id: string; owner: string }, req: Request) => {
            fetchCalls++;
            lastFetchReq = req;
            lastAuthReq = null;
            const perms = at.id == HOME_DOC_ID ? homePerms : docPerms;
            const auth = await perms.authorize(req);
            if (auth instanceof Response) return auth;
            lastAuthReq = auth;
            return new Response("secret-file-bytes", { status: 200, headers: { "Content-Type": "text/css; charset=utf-8" } });
          },
        },
        sessionOf: (r: Request) => sessionOf(plat, r),
      } as unknown as Platform;
      return plat;
    };

    const plats: Record<Iso, Platform> = { A: makePlatform("A"), B: makePlatform("B") };

    const truth: TruthState = {
      now,
      exists: true,
      role: plan.initRole == "admin" ? "admin" : "user",
      access: plan.initRole == "user" || plan.initRole == "listed-outside-group",
      rule: plan.initRole == "group" || plan.initRole == "listed-outside-group" ? "group" : "people",
      inGroup: plan.initRole == "group",
      ended: 0,
      cookieIssuedAt: now,
      aliceDocRole: initDocRole,
      anyoneDocRole: plan.initEveryone ? "viewer" : null,
      link: plan.initReader == "link-reset" ? "other" : "opened",
      signedOutLinks: plan.initReader != "switch-off",
      grantActive: true,
      bearerCache: { A: null, B: null },
      dirKnownAt: { A: null, B: null },
    };

    const refreshIsoBearerCache = (iso: Iso) => {
      truth.bearerCache[iso] = {
        allowed: truthAllowed(truth),
        admin: truth.role == "admin",
        role: truth.role,
        access: truth.access,
        ended: truth.ended,
        at: now,
      };
    };

    const warmIsoBearerCache = (iso: Iso) => {
      const cur = truth.bearerCache[iso];
      if (cur != null && now - cur.at < REMEMBER_MS) return;
      refreshIsoBearerCache(iso);
    };

    const steps: StepCheck[] = [];

    for (let idx = 0; idx < plan.ops.length; idx++) {
      const op = plan.ops[idx]!;
      let err: string | null = null;

      if (op.t == "tick") {
        now += op.ms;
        truth.now = now;
        if (op.ms >= REMEMBER_MS) observe("reach", "ttl-expired");
      } else if (op.t == "clearRole") {
        if (!truth.exists) continue;
        now += 1;
        truth.now = now;
        // Taken off the list, as a user: she signs in only if the rule is the group and she is in it.
        await Effect.runPromise(dirs[op.iso].users.add(ROOT, "alice", { access: false }));
        truth.role = "user";
        truth.access = false;
        refreshIsoBearerCache(op.iso);
        truth.dirKnownAt[op.iso] = null;
        observe("reach", "role-cleared");
      } else if (op.t == "setRole") {
        if (!truth.exists) continue;
        now += 1;
        truth.now = now;
        const wasAdmin = truth.role == "admin";
        await Effect.runPromise(dirs[op.iso].users.setRole(ROOT, "alice", op.role));
        truth.role = op.role;
        truth.access = op.role == "admin" ? truth.access : true;
        refreshIsoBearerCache(op.iso);
        truth.dirKnownAt[op.iso] = null;
        if (wasAdmin && op.role != "admin") observe("reach", "demoted");
      } else if (op.t == "deleteUserRow") {
        if (truth.exists) {
          await rawSql.run("DELETE FROM users WHERE login = 'alice'");
          truth.exists = false;
          truth.role = "user";
          truth.access = false;
          truth.ended = 0;
          observe("reach", "deleted-user-row");
        }
      } else if (op.t == "reqUnknownSso") {
        // Someone with no account yet is nobody here, and theirs is no ended sign-in: nothing asks the gate to end it.
        const caller: Proven = {
          kind: "person",
          p: "sso",
          sub: "sub-nobody",
          email: "",
          name: "",
          i: now,
          e: Math.floor(now / 1000) + 3600,
        };
        const req = withCaller(new Request("https://erga.example/documents"), caller);
        if (await sessionOf(plats[op.iso], req)) err = `reqUnknownSso(${op.iso}) admitted an unknown subject`;
        else if (signedOut(plats[op.iso], req, text("ok", 200)).headers[ASK] != null)
          err = `reqUnknownSso(${op.iso}) ended=true for unknown subject`;
        observe("reach", "unknown-sso");
      } else if (op.t == "signOut") {
        now += 1;
        truth.now = now;
        await dirs[op.iso].users.endSessions("alice", now);
        truth.ended = now;
        truth.bearerCache[op.iso] = null;
        truth.dirKnownAt[op.iso] = null;
        if (op.reissue) {
          now += 1;
          truth.now = now;
          truth.cookieIssuedAt = now;
          observe("reach", "signout-reissue");
        }
        observe("reach", "signed-out");
      } else if (op.t == "share") {
        let shared = false;
        try {
          await Effect.runPromise(dirs[op.iso].share(ADA, doc.id, op.who, op.role));
          shared = true;
        } catch {
          // Sharing with a user who may not sign in is refused by whyNoShare; leave truth unchanged.
        }
        // Directory.share calls whyNoShare -> users.get(login) when sharing with a named user, warming Users.known if cold/expired.
        if (op.who == "alice" && op.role != null) warmIsoBearerCache(op.iso);
        if (shared) {
          await docPerms.setPermissions(await dirs[op.iso].permissions(DOC_ID), now);
          if (op.who == "alice") {
            if (truth.aliceDocRole && !op.role) observe("reach", "unshared-user");
            truth.aliceDocRole = op.role;
          } else if (op.who == "*") {
            const wasEveryone = truth.anyoneDocRole != null;
            truth.anyoneDocRole = op.role;
            if (wasEveryone && truth.anyoneDocRole == null) observe("reach", "unshared-everyone");
            if (!wasEveryone && truth.anyoneDocRole != null) observe("reach", "reshared-everyone");
          } else {
            // The link: turned off it is gone, and the next one is a new link that the browser's cookie does not name.
            const read = truthReaderReads(truth);
            truth.link = op.role == null ? null : (truth.link ?? "other");
            if (read && !truthReaderReads(truth)) observe("reach", "reader-ended");
          }
        }
      } else if (op.t == "linkSwitch") {
        const read = truthReaderReads(truth);
        await Effect.runPromise(setupDir.config.set(ROOT, "signed_out_links", op.on));
        truth.signedOutLinks = op.on;
        if (read && !truthReaderReads(truth)) observe("reach", "reader-ended");
        if (!read && truthReaderReads(truth)) observe("reach", "reader-on-again");
      } else if (op.t == "revokeGrant") {
        grantActive = false;
        truth.grantActive = false;
        observe("reach", "revoked-grant");
      } else if (op.t == "reqCookie") {
        const caller: Proven = {
          kind: "person",
          p: "sso",
          sub: "sub-alice",
          email: "alice@example.com",
          name: "Alice",
          i: truth.cookieIssuedAt,
          e: Math.floor(now / 1000) + 3600,
        };
        const req = withCaller(
          new Request(`https://erga.example/d/${DOC_ID}/files/style.css`, {
            headers: {
              "X-Erga-Parent-Fetch": "1",
              "Sec-Fetch-Site": "same-origin",
              "Sec-Fetch-Dest": "empty",
            },
          }),
          caller
        );
        const sess = await sessionOf(plats[op.iso], req);
        const isAdm = await actingAdmin(dirs[op.iso].users, sess);
        const fileRes = await callDocRoutes(req, plats[op.iso]);
        // sessionOf ran Identities.find on this isolate -> Users.known is now fresh on op.iso!
        refreshIsoBearerCache(op.iso);

        const wantSession = truth.cookieIssuedAt > truth.ended && truthAllowed(truth);
        const wantAdmin = wantSession && truth.role == "admin";
        // (With no session the caller is signed out and sends no link's cookie: a share with everyone gives nothing then.)
        const wantFileStatus = wantSession ? (truthEffectiveDocRole(truth) ? 200 : 403) : 401;

        if (Boolean(sess) != wantSession) err = `reqCookie(${op.iso}) session=${Boolean(sess)} expected=${wantSession}`;
        else if (isAdm != wantAdmin) err = `reqCookie(${op.iso}) admin=${isAdm} expected=${wantAdmin}`;
        else if (fileRes.status != wantFileStatus) err = `reqCookie(${op.iso}) fileStatus=${fileRes.status} expected=${wantFileStatus}`;
      } else if (op.t == "reqSso") {
        const caller: Proven = {
          kind: "person",
          p: "sso",
          sub: "sub-alice",
          email: "alice@example.com",
          name: "Alice",
          i: truth.cookieIssuedAt,
          e: Math.floor(now / 1000) + 3600,
        };
        const req = withCaller(new Request("https://erga.example/documents"), caller);
        const readsBefore = sqlReads;
        const prevCache = truth.bearerCache[op.iso];
        const prevDirAt = truth.dirKnownAt[op.iso];
        const sess = await sessionOf(plats[op.iso], req);
        const readsUsed = sqlReads - readsBefore;
        // Whether she may sign in, as this isolate says now (after the request's own read, outside its budget).
        const may = await dirs[op.iso].users.allowed("alice");
        refreshIsoBearerCache(op.iso);
        // Admitted with no read of the group (an admin; a listed user under `people`), or by the group alone.
        const directAllowed = truth.exists && (truth.role == "admin" || (truth.rule == "people" && truth.access));
        const groupOnlyAllowed = truth.exists && !directAllowed && truth.rule == "group" && truth.inGroup;
        if (groupOnlyAllowed) {
          if (
            prevDirAt == null ||
            now - prevDirAt >= REMEMBER_MS ||
            !prevCache ||
            prevCache.role != truth.role ||
            prevCache.access != truth.access ||
            prevCache.ended < truth.ended
          ) {
            truth.dirKnownAt[op.iso] = now;
          }
        } else if (!truthAllowed(truth)) {
          truth.dirKnownAt[op.iso] = null;
        }

        const wantSession = truth.cookieIssuedAt > truth.ended && truthAllowed(truth);
        if (may != truthAllowed(truth)) err = `reqSso(${op.iso}) allowed=${may} expected=${truthAllowed(truth)}`;
        else if (Boolean(sess) != wantSession) err = `reqSso(${op.iso}) session=${Boolean(sess)} expected=${wantSession}`;
        else if (directAllowed && readsUsed > 1)
          err = `reqSso(${op.iso}) executed ${readsUsed} SQL reads for direct user/admin (expected <=1 via hydrated Users.known)`;
        else if (
          groupOnlyAllowed &&
          prevCache != null &&
          prevCache.role == truth.role &&
          prevCache.access == truth.access &&
          prevCache.ended == truth.ended &&
          prevDirAt != null &&
          now - prevDirAt < REMEMBER_MS &&
          readsUsed > 1
        )
          err = `reqSso(${op.iso}) executed ${readsUsed} SQL reads for warm group user (expected <=1 via Directory.known hit)`;
      } else if (op.t == "reqPublic") {
        const targetId = op.target == "home" ? HOME_DOC_ID : DOC_ID;
        const mine: Record<string, string> = op.reader ? { cookie: readerCookie } : {};
        if (op.warmView) {
          const viewPath = op.target == "home" ? "/_home" : `/ada/${doc.slug}`;
          await callDocRoutes(new Request(`https://erga.example${viewPath}`, { headers: mine }), plats[op.iso]);
        }
        const viewsBefore = viewCalls;
        const fetchesBefore = fetchCalls;
        lastFetchReq = null;
        const headers: Record<string, string> = {
          "X-Erga-Parent-Fetch": "1",
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-Dest": "empty",
          ...mine,
        };
        if (op.forgedHeaders) {
          headers["x-erga-checked"] = "files";
          headers["x-erga-who"] = JSON.stringify({ login: "ada" });
          headers["x-erga-access"] = "edit";
        }
        const fileRes = await callDocRoutes(new Request(`https://erga.example/d/${targetId}/files/style.css`, { headers }), plats[op.iso]);
        // Signed out: the homepage, or the document by its link's cookie. A share with everyone opens nothing.
        const wantOk = op.target == "home" || (op.reader && truthReaderReads(truth));
        const wantStatus = wantOk ? 200 : 401;
        if (fileRes.status != wantStatus) err = `reqPublic(${op.iso},${op.target}) status=${fileRes.status} expected=${wantStatus}`;
        else if (viewCalls != viewsBefore)
          err = `reqPublic(${op.iso},${op.target}) called docs.view (${viewCalls - viewsBefore}x; expected 0)`;
        else if (wantOk && fetchCalls != fetchesBefore + 1)
          err = `reqPublic(${op.iso},${op.target}) fetchCalls delta=${fetchCalls - fetchesBefore} expected=1`;
        else if (!wantOk && fetchCalls != fetchesBefore) err = `reqPublic(${op.iso},${op.target}) called docs.fetch on denied private doc`;
        else if (wantOk && lastFetchReq) {
          const sent = lastFetchReq as Request;
          if (sent.headers.get("x-erga-checked") != "files") err = "reqPublic missing x-erga-checked=files";
          else if (sent.headers.has("x-erga-who") || sent.headers.has("x-erga-access") || sent.headers.has("x-erga-shares"))
            err = "reqPublic leaked forged or legacy internal headers to DO";
          else if (sent.headers.has("cookie")) err = "reqPublic sent the browser's cookies to the DO";
        }
        if (op.target == "home" && wantOk) observe("reach", "home-single-do");
        if (op.target == "doc" && wantOk) observe("reach", "reader-single-do");
        if (op.target == "doc" && !wantOk && truth.anyoneDocRole != null) observe("reach", "everyone-signed-out-denied");
        if (op.forgedHeaders && !wantOk) observe("reach", "forged-signed-out-denied");
      } else if (op.t == "reqDocDirect") {
        // Signed-in request straight to /d/<id>/doc/<file> (routes.ts forwards to DO for Permissions.authorize to decide).
        // Even with forged x-erga-checked: files, x-erga-who, x-erga-access, x-erga-shares, forwardedAs must strip them
        // so the document sees no x-erga-checked and a signed-in person without a role gets 403 and no file.
        const caller: Proven = {
          kind: "person",
          p: "sso",
          sub: "sub-alice",
          email: "alice@example.com",
          name: "Alice",
          i: truth.cookieIssuedAt,
          e: Math.floor(now / 1000) + 3600,
        };
        const headers: Record<string, string> = {};
        if (op.forgedHeaders) {
          headers["x-erga-checked"] = "files";
          headers["x-erga-who"] = JSON.stringify({ login: "ada", admin: true });
          headers["x-erga-access"] = "edit";
          headers["x-erga-shares"] = "0";
        }
        const fetchesBefore = fetchCalls;
        lastFetchReq = null;
        lastAuthReq = null;
        const docRes = await callDocRoutes(
          withCaller(new Request(`https://erga.example/d/${DOC_ID}/doc/secret.txt`, { headers }), caller),
          plats[op.iso]
        );
        const body = await docRes.text();
        refreshIsoBearerCache(op.iso);

        const wantSession = truth.cookieIssuedAt > truth.ended && truthAllowed(truth);
        const effRole = wantSession ? truthEffectiveDocRole(truth) : null;
        const wantStatus = !wantSession ? 401 : effRole ? 200 : 403;
        const wantAccess = effRole == "editor" ? "edit" : effRole == "commenter" || effRole == "viewer" ? "view" : null;
        const gotRole = wantSession ? await docPerms.roleOf({ login: "alice" }) : null;

        if (docRes.status != wantStatus) err = `reqDocDirect(${op.iso}) status=${docRes.status} expected=${wantStatus}`;
        else if (!wantSession) {
          if (fetchCalls != fetchesBefore) err = `reqDocDirect(${op.iso}) touched DO without valid session`;
          else if (body.includes("secret-file-bytes")) err = `reqDocDirect(${op.iso}) leaked file bytes without session`;
        } else {
          if (fetchCalls != fetchesBefore + 1 || !lastFetchReq) err = `reqDocDirect(${op.iso}) did not forward to DO once`;
          else {
            const sent = lastFetchReq as Request;
            const sentWho = JSON.parse(sent.headers.get("x-erga-who") ?? "null") as { login?: string; admin?: boolean } | null;
            if (sent.headers.has("x-erga-checked")) err = `reqDocDirect(${op.iso}) forwarded incoming x-erga-checked to DO`;
            else if (sent.headers.has("x-erga-access")) err = `reqDocDirect(${op.iso}) forwarded incoming x-erga-access to DO`;
            else if (sent.headers.has("x-erga-shares")) err = `reqDocDirect(${op.iso}) forwarded incoming x-erga-shares to DO`;
            else if (sentWho?.login != "alice")
              err = `reqDocDirect(${op.iso}) forwarded wrong x-erga-who=${sent.headers.get("x-erga-who")}`;
            else if (!effRole && body.includes("secret-file-bytes"))
              err = `reqDocDirect(${op.iso}) returned file to signed-in person with no role`;
            else if (gotRole != effRole) err = `reqDocDirect(${op.iso}) role=${gotRole} expected=${effRole}`;
            else if (effRole && (lastAuthReq as Request | null)?.headers.get("x-erga-access") != wantAccess)
              err = `reqDocDirect(${op.iso}) authorized access=${(lastAuthReq as Request | null)?.headers.get("x-erga-access")} expected=${wantAccess}`;
          }
        }
        if (op.forgedHeaders && wantSession && !effRole) observe("reach", "forged-doc-direct-norole-denied");
        if (op.forgedHeaders && wantSession && effRole == "viewer") observe("reach", "forged-doc-direct-viewer-stripped");
        if (wantSession && truth.aliceDocRole != "editor" && truth.anyoneDocRole == "editor" && effRole == "editor")
          observe("reach", "doc-direct-anyone-editor");
        if (wantSession && truth.aliceDocRole != "commenter" && truth.anyoneDocRole == "commenter" && effRole == "commenter")
          observe("reach", "doc-direct-anyone-commenter");
      } else if (op.t == "reqBearer") {
        const caller: Proven = { kind: "agent", p: "erga", sub: "sub-alice", g: "g-alice" };
        const req = withCaller(
          new Request(`https://erga.example/d/${DOC_ID}/files/style.css`, {
            headers: {
              "X-Erga-Parent-Fetch": "1",
              "Sec-Fetch-Site": "same-origin",
              "Sec-Fetch-Dest": "empty",
            },
          }),
          caller
        );
        const cached = truth.bearerCache[op.iso];
        // A negative Users.known entry always re-reads live in Users.allowed(), refreshing Users.known; only a fresh positive entry stays cached.
        const positiveHit = cached != null && cached.allowed && now - cached.at < REMEMBER_MS;

        const sess = await sessionOf(plats[op.iso], req);
        const isAdm = await actingAdmin(dirs[op.iso].users, sess);

        const liveAllowed = truth.grantActive && truthAllowed(truth);
        const liveAdmin = liveAllowed && plan.bearerAdminScope && truth.role == "admin";

        if (!truth.grantActive) {
          // Revoked grants are checked live in SQL: 0 ms cutoff everywhere.
          if (sess != null) err = `reqBearer(${op.iso}) admitted revoked grant`;
        } else if (!positiveHit) {
          // Outside <10s positive Users.known window (or cache was evicted/negative): MUST match live truth and refresh Users.known!
          if (Boolean(sess) != liveAllowed)
            err = `reqBearer(${op.iso}) outside 10s window session=${Boolean(sess)} expected=${liveAllowed}`;
          else if (isAdm != liveAdmin) err = `reqBearer(${op.iso}) outside 10s window admin=${isAdm} expected=${liveAdmin}`;
          refreshIsoBearerCache(op.iso);
        } else {
          // Inside documented <10s Users.known bearer window: either live verdict OR cached pre-change verdict is legal.
          const allowedPermitted = liveAllowed || cached.allowed;
          const adminPermitted = Boolean(sess) && plan.bearerAdminScope && (truth.role == "admin" || cached.admin);
          if (sess && !allowedPermitted) err = `reqBearer(${op.iso}) admitted illegally inside window`;
          if (!sess && liveAllowed) err = `reqBearer(${op.iso}) rejected allowed user inside window`;
          if (isAdm && !adminPermitted) err = `reqBearer(${op.iso}) granted admin illegally inside window`;
          if (sess && !liveAllowed) observe("reach", "bearer-10s-window");
        }
      }

      steps.push({ idx, op: op.t, violation: err });
    }

    observe("steps", steps);
  } finally {
    Date.now = realDateNow;
    forgetDecisions();
  }
  if (
    plan.initRole === "user" &&
    plan.initDocRole === "viewer" &&
    !plan.initEveryone &&
    !plan.bearerAdminScope &&
    plan.ops.length === 10 &&
    plan.ops[0]?.t === "reqSso" &&
    plan.ops[1]?.t === "signOut"
  ) {
    const boundaryError = await checkIsolateCachesBoundaries();
    if (boundaryError) observe("boundaryError", boundaryError);
  }
}

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint == cp)?.value as StepCheck[] | undefined;

defineOracle<CacheHistory, CacheHistory, null>({
  id: "security.isolate-caches",
  owns: [
    "server/directory/identities.ts",
    "server/directory/users.ts",
    "server/directory/directory.ts",
    "server/documents/pages-origin.ts",
    "server/documents/routes.ts",
    "server/identity/admit.ts",
  ],
  law: {
    id: "security.isolate-caches.law",
    statement:
      "Across two independent isolates sharing one database, no cookie, SSO, signed-out file (a share link's reader), direct /d/<id>/doc/*, or revoked-grant request after a role taken away, role demotion, unsharing, or sign-out is admitted with the old verdict; only the one sign-in rule that is set admits a user on either isolate (the list under 'people'; the group under 'group', where a listed person outside it is refused and only as an admin comes in); on /d/<id>/doc/* a signed-in person gets the higher of their own document role and '*'s role (viewer, commenter, or editor); forwardedAs strips forged x-erga-checked, x-erga-who, x-erga-access, and x-erga-shares so a signed-in person without a role gets no file; only an active bearer grant may observe a cached Users.known verdict within its documented <10 s window, and never after 10 s (a fresh Users.get read evicts Directory.known so it cannot outlive Users.known).",
    authority:
      "server/directory/users.ts, server/directory/identities.ts, server/directory/directory.ts, server/documents/pages-origin.ts, server/documents/routes.ts, server/identity/admit.ts",
  },
  arbitrary: Arbitrary.schema(CacheHistorySchema),
  histories: {
    fixedSeeds: [501, 502],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "signout-on-A-role-cleared-on-B-recheck-on-A-zero-stale-verdict",
        enters: ["signed-out", "role-cleared", "signout-reissue"],
        history: {
          initRole: "user",
          initDocRole: "viewer",
          initEveryone: false,
          initReader: "reads",
          bearerAdminScope: false,
          ops: [
            // Warm Isolate A's Users.known.
            { t: "reqSso", iso: "A" },
            // Sign out on Isolate A (deletes Users.known; MUST also evict Directory.known!).
            { t: "signOut", iso: "A", reissue: true },
            // Take alice's access away, and end her sessions (her sign-out), on Isolate B.
            { t: "clearRole", iso: "B" },
            { t: "signOut", iso: "B", reissue: false },
            // Immediately check SSO + cookie on Isolate A -> MUST see both at 0 ms!
            { t: "reqSso", iso: "A" },
            { t: "reqCookie", iso: "A" },
            // Restore access on B, warm A, then clear access on B without signOut on A -> rememberRow evicts at 0 ms!
            { t: "setRole", iso: "B", role: "user" },
            { t: "reqSso", iso: "A" },
            { t: "clearRole", iso: "B" },
            { t: "reqSso", iso: "A" },
          ],
        },
      },
      {
        name: "warm-group-dir-cache-hit-then-cross-isolate-change-evicts-via-rememberRow",
        enters: ["signed-out", "deleted-user-row", "unknown-sso"],
        history: {
          initRole: "group",
          initDocRole: "viewer",
          initEveryone: false,
          initReader: "reads",
          bearerAdminScope: false,
          ops: [
            // Cold read on A populates Users.known + Directory.known (via the group).
            { t: "reqSso", iso: "A" },
            // Second read on A (unchanged group user) must hit Directory.known in <=1 SQL read (kills rememberRow always-evict).
            { t: "reqSso", iso: "A" },
            // Unknown SSO subject is nobody, and never an ended sign-in (covers !row in Identities.find).
            { t: "reqUnknownSso", iso: "A" },
            // Her sign-out on B -> rememberRow on A sees ended changed.
            { t: "signOut", iso: "B", reissue: false },
            { t: "reqSso", iso: "A" },
            // Re-warm A with reissued sign-in, then delete users row directly -> orphaned identity evicts Users.known & Directory.known.
            { t: "signOut", iso: "B", reissue: true },
            { t: "reqSso", iso: "A" },
            { t: "deleteUserRow" },
            { t: "reqSso", iso: "A" },
          ],
        },
      },
      {
        name: "listed-outside-the-group-is-refused-on-both-isolates-and-comes-in-only-as-an-admin",
        enters: ["demoted", "ttl-expired"],
        history: {
          initRole: "listed-outside-group",
          initDocRole: "viewer",
          initEveryone: false,
          initReader: "reads",
          bearerAdminScope: true,
          ops: [
            // Listed, and the rule is the group: her place on the list lets her in nowhere.
            { t: "reqSso", iso: "A" },
            { t: "reqCookie", iso: "B" },
            { t: "reqBearer", iso: "A" },
            { t: "reqBearer", iso: "B" },
            // An admin always signs in: made one on B, she is in on A at 0 ms.
            { t: "setRole", iso: "B", role: "admin" },
            { t: "reqSso", iso: "A" },
            { t: "reqCookie", iso: "A" },
            // A user again on B (listed again): refused on A at 0 ms, and her grant after its window at the latest.
            { t: "setRole", iso: "B", role: "user" },
            { t: "reqSso", iso: "A" },
            { t: "reqCookie", iso: "B" },
            { t: "tick", ms: 10_500 },
            { t: "reqBearer", iso: "A" },
            { t: "reqBearer", iso: "B" },
            // Taken off the list too: nothing changes, the group decides.
            { t: "clearRole", iso: "A" },
            { t: "reqSso", iso: "B" },
          ],
        },
      },
      {
        name: "cross-isolate-demote-unshare-reader-off-on-reset-and-bearer-ttl",
        enters: [
          "demoted",
          "unshared-user",
          "unshared-everyone",
          "reshared-everyone",
          "home-single-do",
          "reader-single-do",
          "everyone-signed-out-denied",
          "reader-ended",
          "reader-on-again",
          "forged-signed-out-denied",
          "bearer-10s-window",
          "ttl-expired",
          "revoked-grant",
        ],
        history: {
          initRole: "admin",
          initDocRole: "editor",
          initEveryone: true,
          initReader: "reads",
          bearerAdminScope: true,
          ops: [
            { t: "reqCookie", iso: "A" },
            { t: "reqPublic", iso: "A", target: "home", warmView: false, forgedHeaders: true, reader: false },
            { t: "reqPublic", iso: "A", target: "doc", warmView: true, forgedHeaders: false, reader: true },
            // Shared with everyone, and no link opened: 401 signed out (0 DO calls, even with forged headers and a warm view).
            { t: "reqPublic", iso: "A", target: "doc", warmView: true, forgedHeaders: true, reader: false },
            // Demote admin -> user on B; cookie on A sees non-admin immediately.
            { t: "setRole", iso: "B", role: "user" },
            { t: "reqCookie", iso: "A" },
            // Unshare user + everyone on B, and the switch goes off elsewhere; A sees 401/403 immediately (0 DO calls, even
            // with forged headers). The share with everyone again recovers nothing signed out; the switch on again
            // recovers the link's reader in 1 DO call (0 docs.view).
            { t: "share", iso: "B", who: "alice", role: null },
            { t: "share", iso: "B", who: "*", role: null },
            { t: "linkSwitch", on: false },
            { t: "reqCookie", iso: "A" },
            { t: "reqPublic", iso: "A", target: "doc", warmView: false, forgedHeaders: true, reader: true },
            { t: "share", iso: "B", who: "*", role: "viewer" },
            { t: "reqPublic", iso: "A", target: "doc", warmView: false, forgedHeaders: true, reader: true },
            { t: "linkSwitch", on: true },
            { t: "reqPublic", iso: "A", target: "doc", warmView: false, forgedHeaders: true, reader: true },
            // The link turned off on B, then made again: a new link, which the browser's cookie never opens.
            { t: "share", iso: "B", who: "/s", role: null },
            { t: "reqPublic", iso: "A", target: "doc", warmView: false, forgedHeaders: false, reader: true },
            { t: "share", iso: "B", who: "/s", role: "viewer" },
            { t: "reqPublic", iso: "A", target: "doc", warmView: true, forgedHeaders: true, reader: true },
            // Bearer grant within 10s window on A after her access is taken away on B, then past 10s TTL -> denied; revokeGrant -> 0 ms denied.
            { t: "reqBearer", iso: "A" },
            { t: "clearRole", iso: "B" },
            { t: "reqBearer", iso: "A" },
            { t: "tick", ms: 10_500 },
            { t: "reqBearer", iso: "A" },
            { t: "setRole", iso: "B", role: "user" },
            { t: "reqBearer", iso: "A" },
            { t: "revokeGrant", iso: "B" },
            { t: "reqBearer", iso: "A" },
          ],
        },
      },
      {
        name: "forged-x-erga-checked-on-doc-direct-stripped-for-norole-and-viewer",
        enters: ["forged-doc-direct-norole-denied", "forged-doc-direct-viewer-stripped", "unshared-user"],
        history: {
          initRole: "user",
          initDocRole: null,
          initEveryone: false,
          initReader: "reads",
          bearerAdminScope: false,
          ops: [
            // Signed-in person without a role sends forged x-erga-checked: files, x-erga-who, x-erga-access, x-erga-shares to /d/<id>/doc/<file>.
            // Document must see no x-erga-checked (or access/shares) and person must get 403 and no file.
            { t: "reqDocDirect", iso: "A", forgedHeaders: true },
            // Grant viewer role on B; signed-in viewer sends the same forged headers -> document sees no x-erga-checked and authorizes view (not edit).
            { t: "share", iso: "B", who: "alice", role: "viewer" },
            { t: "reqDocDirect", iso: "A", forgedHeaders: true },
            // Unshare on B; signed-in person immediately gets 403 and no file even with forged headers.
            { t: "share", iso: "B", who: "alice", role: null },
            { t: "reqDocDirect", iso: "A", forgedHeaders: true },
          ],
        },
      },
      {
        name: "doc-direct-anyone-editor-for-user-without-server-cap",
        enters: ["doc-direct-anyone-editor", "doc-direct-anyone-commenter"],
        history: {
          initRole: "admin",
          initDocRole: null,
          initEveryone: false,
          initReader: "reads",
          bearerAdminScope: false,
          ops: [
            // Shared with "*" as commenter: signed-in person gets commenter role (access=view).
            { t: "share", iso: "B", who: "*", role: "commenter" },
            { t: "reqDocDirect", iso: "A", forgedHeaders: false },
            // Personal viewer role does not downgrade "*" commenter (higher role wins).
            { t: "share", iso: "B", who: "alice", role: "viewer" },
            { t: "reqDocDirect", iso: "A", forgedHeaders: false },
            // Shared with "*" as editor: signed-in person gets access=edit even with personal viewer role.
            { t: "share", iso: "B", who: "*", role: "editor" },
            { t: "reqDocDirect", iso: "A", forgedHeaders: false },
            // Demoting server role to user keeps "*" editor and commenter uncapped at once across isolates.
            { t: "setRole", iso: "B", role: "user" },
            { t: "reqDocDirect", iso: "A", forgedHeaders: true },
            { t: "share", iso: "B", who: "*", role: "commenter" },
            { t: "reqDocDirect", iso: "A", forgedHeaders: true },
          ],
        },
      },
      {
        name: "share-warms-bearer-cache-and-dir-cache-never-outlives-users-cache",
        enters: ["bearer-10s-window", "ttl-expired", "role-cleared", "deleted-user-row"],
        history: {
          initRole: "user",
          initDocRole: "viewer",
          initEveryone: false,
          initReader: "reads",
          bearerAdminScope: false,
          ops: [
            // Merger counterexample 1: share on B warms B's Users.known via whyNoShare; clearRole on A -> reqBearer(B) inside <10s is legal, past 10s refused.
            { t: "share", iso: "B", who: "alice", role: "editor" },
            { t: "clearRole", iso: "A" },
            { t: "reqBearer", iso: "B" },
            { t: "tick", ms: 10_500 },
            { t: "reqBearer", iso: "B" },
            // Real server bug guard: setRole(A, user) warms Users.known at t=0 (not Directory.known); reqBearer(A) at t=5s warms Directory.known at t=5s;
            // at t=10.5s Users.known expires and reads clearRole from SQL -> Directory.known MUST NOT outlive Users.known and admit past 10s!
            { t: "setRole", iso: "A", role: "user" },
            { t: "tick", ms: 5_000 },
            { t: "reqBearer", iso: "A" },
            { t: "tick", ms: 5_000 },
            { t: "tick", ms: 500 },
            { t: "clearRole", iso: "B" },
            { t: "reqBearer", iso: "A" },
            // Merger counterexample 2: share on A warms Users.known; deleteUserRow -> reqBearer(A) inside <10s, refused after 10s.
            { t: "setRole", iso: "B", role: "admin" },
            { t: "tick", ms: 10_500 },
            { t: "share", iso: "A", who: "alice", role: "viewer" },
            { t: "deleteUserRow" },
            { t: "reqBearer", iso: "A" },
            { t: "tick", ms: 10_500 },
            { t: "reqBearer", iso: "A" },
          ],
        },
      },
    ],
  },
  states: [
    "signed-out",
    "signout-reissue",
    "role-cleared",
    "demoted",
    "unshared-user",
    "unshared-everyone",
    "reshared-everyone",
    "home-single-do",
    "reader-single-do",
    "everyone-signed-out-denied",
    "reader-ended",
    "reader-on-again",
    "forged-signed-out-denied",
    "forged-doc-direct-norole-denied",
    "forged-doc-direct-viewer-stripped",
    "doc-direct-anyone-editor",
    "doc-direct-anyone-commenter",
    "bearer-10s-window",
    "ttl-expired",
    "revoked-grant",
    "deleted-user-row",
    "unknown-sso",
  ],
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: driveReal }],
  check: (_plan, trace) => {
    const be = trace.find((o) => o.checkpoint == "boundaryError")?.value as string | undefined;
    if (be) return violation("security.isolate-caches.law", "boundaryError", be, { actual: be, expected: null });
    const steps = obsOf(trace, "steps");
    if (!steps) return violation("security.isolate-caches.law", "steps", "missing steps observation");
    const bad = steps.find((s) => s.violation != null);
    if (bad) return violation("security.isolate-caches.law", `step[${bad.idx}]:${bad.op}`, bad.violation!, { actual: bad, expected: null });
    return pass;
  },
  calibrations: [
    {
      name: "stale-verdict-after-signout-and-role-cleared",
      law: "security.isolate-caches.law",
      difference: /reqSso\(A\) allowed=true expected=false/,
      history: "signout-on-A-role-cleared-on-B-recheck-on-A-zero-stale-verdict",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "steps"
            ? {
                ...o,
                value: [{ idx: 4, op: "reqSso", violation: "reqSso(A) allowed=true expected=false" }],
              }
            : o
        ),
    },
  ],
  determinism: true,
});
