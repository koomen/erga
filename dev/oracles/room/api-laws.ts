// Oracles for Document API subsystems: Permissions, Upload Waits, and Uploads/Host/HTTP integration.
// Owned modules: document/api/{permissions,waits}.ts.
// Survivors: document/model/access.ts, mayComment without its `role != null`: no law asks it of one with no role (the
// document refuses them first, 403, and the room closes their tab, 4403); tests/unit/agents/commenter.test.ts holds it.

import { Arbitrary, Schema } from "effect";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { Permissions } from "../../../document/api/permissions.ts";
import { pendingOf, step as waitStep, waitingFor, type Waits, type Writer } from "../../../document/api/waits.ts";
import type { Asker, PersonRole, Role } from "../../../document/model/access.ts";
import { MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass, type Observation, type OracleTarget } from "../index.ts";
import { ToyPermissions, toyPendingOf, toyWaitingFor, toyWaitsStep } from "./toy.ts";

const runSyncModel = <H>(target: OracleTarget<H>, plan: H): Observation[] => {
  const trace: Observation[] = [];
  target.drive(plan, (checkpoint, value) => {
    if (checkpoint !== "reach") trace.push({ checkpoint, value });
  });
  return trace;
};
const publicTrace = (trace: readonly Observation[]) => trace.filter((o) => o.checkpoint !== "reach");

// ============================================================================
// 1. Document Permissions & share revocation (`document/api/permissions.ts`)
// ============================================================================

const LOGINS = ["ada", "bo", "cal", "*"] as const;
const ROLES = ["owner", "editor", "commenter", "viewer"] as const;
const PermEntrySchema = Schema.Struct({ login: Schema.Literals(LOGINS), role: Schema.Literals(ROLES) });

const PermStepSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("setPermissions"),
    list: Schema.Array(PermEntrySchema).check(Schema.isMinLength(0), Schema.isMaxLength(4)),
    atOffset: Schema.Literals([-500_000, -10_000, -5_000, 5_000, 20_000]),
  }),
  Schema.Struct({
    op: Schema.Literal("authorizeUser"),
    login: Schema.Literals(["ada", "bo", "cal", "stranger", "none", "badJson"]),
    forgedAccess: Schema.Literals(["none", "edit", "view"]),
  }),
  Schema.Struct({
    op: Schema.Literal("authorizePass"),
    method: Schema.Literals(["GET", "HEAD", "POST", "PUT"]),
    pathname: Schema.Literals(["/doc/index.html", "/api/doc", "/doc/sub/a.css"]),
    upgrade: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("setDirList"),
    list: Schema.Array(PermEntrySchema).check(Schema.isMinLength(0), Schema.isMaxLength(4)),
  }),
  Schema.Struct({ op: Schema.Literal("toggleDoc"), exists: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("queryOwner") }),
  Schema.Struct({ op: Schema.Literal("queryRole"), login: Schema.Literals(["ada", "bo", "cal", "stranger"]) }),
  Schema.Struct({ op: Schema.Literal("forget") }),
  // What a host kept under the old name of its copy ("perms"), before migration 0010 deleted the shares with everyone
  // from the database and told no host: nobody has a role by it.
  Schema.Struct({ op: Schema.Literal("keptBefore"), list: Schema.Array(PermEntrySchema).check(Schema.isMaxLength(4)) }),
]);

const PermHistorySchema = Schema.Array(PermStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16));
type PermHistory = typeof PermHistorySchema.Type;

function dedupPerms(list: readonly PersonRole[]): PersonRole[] {
  const seen = new Set<string>();
  const out: PersonRole[] = [];
  for (const p of list) {
    if (!seen.has(p.login)) {
      seen.add(p.login);
      out.push({ login: p.login, role: p.role });
    }
  }
  return out;
}

const realPermTarget: OracleTarget<PermHistory> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const rawStorage = new MemoryStorage();
    let permsReads = 0;
    const storage: MemoryStorage = new Proxy(rawStorage, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return (key: string | string[]) => {
            if (key === "permissions") permsReads++;
            return target.get(key as never);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let dirList: PersonRole[] = [{ login: "ada", role: "owner" }];
    let docExists = true;
    const bg: Promise<unknown>[] = [];
    const t0 = Date.now();
    const perms = new Permissions({
      storage,
      directory: {
        decide: async (who: Asker | null, doc: { id: string; owner: string }, list: readonly PersonRole[]): Promise<Role | null> =>
          who
            ? (list.find((p) => p.login === who.login)?.role ??
              list.find((p) => p.login === "*")?.role ??
              (who.login === doc.owner ? "owner" : null))
            : null,
        permissions: async () => dirList.map((p) => ({ ...p })),
      },
      info: async () => (docExists ? { id: "doc1", owner: "ada" } : null),
      background: (work) => void bg.push(work),
      log: () => {},
    });
    const drainBg = async () => {
      while (bg.length) await Promise.allSettled(bg.splice(0, bg.length));
    };

    for (let i = 0; i < plan.length; i++) {
      const s = plan[i]!;
      if (s.op === "setPermissions") {
        const list = dedupPerms(s.list);
        const beforeList = await rawStorage.get<{ list: PersonRole[]; at: number }>("permissions");
        const at = t0 + s.atOffset;
        await perms.setPermissions(list, at);
        const afterList = await rawStorage.get<{ list: PersonRole[]; at: number }>("permissions");
        if (beforeList && beforeList.at > at && afterList?.at === beforeList.at) observe("reach", "stale-push-ignored");
        observe(`step:${i}`, { op: "setPermissions", permsReads });
      } else if (s.op === "authorizeUser") {
        const headers = new Headers();
        if (s.login === "badJson") headers.set(DOC_HEADERS.who, "{bad");
        else if (s.login !== "none") headers.set(DOC_HEADERS.who, JSON.stringify({ login: s.login }));
        if (s.forgedAccess !== "none") headers.set(DOC_HEADERS.access, s.forgedAccess);
        // (With a forged right comes a forged word that they may comment.)
        if (s.forgedAccess !== "none") headers.set(DOC_HEADERS.comments, "1");
        const res = await perms.authorize(new Request("http://doc/api/doc", { headers }));
        const bgCount = bg.length;
        await drainBg();
        if (bgCount > 0) observe("reach", "stale-cache-refreshed");
        if (res instanceof Response) {
          if (res.status === 401) observe("reach", "auth-401");
          if (res.status === 404) observe("reach", "auth-404");
          if (res.status === 403) observe("reach", "auth-403");
          observe(`step:${i}`, { op: "authorizeUser", status: res.status, access: null, comments: false, permsReads });
        } else {
          const access = res.headers.get(DOC_HEADERS.access);
          if (s.forgedAccess === "edit" && access === "view") observe("reach", "forged-access-stripped");
          observe(`step:${i}`, {
            op: "authorizeUser",
            status: 200,
            access,
            comments: res.headers.get(DOC_HEADERS.comments) === "1",
            permsReads,
          });
        }
      } else if (s.op === "authorizePass") {
        const headers = new Headers({
          [DOC_HEADERS.checked]: "files",
          [DOC_HEADERS.who]: JSON.stringify({ login: "ada" }),
          [DOC_HEADERS.access]: "edit",
        });
        if (s.upgrade) headers.set("upgrade", "websocket");
        const res = await perms.authorize(new Request(`http://doc${s.pathname}`, { method: s.method, headers }));
        if (res instanceof Response) {
          observe("reach", "pass-denied-route");
          observe(`step:${i}`, { op: "authorizePass", status: res.status, whoStripped: true, accessStripped: true });
        } else {
          observe("reach", "pass-allowed");
          observe(`step:${i}`, {
            op: "authorizePass",
            status: 200,
            whoStripped: !res.headers.has(DOC_HEADERS.who),
            accessStripped: !res.headers.has(DOC_HEADERS.access),
          });
        }
      } else if (s.op === "setDirList") {
        dirList = dedupPerms(s.list);
        observe(`step:${i}`, { op: "setDirList", count: dirList.length });
      } else if (s.op === "toggleDoc") {
        docExists = s.exists;
        observe(`step:${i}`, { op: "toggleDoc", exists: docExists });
      } else if (s.op === "queryOwner") {
        const owner = await perms.owner();
        await drainBg();
        observe(`step:${i}`, { op: "queryOwner", owner, permsReads });
      } else if (s.op === "queryRole") {
        const role = await perms.roleOf({ login: s.login });
        await drainBg();
        observe(`step:${i}`, { op: "queryRole", role, permsReads });
      } else if (s.op === "forget") {
        perms.forget();
        observe("reach", "cache-forgotten");
        observe(`step:${i}`, { op: "forget" });
      } else {
        await rawStorage.put("perms", { list: dedupPerms(s.list), at: Date.now() });
        observe("reach", "copy-from-before-ignored");
        observe(`step:${i}`, { op: "keptBefore" });
      }
    }
  },
};

const toyPermTarget: OracleTarget<PermHistory> = {
  name: "toy",
  kind: "toy",
  drive(plan, observe) {
    const t0 = 1_000_000;
    const perms = new ToyPermissions("ada", [{ login: "ada", role: "owner" }]);
    let lastAt: number | null = null;
    for (let i = 0; i < plan.length; i++) {
      const s = plan[i]!;
      if (s.op === "setPermissions") {
        const list = dedupPerms(s.list);
        const at = t0 + s.atOffset;
        const stale = lastAt != null && lastAt > at;
        perms.setPermissions(list, at);
        if (!stale) lastAt = at;
        else observe("reach", "stale-push-ignored");
        observe(`step:${i}`, { op: "setPermissions", permsReads: perms.permsReads });
      } else if (s.op === "authorizeUser") {
        const login = s.login === "none" || s.login === "badJson" ? null : s.login;
        const wasStale = lastAt != null && t0 - lastAt >= 300_000;
        const r = perms.authorizeUser(login, t0);
        if (login && perms.docExists && wasStale) {
          observe("reach", "stale-cache-refreshed");
          if (perms.dirList.length) lastAt = t0;
        }
        if (r.status === 401) observe("reach", "auth-401");
        if (r.status === 404) observe("reach", "auth-404");
        if (r.status === 403) observe("reach", "auth-403");
        if (r.status === 200 && s.forgedAccess === "edit" && r.access === "view") observe("reach", "forged-access-stripped");
        observe(`step:${i}`, {
          op: "authorizeUser",
          status: r.status,
          access: r.access,
          comments: r.comments,
          permsReads: perms.permsReads,
        });
      } else if (s.op === "authorizePass") {
        const status = perms.authorizePass(s.method, s.pathname, s.upgrade);
        observe("reach", status === 200 ? "pass-allowed" : "pass-denied-route");
        observe(`step:${i}`, { op: "authorizePass", status, whoStripped: true, accessStripped: true });
      } else if (s.op === "setDirList") {
        perms.dirList = dedupPerms(s.list);
        observe(`step:${i}`, { op: "setDirList", count: perms.dirList.length });
      } else if (s.op === "toggleDoc") {
        perms.docExists = s.exists;
        observe(`step:${i}`, { op: "toggleDoc", exists: perms.docExists });
      } else if (s.op === "queryOwner") {
        const owner = perms.owner(t0);
        if (perms.docExists && (lastAt == null || t0 - lastAt >= 300_000) && perms.dirList.length) lastAt = t0;
        observe(`step:${i}`, { op: "queryOwner", owner, permsReads: perms.permsReads });
      } else if (s.op === "queryRole") {
        const role = perms.roleOf(s.login, t0);
        if (perms.docExists && (lastAt == null || t0 - lastAt >= 300_000) && perms.dirList.length) lastAt = t0;
        observe(`step:${i}`, { op: "queryRole", role, permsReads: perms.permsReads });
      } else if (s.op === "forget") {
        perms.forget();
        observe("reach", "cache-forgotten");
        observe(`step:${i}`, { op: "forget" });
      } else {
        observe("reach", "copy-from-before-ignored");
        observe(`step:${i}`, { op: "keptBefore" });
      }
    }
  },
};

const passOp = (
  method: "GET" | "HEAD" | "POST" | "PUT",
  pathname: "/doc/index.html" | "/api/doc" | "/doc/sub/a.css" = "/doc/index.html",
  upgrade = false
): PermHistory[number] => ({ op: "authorizePass", method, pathname, upgrade });

defineOracle<PermHistory, PermHistory, Observation[]>({
  id: "room.permissions-and-revocation",
  owns: ["document/api/permissions.ts"],
  law: {
    id: "room.permissions-and-revocation",
    statement:
      "Permissions enforces timestamp-ordered cache updates, checked-file route/method/upgrade restrictions (GET/HEAD on /doc/* without upgrade, stripping x-erga-who and x-erga-access), forged x-erga-access stripping, 401/403/404 auth, stale background refresh, owner lookup, and forget reload.",
    authority: "document/api/permissions.ts",
  },
  arbitrary: Arbitrary.schema(PermHistorySchema),
  states: [
    "stale-push-ignored",
    "pass-allowed",
    "pass-denied-route",
    "forged-access-stripped",
    "auth-401",
    "auth-403",
    "auth-404",
    "stale-cache-refreshed",
    "cache-forgotten",
    "copy-from-before-ignored",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "checked-routes-and-permission-updates",
        enters: ["stale-push-ignored", "pass-allowed", "pass-denied-route", "cache-forgotten"],
        build: () => [
          passOp("POST"),
          passOp("GET", "/api/doc"),
          passOp("GET", "/doc/index.html", true),
          {
            op: "setPermissions",
            list: [
              { login: "ada", role: "owner" },
              { login: "bo", role: "viewer" },
            ],
            atOffset: 5_000,
          },
          {
            op: "setPermissions",
            list: [
              { login: "ada", role: "owner" },
              { login: "bo", role: "editor" },
            ],
            atOffset: 5_000,
          },
          { op: "queryRole", login: "bo" },
          passOp("GET"),
          passOp("HEAD"),
          { op: "setPermissions", list: [{ login: "ada", role: "owner" }], atOffset: -5_000 },
          { op: "setPermissions", list: [{ login: "ada", role: "owner" }], atOffset: 20_000 },
          { op: "forget" },
          { op: "queryOwner" },
        ],
      },
      {
        name: "auth-codes-forged-header-and-stale-refresh",
        enters: ["auth-401", "auth-403", "auth-404", "forged-access-stripped", "stale-cache-refreshed"],
        build: () => [
          {
            op: "setPermissions",
            list: [
              { login: "ada", role: "owner" },
              { login: "bo", role: "viewer" },
            ],
            atOffset: -500_000,
          },
          { op: "authorizeUser", login: "none", forgedAccess: "edit" },
          { op: "authorizeUser", login: "badJson", forgedAccess: "edit" },
          {
            op: "setDirList",
            list: [
              { login: "ada", role: "owner" },
              { login: "bo", role: "editor" },
            ],
          },
          { op: "authorizeUser", login: "bo", forgedAccess: "edit" },
          { op: "authorizeUser", login: "stranger", forgedAccess: "edit" },
          { op: "toggleDoc", exists: false },
          { op: "authorizeUser", login: "ada", forgedAccess: "none" },
          { op: "queryOwner" },
          { op: "queryRole", login: "ada" },
        ],
      },
      {
        // Each role goes through with whether its person may comment: all but the viewer, whatever the browser claimed.
        name: "each-role-is-told-whether-it-may-comment",
        enters: ["forged-access-stripped"],
        build: () => [
          {
            op: "setPermissions",
            list: [
              { login: "ada", role: "owner" },
              { login: "bo", role: "editor" },
              { login: "cal", role: "commenter" },
            ],
            atOffset: 5_000,
          },
          { op: "authorizeUser", login: "ada", forgedAccess: "none" },
          { op: "authorizeUser", login: "bo", forgedAccess: "none" },
          { op: "authorizeUser", login: "cal", forgedAccess: "none" },
          {
            op: "setPermissions",
            list: [
              { login: "ada", role: "owner" },
              { login: "cal", role: "viewer" },
            ],
            atOffset: 20_000,
          },
          { op: "authorizeUser", login: "cal", forgedAccess: "edit" },
        ],
      },
      {
        // The database has no share with everyone (migration 0010 deleted it, and told no host): the host's copy from
        // before, which has it, gives Cal nothing, at the first request and after.
        name: "a-copy-from-before-the-migration-gives-nobody-a-role",
        enters: ["copy-from-before-ignored", "auth-403"],
        build: () => [
          {
            op: "keptBefore",
            list: [
              { login: "ada", role: "owner" },
              { login: "*", role: "editor" },
            ],
          },
          { op: "queryRole", login: "cal" },
          { op: "authorizeUser", login: "cal", forgedAccess: "none" },
          { op: "queryRole", login: "ada" },
          { op: "forget" },
          { op: "authorizeUser", login: "cal", forgedAccess: "none" },
        ],
      },
    ],
  },
  targets: [realPermTarget, toyPermTarget],
  model: (plan) => runSyncModel(toyPermTarget, plan),
  check: (_plan, trace, expected) =>
    differs("room.permissions-and-revocation", "trace", publicTrace(trace), expected, "permissions trace differs from toy") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-non-doc-pass-accepted",
      law: "room.permissions-and-revocation",
      history: "checked-routes-and-permission-updates",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "step:0" ? { ...o, value: { op: "authorizePass", status: 200, whoStripped: true, accessStripped: true } } : o
        ),
    },
    {
      name: "catches-a-commenter-not-told-they-may-comment",
      law: "room.permissions-and-revocation",
      history: "each-role-is-told-whether-it-may-comment",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "step:3" ? { ...o, value: { ...(o.value as object), comments: false } } : o)),
    },
    {
      // The copy from before the migration has the share with everyone: Cal is no editor by it.
      name: "catches-a-role-by-the-copy-from-before-the-migration",
      law: "room.permissions-and-revocation",
      history: "a-copy-from-before-the-migration-gives-nobody-a-role",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "step:1" ? { ...o, value: { ...(o.value as object), role: "editor" } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 2. Upload Waits state machine (`document/api/waits.ts`)
// ============================================================================

const WAIT_PATHS = ["a.png", "b.pdf", "__proto__", "dir/c.bin"] as const;
const WAIT_HASHES = ["a".repeat(64), "b".repeat(64)] as const;
const WAIT_ORIGINS = ["https://a.example.com", "https://b.example.com"] as const;

const WaitStepSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("write"),
    path: Schema.Literals(WAIT_PATHS),
    hash: Schema.Literals(WAIT_HASHES),
    size: Schema.Literals([10, 500]),
    origin: Schema.Literals(WAIT_ORIGINS),
    via: Schema.NullOr(Schema.Literal("their agent")),
    dt: Schema.Literals([0, 60_000, 900_000]),
  }),
  Schema.Struct({
    op: Schema.Literal("bytes"),
    hash: Schema.Literals(WAIT_HASHES),
    origin: Schema.Literals(WAIT_ORIGINS),
    dt: Schema.Literals([0, 60_000, 900_000]),
  }),
  Schema.Struct({
    op: Schema.Literal("remove"),
    path: Schema.Literals(WAIT_PATHS),
    dt: Schema.Literals([0, 60_000]),
  }),
  Schema.Struct({
    op: Schema.Literal("query"),
    hash: Schema.Literals(WAIT_HASHES),
    origin: Schema.Literals(WAIT_ORIGINS),
    dt: Schema.Literals([0, 900_000]),
  }),
]);
const WaitHistorySchema = Schema.Array(WaitStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16));
type WaitHistory = typeof WaitHistorySchema.Type;

function driveWaits(
  stepFn: typeof waitStep,
  pendingFn: typeof pendingOf,
  waitingFn: typeof waitingFor,
  plan: WaitHistory,
  observe: (c: string, v: unknown) => void
): void {
  let waits: Waits = Object.create(null);
  let now = 10_000;
  const norm = (w: Waits) =>
    Object.entries(w)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, v]) => [p, v.hash.slice(0, 4), v.size, v.origin, v.until, v.who.via ?? null]);
  for (let i = 0; i < plan.length; i++) {
    const s = plan[i]!;
    now += s.dt;
    if (s.op === "write") {
      const by: Writer = { who: s.via ? { login: "ada", via: s.via } : { login: "ada" }, name: "Ada", origin: s.origin };
      const filesObj: Record<string, { hash: string; size: number }> = Object.create(null);
      filesObj[s.path] = { hash: s.hash, size: s.size };
      const r = stepFn(waits, { on: "write", files: filesObj, by, now });
      waits = r.waits;
      if (s.path === "__proto__" && Object.hasOwn(waits, "__proto__")) observe("reach", "proto-key-preserved");
      observe(`step:${i}`, { op: "write", waits: norm(waits), hasOwnPath: Object.hasOwn(waits, s.path) });
    } else if (s.op === "bytes") {
      const r = stepFn(waits, { on: "bytes", hash: s.hash, origin: s.origin, now });
      waits = r.waits;
      if (r.put.length > 0) observe("reach", "bytes-matched");
      observe(`step:${i}`, { op: "bytes", put: r.put.map(([p]) => p).sort(), waits: norm(waits) });
    } else if (s.op === "remove") {
      const had = Object.hasOwn(waits, s.path);
      waits = stepFn(waits, { on: "remove", path: s.path, now }).waits;
      if (had && !Object.hasOwn(waits, s.path)) observe("reach", "wait-removed");
      observe(`step:${i}`, { op: "remove", waits: norm(waits) });
    } else {
      const found = waitingFn(waits, s.hash, s.origin, now);
      const pending = pendingFn(waits, now, (h) => (h === WAIT_HASHES[0] ? 4 : undefined));
      if (Object.keys(waits).length > 0 && Object.keys(pending.files).length === 0) observe("reach", "expired-hidden");
      observe(`step:${i}`, {
        op: "query",
        type: pending.type,
        found: found.map(([p]) => p).sort(),
        pending: Object.entries(pending.files).sort(([a], [b]) => a.localeCompare(b)),
      });
    }
  }
}

const realWaitsTarget: OracleTarget<WaitHistory> = {
  name: "real",
  kind: "real",
  drive: (p, o) => driveWaits(waitStep, pendingOf, waitingFor, p, o),
};
const toyWaitsTarget: OracleTarget<WaitHistory> = {
  name: "toy",
  kind: "toy",
  drive: (p, o) => driveWaits(toyWaitsStep, toyPendingOf, toyWaitingFor, p, o),
};

defineOracle<WaitHistory, WaitHistory, Observation[]>({
  id: "room.uploads-waits",
  owns: ["document/api/waits.ts"],
  law: {
    id: "room.uploads-waits",
    statement:
      "waits.step, pendingOf, and waitingFor preserve own keys including '__proto__', isolate origins, expire waits strictly at until <= now (15m), and resolve matching bytes.",
    authority: "document/api/waits.ts",
  },
  arbitrary: Arbitrary.schema(WaitHistorySchema),
  states: ["proto-key-preserved", "bytes-matched", "wait-removed", "expired-hidden"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "proto-origin-expiry-and-remove",
        enters: ["proto-key-preserved", "bytes-matched", "wait-removed", "expired-hidden"],
        build: () => [
          { op: "write", path: "__proto__", hash: WAIT_HASHES[0], size: 10, origin: WAIT_ORIGINS[0], via: "their agent", dt: 0 },
          { op: "write", path: "a.png", hash: WAIT_HASHES[0], size: 10, origin: WAIT_ORIGINS[0], via: null, dt: 0 },
          { op: "bytes", hash: WAIT_HASHES[0], origin: WAIT_ORIGINS[1], dt: 0 },
          { op: "bytes", hash: WAIT_HASHES[0], origin: WAIT_ORIGINS[0], dt: 0 },
          { op: "write", path: "b.pdf", hash: WAIT_HASHES[1], size: 500, origin: WAIT_ORIGINS[0], via: null, dt: 0 },
          { op: "remove", path: "b.pdf", dt: 0 },
          { op: "write", path: "dir/c.bin", hash: WAIT_HASHES[1], size: 500, origin: WAIT_ORIGINS[0], via: null, dt: 0 },
          { op: "query", hash: WAIT_HASHES[1], origin: WAIT_ORIGINS[0], dt: 900_000 },
        ],
      },
    ],
  },
  targets: [realWaitsTarget, toyWaitsTarget],
  model: (plan) => runSyncModel(toyWaitsTarget, plan),
  check: (_p, trace, expected) =>
    differs("room.uploads-waits", "trace", publicTrace(trace), expected, "waits trace differs from toy") ?? pass,
  differential: { against: ["real", "toy"], project: publicTrace },
  calibrations: [
    {
      name: "catches-dropped-proto-key",
      law: "room.uploads-waits",
      history: "proto-origin-expiry-and-remove",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "step:0" ? { ...o, value: { ...(o.value as object), hasOwnPath: false } } : o)),
    },
  ],
  determinism: true,
});
