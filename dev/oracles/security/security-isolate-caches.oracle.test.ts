// Erga Oracle for Fix #2 Cross-Isolate Caches:
//   - Users.known (hydrated by Identities.find -> Users.rememberRow, evicted on endSessions/remove/role changes)
//   - Directory.known (accessOf verdicts evicted on cross-isolate role/access/sessions changes and sign-out)
//   - docShares (public DO share epoch cache with live SQL isPublic check and single 403 retry)
//   - sharedAccounts (single-Request SSO lookup reuse, never crossing requests)
//
// Law: for any interleaving of requests across two independent isolates (A, B) with removal, role demotion,
// document unsharing/re-sharing, grant revocation, and sign-out, NO request after a change is admitted with the
// old verdict — except a bearer-grant request inside the documented <10 s Users.known window on an isolate that
// cached the user before the change and has not since refreshed via Identities.find or local mutation.

import { Arbitrary, Schema } from "effect";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { CALLER, type Proven } from "../../../gate/core.ts";
import { Directory, type Param, type Sql } from "../../../server/directory/index.ts";
import { documentRoutes, forgetDecisions } from "../../../server/documents/index.ts";
import { respond } from "../../../server/http.ts";
import { actingAdmin, removed, sessionOf, shareAccount } from "../../../server/identity/admit.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

const REMEMBER_MS = 10_000;
const BASE_NOW = 1_800_000_000_000;
const DOC_ID = "orcl0001";
const ROOT = { login: "root", admin: true } as const;
const ADA = { login: "ada" } as const;

type Iso = "A" | "B";

const OpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("tick"), ms: Schema.Literals([1, 500, 5_000, 10_500]) }),
  Schema.Struct({ t: Schema.Literal("remove"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("setRole"), iso: Schema.Literals(["A", "B"]), role: Schema.Literals(["admin", "write", "read"]) }),
  Schema.Struct({ t: Schema.Literal("signOut"), iso: Schema.Literals(["A", "B"]), reissue: Schema.Boolean }),
  Schema.Struct({
    t: Schema.Literal("share"),
    iso: Schema.Literals(["A", "B"]),
    who: Schema.Literals(["alice", "*"]),
    role: Schema.NullOr(Schema.Literals(["editor", "viewer"])),
  }),
  Schema.Struct({ t: Schema.Literal("revokeGrant"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("reqCookie"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("reqSso"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("reqUnknownSso"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("deleteUserRow") }),
  Schema.Struct({ t: Schema.Literal("reqPublic"), iso: Schema.Literals(["A", "B"]), warmView: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("reqBearer"), iso: Schema.Literals(["A", "B"]) }),
]);

const CacheHistorySchema = Schema.Struct({
  initRole: Schema.Literals(["admin", "write", "read"]),
  initDocRole: Schema.NullOr(Schema.Literals(["editor", "viewer"])),
  initPublic: Schema.Boolean,
  bearerAdminScope: Schema.Boolean,
  ops: Schema.Array(OpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type CacheHistory = typeof CacheHistorySchema.Type;

interface StepCheck {
  readonly idx: number;
  readonly op: string;
  readonly violation: string | null;
}

interface TruthState {
  now: number;
  exists: boolean;
  role: "admin" | "user";
  access: "write" | "read" | null;
  ended: number;
  cookieIssuedAt: number;
  aliceDocRole: "editor" | "viewer" | null;
  isPublic: boolean;
  grantActive: boolean;
  /** Per-isolate snapshot of Users.known for alice (only relevant for the documented <10s bearer-grant window). */
  bearerCache: Record<Iso, { allowed: boolean; admin: boolean; mayWrite: boolean; ended: number; at: number } | null>;
  /** Per-isolate Directory.known warm timestamp for non-write users (populated by accessOf). */
  dirKnownAt: Record<Iso, number | null>;
}

function truthAllowed(s: TruthState): boolean {
  return s.exists && (s.role == "admin" || s.access == "write" || s.access == "read");
}

function truthMayWrite(s: TruthState): boolean {
  return s.exists && (s.role == "admin" || s.access == "write");
}

function truthEffectiveDocRole(s: TruthState, mayWrite: boolean): "editor" | "viewer" | null {
  const best = s.aliceDocRole ?? (s.isPublic ? "viewer" : null);
  if (!best) return null;
  return best == "editor" && !mayWrite ? "viewer" : best;
}

function makeCallerHeader(caller: Proven): string {
  return writeCaller(caller as never, webPort);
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
    const setupDir = new Directory(rawSql, { admins: ["root"], defaults: { anyone_access: "public", public_sharing: true } });
    await setupDir.users.add(ROOT, "ada", { role: "admin" });
    await setupDir.users.add(ROOT, "alice", { role: "user" });
    await setupDir.users.setUserRole(ROOT, "alice", plan.initRole);
    await sql.run("UPDATE users SET last_seen = ?2 WHERE login = ?1", "alice", now);
    await sql.run(
      "INSERT INTO identities (provider, subject, login, handle, created) VALUES ('sso', 'sub-alice', 'alice', 'alice@example.com', 1)"
    );
    const { doc } = await setupDir.add({ id: DOC_ID, owner: "ada", title: "Oracle Doc", created: 1, expires: null });
    if (plan.initDocRole) await setupDir.share(ADA, doc.id, "alice", plan.initDocRole);
    if (plan.initPublic) await setupDir.share(ADA, doc.id, "*", "viewer");

    // Two independent Directory instances sharing one SQLite DB (simulates two Worker isolates on one D1).
    const dirs: Record<Iso, Directory> = {
      A: new Directory(sql, { admins: ["root"], defaults: { anyone_access: "public", public_sharing: true } }),
      B: new Directory(sql, { admins: ["root"], defaults: { anyone_access: "public", public_sharing: true } }),
    };

    let currentShares = 1;
    let grantActive = true;
    const bearerScope = plan.bearerAdminScope ? "admin" : "documents";

    const makePlatform = (iso: Iso): Platform => {
      const dir = dirs[iso];
      const plat = {
        directory: dir,
        secret: "secret-".repeat(6),
        dev: () => false,
        pagesDomain: () => "pages.example",
        signIn: { mode: "sso" },
        edge: { cache: null, background: (w: Promise<unknown>) => void w.catch(() => {}) },
        grants: {
          good: async (who: { g?: string }) =>
            grantActive && who.g == "g-alice" ? { id: "g-alice", login: "alice", scope: bearerScope, label: "Agent" } : null,
        },
        docs: {
          view: async () => ({
            role: "viewer",
            name: null,
            ver: "v1",
            file: "index.html",
            canonical: "",
            shares: currentShares,
            quiet: true,
          }),
          fetch: async (_at: unknown, req: Request) => {
            const sentShares = req.headers.get("x-erga-shares");
            if (sentShares != null && Number(sentShares) != currentShares) return new Response("expired", { status: 403 });
            return new Response("h1{color:teal}", { status: 200, headers: { "Content-Type": "text/css; charset=utf-8" } });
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
      access: plan.initRole == "admin" ? null : plan.initRole,
      ended: 0,
      cookieIssuedAt: now,
      aliceDocRole: plan.initDocRole,
      isPublic: plan.initPublic,
      grantActive: true,
      bearerCache: { A: null, B: null },
      dirKnownAt: { A: null, B: null },
    };

    const refreshIsoBearerCache = (iso: Iso) => {
      truth.bearerCache[iso] = {
        allowed: truthAllowed(truth),
        admin: truth.role == "admin",
        mayWrite: truthMayWrite(truth),
        ended: truth.ended,
        at: now,
      };
    };

    const steps: StepCheck[] = [];

    for (let idx = 0; idx < plan.ops.length; idx++) {
      const op = plan.ops[idx]!;
      let err: string | null = null;

      if (op.t == "tick") {
        now += op.ms;
        truth.now = now;
        if (op.ms >= REMEMBER_MS) observe("reach", "ttl-expired");
      } else if (op.t == "remove") {
        if (!truth.exists) continue;
        now += 1;
        truth.now = now;
        await dirs[op.iso].users.remove(ROOT, "alice");
        truth.role = "user";
        truth.access = null;
        truth.ended = now;
        truth.bearerCache[op.iso] = null;
        truth.dirKnownAt[op.iso] = null;
        observe("reach", "removed");
      } else if (op.t == "setRole") {
        if (!truth.exists) continue;
        now += 1;
        truth.now = now;
        const wasAdmin = truth.role == "admin";
        await dirs[op.iso].users.setUserRole(ROOT, "alice", op.role);
        truth.role = op.role == "admin" ? "admin" : "user";
        truth.access = op.role == "admin" ? null : op.role;
        refreshIsoBearerCache(op.iso);
        truth.dirKnownAt[op.iso] = null;
        if (wasAdmin && op.role != "admin") observe("reach", "demoted");
      } else if (op.t == "deleteUserRow") {
        if (truth.exists) {
          await rawSql.run("DELETE FROM users WHERE login = 'alice'");
          truth.exists = false;
          truth.role = "user";
          truth.access = null;
          truth.ended = 0;
          observe("reach", "deleted-user-row");
        }
      } else if (op.t == "reqUnknownSso") {
        const reqUrl = new URL("https://erga.example/documents");
        const req = new Request(reqUrl);
        const isRem = await removed(plats[op.iso], { p: "sso", sub: "sub-nobody" }, reqUrl, (w, acc) => shareAccount(req, w, acc));
        if (isRem) err = `reqUnknownSso(${op.iso}) returned removed=true for unknown subject`;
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
          await dirs[op.iso].share(ADA, doc.id, op.who, op.role);
          shared = true;
        } catch {
          // Sharing with a removed user is refused by whyNoShare; leave truth unchanged.
        }
        if (shared) {
          if (op.who == "alice") {
            if (truth.aliceDocRole && !op.role) observe("reach", "unshared-user");
            truth.aliceDocRole = op.role;
          } else {
            const wasPublic = truth.isPublic;
            truth.isPublic = op.role != null;
            currentShares++;
            if (wasPublic && !truth.isPublic) observe("reach", "unshared-public");
            if (!wasPublic && truth.isPublic) observe("reach", "reshared-public");
          }
        }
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
        const req = new Request(`https://erga.example/d/${DOC_ID}/files/style.css`, {
          headers: {
            [CALLER]: makeCallerHeader(caller),
            "X-Erga-Parent-Fetch": "1",
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Dest": "empty",
          },
        });
        const sess = await sessionOf(plats[op.iso], req);
        const isAdm = await actingAdmin(dirs[op.iso].users, sess);
        const canWrite = sess ? await dirs[op.iso].mayWrite("alice") : false;
        const fileRes = await respond(documentRoutes, req, plats[op.iso]);
        // sessionOf ran Identities.find on this isolate -> Users.known is now fresh on op.iso!
        refreshIsoBearerCache(op.iso);

        const wantSession = truth.cookieIssuedAt > truth.ended && truthAllowed(truth);
        const wantAdmin = wantSession && truth.role == "admin";
        const wantWrite = wantSession && truthMayWrite(truth);
        const wantFileStatus = wantSession ? (truthEffectiveDocRole(truth, truthMayWrite(truth)) ? 200 : 403) : truth.isPublic ? 200 : 401;

        if (Boolean(sess) != wantSession) err = `reqCookie(${op.iso}) session=${Boolean(sess)} expected=${wantSession}`;
        else if (isAdm != wantAdmin) err = `reqCookie(${op.iso}) admin=${isAdm} expected=${wantAdmin}`;
        else if (canWrite != wantWrite) err = `reqCookie(${op.iso}) mayWrite=${canWrite} expected=${wantWrite}`;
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
        const reqUrl = new URL("https://erga.example/documents");
        const req = new Request(reqUrl, {
          headers: { [CALLER]: makeCallerHeader(caller) },
        });
        const readsBefore = sqlReads;
        const prevCache = truth.bearerCache[op.iso];
        const prevDirAt = truth.dirKnownAt[op.iso];
        const isRem = await removed(plats[op.iso], { p: "sso", sub: "sub-alice" }, reqUrl, (w, acc) => shareAccount(req, w, acc));
        const sess = await sessionOf(plats[op.iso], req);
        const readsUsed = sqlReads - readsBefore;
        refreshIsoBearerCache(op.iso);
        if (truthAllowed(truth) && !truthMayWrite(truth)) {
          if (prevDirAt == null || now - prevDirAt >= REMEMBER_MS || !prevCache || prevCache.mayWrite || !prevCache.allowed) {
            truth.dirKnownAt[op.iso] = now;
          }
        } else if (!truthAllowed(truth)) {
          truth.dirKnownAt[op.iso] = null;
        }

        const wantRemoved = !truthAllowed(truth);
        const wantSession = truth.cookieIssuedAt > truth.ended && truthAllowed(truth);
        if (isRem != wantRemoved) err = `reqSso(${op.iso}) removed=${isRem} expected=${wantRemoved}`;
        else if (Boolean(sess) != wantSession) err = `reqSso(${op.iso}) session=${Boolean(sess)} expected=${wantSession}`;
        else if (truthMayWrite(truth) && readsUsed > 1)
          err = `reqSso(${op.iso}) executed ${readsUsed} SQL reads for write/admin user (expected <=1 via hydrated Users.known + sharedAccounts)`;
        else if (
          truthAllowed(truth) &&
          !truthMayWrite(truth) &&
          prevCache != null &&
          prevCache.allowed &&
          !prevCache.mayWrite &&
          prevCache.ended == truth.ended &&
          prevDirAt != null &&
          now - prevDirAt < REMEMBER_MS &&
          readsUsed > 1
        )
          err = `reqSso(${op.iso}) executed ${readsUsed} SQL reads for warm read user (expected <=1 via Directory.known hit)`;
      } else if (op.t == "reqPublic") {
        if (op.warmView) {
          await respond(documentRoutes, new Request(`https://erga.example/ada/${doc.slug}`), plats[op.iso]);
        }
        const fileRes = await respond(
          documentRoutes,
          new Request(`https://erga.example/d/${DOC_ID}/files/style.css`, {
            headers: { "X-Erga-Parent-Fetch": "1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" },
          }),
          plats[op.iso]
        );
        const wantStatus = truth.isPublic ? 200 : 401;
        if (fileRes.status != wantStatus) err = `reqPublic(${op.iso}) status=${fileRes.status} expected=${wantStatus}`;
      } else if (op.t == "reqBearer") {
        const caller: Proven = { kind: "agent", p: "erga", sub: "sub-alice", g: "g-alice" };
        const req = new Request(`https://erga.example/d/${DOC_ID}/files/style.css`, {
          headers: {
            [CALLER]: makeCallerHeader(caller),
            "X-Erga-Parent-Fetch": "1",
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Dest": "empty",
          },
        });
        const cached = truth.bearerCache[op.iso];
        const withinWindow = cached != null && now - cached.at < REMEMBER_MS;

        const sess = await sessionOf(plats[op.iso], req);
        const isAdm = await actingAdmin(dirs[op.iso].users, sess);

        const liveAllowed = truth.grantActive && truthAllowed(truth);
        const liveAdmin = liveAllowed && plan.bearerAdminScope && truth.role == "admin";

        if (!truth.grantActive) {
          // Revoked grants are checked live in SQL: 0 ms cutoff everywhere.
          if (sess != null) err = `reqBearer(${op.iso}) admitted revoked grant`;
        } else if (!withinWindow) {
          // Outside <10s Users.known window (or cache was evicted/refreshed): MUST match live truth!
          if (Boolean(sess) != liveAllowed)
            err = `reqBearer(${op.iso}) outside 10s window session=${Boolean(sess)} expected=${liveAllowed}`;
          else if (isAdm != liveAdmin) err = `reqBearer(${op.iso}) outside 10s window admin=${isAdm} expected=${liveAdmin}`;
          if (truthAllowed(truth)) refreshIsoBearerCache(op.iso);
        } else {
          // Inside documented <10s Users.known bearer window: either live verdict OR cached pre-change verdict is legal;
          // a negative cache re-reads live (allowed() re-reads on false), so false->true is always immediate.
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
}

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint == cp)?.value as StepCheck[] | undefined;

defineOracle<CacheHistory, CacheHistory, null>({
  id: "security.isolate-caches",
  owns: [
    "server/directory/identities.ts",
    "server/directory/users.ts",
    "server/directory/directory.ts",
    "server/documents/pages-origin.ts",
    "server/identity/admit.ts",
  ],
  law: {
    id: "security.isolate-caches.law",
    statement:
      "Across two independent isolates sharing one database, no cookie, SSO, public file, or revoked-grant request after removal, role demotion, unsharing, or sign-out is admitted with the old verdict; only an active bearer grant may observe a cached Users.known verdict within its documented <10 s window, and never after 10 s.",
    authority:
      "server/directory/users.ts, server/directory/identities.ts, server/directory/directory.ts, server/documents/pages-origin.ts, server/identity/admit.ts",
  },
  arbitrary: Arbitrary.schema(CacheHistorySchema),
  histories: {
    fixedSeeds: [501, 502],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "signout-on-A-remove-on-B-recheck-on-A-zero-stale-verdict",
        enters: ["signed-out", "removed", "signout-reissue"],
        history: {
          initRole: "read",
          initDocRole: "viewer",
          initPublic: false,
          bearerAdminScope: false,
          ops: [
            // Warm Isolate A's Users.known + Directory.known ("read").
            { t: "reqSso", iso: "A" },
            // Sign out on Isolate A (deletes Users.known; MUST also evict Directory.known!).
            { t: "signOut", iso: "A", reissue: true },
            // Remove alice on Isolate B.
            { t: "remove", iso: "B" },
            // Immediately check SSO removed() + cookie on Isolate A -> MUST see removed at 0 ms!
            { t: "reqSso", iso: "A" },
            { t: "reqCookie", iso: "A" },
          ],
        },
      },
      {
        name: "warm-read-dir-cache-hit-then-cross-isolate-remove-evicts-via-rememberRow",
        enters: ["removed", "deleted-user-row", "unknown-sso"],
        history: {
          initRole: "read",
          initDocRole: "viewer",
          initPublic: false,
          bearerAdminScope: false,
          ops: [
            // Cold read on A populates Users.known + Directory.known ("read").
            { t: "reqSso", iso: "A" },
            // Second read on A (unchanged read user) must hit Directory.known in <=1 SQL read (kills rememberRow always-evict).
            { t: "reqSso", iso: "A" },
            // Unknown SSO subject is never reported as removed (covers !row in Identities.find).
            { t: "reqUnknownSso", iso: "A" },
            // Remove on B (without signOut on A!) -> rememberRow on A sees access/ended changed and evicts Directory.known.
            { t: "remove", iso: "B" },
            { t: "reqSso", iso: "A" },
            // Re-add on B, warm A, then delete users row directly -> orphaned identity evicts Users.known & Directory.known.
            { t: "setRole", iso: "B", role: "read" },
            { t: "reqSso", iso: "A" },
            { t: "deleteUserRow" },
            { t: "reqSso", iso: "A" },
          ],
        },
      },
      {
        name: "cross-isolate-demote-unshare-public-reshare-and-bearer-ttl",
        enters: ["demoted", "unshared-user", "unshared-public", "reshared-public", "bearer-10s-window", "ttl-expired", "revoked-grant"],
        history: {
          initRole: "admin",
          initDocRole: "editor",
          initPublic: true,
          bearerAdminScope: true,
          ops: [
            { t: "reqCookie", iso: "A" },
            { t: "reqPublic", iso: "A", warmView: true },
            // Demote admin -> read on B; cookie on A sees non-admin immediately.
            { t: "setRole", iso: "B", role: "read" },
            { t: "reqCookie", iso: "A" },
            // Unshare user + public on B; A sees 401/403 immediately, then reshare public recovers via 403 retry.
            { t: "share", iso: "B", who: "alice", role: null },
            { t: "share", iso: "B", who: "*", role: null },
            { t: "reqCookie", iso: "A" },
            { t: "reqPublic", iso: "A", warmView: false },
            { t: "share", iso: "B", who: "*", role: "viewer" },
            { t: "reqPublic", iso: "A", warmView: false },
            // Bearer grant within 10s window on A after removal on B, then past 10s TTL -> denied; revokeGrant -> 0 ms denied.
            { t: "reqBearer", iso: "A" },
            { t: "remove", iso: "B" },
            { t: "reqBearer", iso: "A" },
            { t: "tick", ms: 10_500 },
            { t: "reqBearer", iso: "A" },
            { t: "setRole", iso: "B", role: "write" },
            { t: "reqBearer", iso: "A" },
            { t: "revokeGrant", iso: "B" },
            { t: "reqBearer", iso: "A" },
          ],
        },
      },
    ],
  },
  states: [
    "signed-out",
    "signout-reissue",
    "removed",
    "demoted",
    "unshared-user",
    "unshared-public",
    "reshared-public",
    "bearer-10s-window",
    "ttl-expired",
    "revoked-grant",
    "deleted-user-row",
    "unknown-sso",
  ],
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: driveReal }],
  check: (_plan, trace) => {
    const steps = obsOf(trace, "steps");
    if (!steps) return violation("security.isolate-caches.law", "steps", "missing steps observation");
    const bad = steps.find((s) => s.violation != null);
    if (bad) return violation("security.isolate-caches.law", `step[${bad.idx}]:${bad.op}`, bad.violation!, { actual: bad, expected: null });
    return pass;
  },
  calibrations: [
    {
      name: "stale-verdict-after-signout-and-removal",
      law: "security.isolate-caches.law",
      difference: /reqSso\(A\) removed=false expected=true/,
      history: "signout-on-A-remove-on-B-recheck-on-A-zero-stale-verdict",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "steps"
            ? {
                ...o,
                value: [{ idx: 3, op: "reqSso", violation: "reqSso(A) removed=false expected=true" }],
              }
            : o
        ),
    },
  ],
  determinism: true,
});
