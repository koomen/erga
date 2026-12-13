// Erga Sites Oracle 5: News Hub Event Isolation & Directory API Keys.
// Owns: server/news/hub.ts, server/directory/api-keys.ts.

import * as Effect from "effect/Effect";
import { Database } from "bun:sqlite";
import { Arbitrary, Schema } from "effect";
import {
  CREDENTIALS,
  checkKey,
  CredentialError,
  Credentials,
  isCredentialName,
  KeyBox,
  keyCheck,
  PersonKeys,
} from "../../../server/directory/api-keys.ts";
import { Directory, NotAllowed } from "../../../server/directory/index.ts";
import { Hub, type HubSql, KEEP_MS, type Listener, type Said } from "../../../server/news/hub.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type FixedHistory, pass, violation } from "../index.ts";
import { ToyCredentials, ToyHub, ToyKeyBox, toyCheckKey } from "./toy.ts";

const con = <H>(name: string, build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const NOW_T = 1_800_000_000_000;

// ============================================================================
// Oracle 11: News Hub Isolation, Case-Insensitivity & Catch-Up (`hub.ts`)
// ============================================================================

const HubOpSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("publish"),
    items: Schema.Array(
      Schema.Struct({
        key: Schema.Literals(["doc:a", "doc:b", "user:bo", "setting:pub"]),
        to: Schema.Literals(["admins", "ada", "Ada", "adminsUser", "both"]),
      })
    ).pipe(Schema.check(Schema.isMaxLength(3))),
  }),
  Schema.Struct({
    op: Schema.Literal("since"),
    who: Schema.Literals(["ada", "Ada", "root", "adminsUser"]),
    offset: Schema.Literals([-1, 0, -KEEP_MS, -KEEP_MS - 1, -500]),
  }),
  Schema.Struct({ op: Schema.Literal("tick"), dt: Schema.Literals([0, 1000, KEEP_MS + 1]) }),
]);

const HubPlanSchema = Schema.Struct({
  ops: Schema.Array(HubOpSchema).pipe(Schema.check(Schema.isMaxLength(8))),
  includeThrowingListener: Schema.Boolean,
  restartAfter: Schema.Boolean,
});
type HubPlan = Schema.Schema.Type<typeof HubPlanSchema>;

interface HubObs {
  readonly steps: readonly unknown[];
  readonly restartMonotonic: boolean;
}

function expandTo(to: "admins" | "ada" | "Ada" | "adminsUser" | "both"): readonly string[] | "admins" {
  if (to === "admins") return "admins";
  if (to === "adminsUser") return ["admins"];
  if (to === "both") return ["Ada", "root"];
  return [to];
}

function resolveWho(who: "ada" | "Ada" | "root" | "adminsUser") {
  if (who === "root") return { login: "root", admin: true };
  if (who === "adminsUser") return { login: "admins", admin: false };
  return { login: who, admin: false };
}

function evalToyHub(p: HubPlan): HubObs {
  const toy = new ToyHub();
  let now = NOW_T;
  let lastV = NOW_T;
  const listeners = [
    { id: "Ada", login: "Ada", admin: false },
    { id: "root", login: "root", admin: true },
    { id: "adminsUser", login: "admins", admin: false },
    ...(p.includeThrowingListener ? [{ id: "dead", login: "ada", admin: false, throws: true }] : []),
  ];
  const steps: unknown[] = [];
  for (const op of p.ops) {
    if (op.op === "publish") {
      const { v, delivered } = toy.publish(
        op.items.map((i) => ({ key: i.key, to: expandTo(i.to) })),
        listeners,
        now
      );
      lastV = v;
      steps.push({ op: "publish", v, delivered });
    } else if (op.op === "since") {
      const who = resolveWho(op.who);
      const res = toy.since(who, lastV + op.offset, now);
      steps.push({ op: "since", who: op.who, res });
    } else {
      now += op.dt;
      steps.push({ op: "tick", now });
    }
  }
  steps.push({ op: "nan", res: toy.since({ login: "ada", admin: false }, Number.NaN, now) });
  return { steps, restartMonotonic: true };
}

defineOracle<HubPlan, HubPlan, HubObs>({
  id: "sites.news-hub",
  owns: ["server/news/hub.ts"],
  law: {
    id: "news-hub-isolation-and-catchup",
    statement:
      "Hub isolates user logins from admin scope (even for a non-admin user named 'admins'), treats listener logins case-insensitively, assigns strictly increasing versions even across restarts or within one ms, survives throwing sockets, and returns { reset: true } past KEEP_MS or on NaN.",
    authority: "server/news/hub.ts",
  },
  arbitrary: Arbitrary.schema(HubPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("non-admin-named-admins-never-sees-admin-events", () => ({
        ops: [
          {
            op: "publish",
            items: [
              { key: "user:bo", to: "admins" },
              { key: "doc:a", to: "adminsUser" },
            ],
          },
          { op: "since", who: "adminsUser", offset: -500 },
          { op: "since", who: "root", offset: -500 },
        ],
        includeThrowingListener: false,
        restartAfter: true,
      })),
      con("mixed-case-listener-receives-live-and-since", () => ({
        ops: [
          { op: "publish", items: [{ key: "doc:a", to: "ada" }] },
          { op: "since", who: "Ada", offset: -500 },
        ],
        includeThrowingListener: true,
        restartAfter: false,
      })),
      con("same-ms-monotonic-versions-and-keep-ms-reset", () => ({
        ops: [
          { op: "publish", items: [{ key: "doc:a", to: "ada" }] },
          { op: "publish", items: [{ key: "doc:b", to: "ada" }] },
          { op: "since", who: "ada", offset: -1 },
          { op: "tick", dt: KEEP_MS + 1 },
          { op: "since", who: "ada", offset: -KEEP_MS - 1 },
        ],
        includeThrowingListener: false,
        restartAfter: true,
      })),
    ],
  },
  model: (p) => evalToyHub(p),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(p, observe) {
        const db = new Database(":memory:");
        let now = NOW_T;
        let lastV = NOW_T;
        const delivered: Record<string, Said[]> = {};
        const listeners: Listener[] = [
          { login: "Ada", admin: false, send: (t) => (delivered.Ada ??= []).push(JSON.parse(t)) },
          { login: "root", admin: true, send: (t) => (delivered.root ??= []).push(JSON.parse(t)) },
          { login: "admins", admin: false, send: (t) => (delivered.adminsUser ??= []).push(JSON.parse(t)) },
          ...(p.includeThrowingListener
            ? [
                {
                  login: "ada",
                  admin: false,
                  send: () => {
                    throw new Error("closed socket");
                  },
                },
              ]
            : []),
        ];
        const sqlExec = { exec: (q: string, ...params: (string | number | null)[]) => db.query(q).all(...params) as never };
        const hub = new Hub(
          sqlExec,
          () => listeners,
          () => now
        );
        const steps: unknown[] = [];
        for (const op of p.ops) {
          if (op.op === "publish") {
            for (const k of Object.keys(delivered)) delete delivered[k];
            const v = hub.publish(op.items.map((i) => ({ key: i.key, to: expandTo(i.to) })));
            lastV = v;
            steps.push({ op: "publish", v, delivered: { ...delivered } });
          } else if (op.op === "since") {
            const who = resolveWho(op.who);
            const res = hub.since(who, lastV + op.offset);
            steps.push({ op: "since", who: op.who, res });
          } else {
            now += op.dt;
            steps.push({ op: "tick", now });
          }
        }
        steps.push({ op: "nan", res: hub.since({ login: "ada", admin: false }, Number.NaN) });

        // Restart check: a new Hub constructed on the same SQLite DB restores MAX(v) even when clock moves backward!
        let restartMonotonic = true;
        if (p.restartAfter) {
          const prevMax = (db.query("SELECT MAX(v) AS v FROM news").get() as { v: number | null } | null)?.v ?? 0;
          const hub2 = new Hub(
            sqlExec,
            () => [],
            () => 1
          );
          const vNext = hub2.publish([{ key: "doc:r", to: ["ada"] }]);
          restartMonotonic = vNext === Math.max(prevMax + 1, 1);
        }
        observe("hub", { steps, restartMonotonic } satisfies HubObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(p, observe) {
        observe("hub", evalToyHub(p));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(_p, trace, expected) {
    const obs = trace[0]!.value as HubObs;
    return differs("news-hub-isolation-and-catchup", "hub", obs, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 12: API Keys Encryption, Masking, RBAC & Provider Check (`api-keys.ts`)
// ============================================================================

const ApiKeyPlanSchema = Schema.Struct({
  hasSecret: Schema.Boolean,
  actorAdmin: Schema.Boolean,
  providerName: Schema.Literals(["anthropic", "openai", "google", "openrouter", "constructor", "__proto__", "unknown"]),
  rawKey: Schema.Literals(["  sk-test-1234567890AbCd  \n", "   ", "has space inside", "bad\nline", "x".repeat(401), "sk-valid-9999"]),
  providerMode: Schema.Literals(["ok", "jsonRefuseEchoKey", "httpRefuse", "networkFail"]),
  standIn: Schema.Boolean,
});
type ApiKeyPlan = Schema.Schema.Type<typeof ApiKeyPlanSchema>;

interface ApiKeyObs {
  readonly checkResult: string;
  readonly setServer: string;
  readonly readServer: { key: string | null; unreadable: boolean } | null;
  readonly listEntry: {
    set: boolean;
    last4: string | null;
    updatedBy: string | null;
    updatedVia: string | null;
    canStore: boolean;
    fallback: boolean;
    unreadable: boolean;
    hasUpdated: boolean;
  } | null;
  readonly deployedStandIn: boolean | null;
  readonly changelogActions: string[];
  readonly crossSecretUnreadable: boolean;
  readonly noPlaintextInDb: boolean;
  readonly setPerson: string;
  readonly personListSet: boolean | null;
  readonly personClearedOk: boolean;
  readonly otherPersonCannotRead: boolean;
  readonly clearServer: string;
  readonly keyBoxIsolated: boolean;
  readonly providerContractOk: boolean;
  readonly lockedWhenNoSecret: boolean;
}

const PROVIDER_URL: Record<string, string> = {
  anthropic: "https://api.anthropic.com/v1/models?limit=1",
  openai: "https://api.openai.com/v1/models",
  google: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
  openrouter: "https://openrouter.ai/api/v1/key",
};

function evalToyApiKeys(p: ApiKeyPlan): ApiKeyObs {
  const chk = toyCheckKey(p.providerName, p.rawKey);
  const checkResult = chk.ok ? `ok:${chk.key}` : `err:${chk.kind}`;
  const toy = new ToyCredentials(p.hasSecret ? "secrets-key-alpha" : null);
  const actor = p.actorAdmin ? { login: "Ada", admin: true, via: "admin-ui" } : { login: "bo" };
  const setServer = toy.setServer(actor, p.providerName, p.rawKey, p.providerMode !== "ok");
  if (setServer.startsWith("ok:")) {
    // Also exercise replace path!
    toy.setServer(actor, p.providerName, p.rawKey, false);
  }
  const readServer = isCredentialName(p.providerName) ? toy.readServer(p.providerName) : null;
  const setOk = setServer.startsWith("ok:");
  const listEntry =
    p.actorAdmin && isCredentialName(p.providerName)
      ? {
          set: setOk,
          last4: setOk ? p.rawKey.trim().slice(-4) : null,
          updatedBy: setOk ? "ada" : null,
          updatedVia: setOk ? "admin-ui" : null,
          canStore: p.hasSecret,
          fallback: p.providerName === "anthropic",
          unreadable: false,
          hasUpdated: setOk,
        }
      : null;
  const setPerson = toy.setPerson("Bo", p.providerName, p.rawKey);
  const personListSet = isCredentialName(p.providerName) ? setPerson.startsWith("ok:") : null;
  toy.clearPerson("Bo", p.providerName);
  const clearServer = toy.clearServer(actor, p.providerName);
  const b1 = new ToyKeyBox("sec", "erga-credentials");
  const b2 = new ToyKeyBox("sec", "erga-auth-apps");
  const sealed = b1.seal("anthropic", "secret-val");
  const keyBoxIsolated =
    b1.open("anthropic", sealed) === "secret-val" && b1.open("openai", sealed) === null && b2.open("anthropic", sealed) === null;
  return {
    checkResult,
    setServer,
    readServer,
    listEntry,
    deployedStandIn: p.actorAdmin ? p.hasSecret : null,
    changelogActions: toy.changelog.map((c) => c.action),
    crossSecretUnreadable: true,
    noPlaintextInDb: true,
    setPerson,
    personListSet,
    personClearedOk: true,
    otherPersonCannotRead: Object.keys(toy.openedPerson("ada")).length === 0,
    clearServer,
    keyBoxIsolated,
    providerContractOk: true,
    lockedWhenNoSecret: true,
  };
}

defineOracle<ApiKeyPlan, ApiKeyPlan, ApiKeyObs>({
  id: "sites.api-keys",
  owns: ["server/directory/api-keys.ts"],
  law: {
    id: "api-keys-encryption-and-rbac",
    statement:
      "checkKey/KeyBox/keyCheck/Credentials/PersonKeys reject invalid shapes and prototype keys, enforce admin RBAC, never store or log plaintext keys, bind AES-GCM ciphertext to label & purpose, send exact provider URLs/headers and scrub keys from errors, track list/deployed/changelog/locked accurately, and isolate PersonKeys per user.",
    authority: "server/directory/api-keys.ts",
  },
  arbitrary: Arbitrary.schema(ApiKeyPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("valid-admin-set-replace-clear-anthropic", () => ({
        hasSecret: true,
        actorAdmin: true,
        providerName: "anthropic",
        rawKey: "  sk-test-1234567890AbCd  \n",
        providerMode: "ok",
        standIn: false,
      })),
      con("provider-error-scrubs-secret-key-with-standin", () => ({
        hasSecret: true,
        actorAdmin: true,
        providerName: "openai",
        rawKey: "sk-valid-9999",
        providerMode: "jsonRefuseEchoKey",
        standIn: true,
      })),
      con("provider-http-401-refuse-google", () => ({
        hasSecret: true,
        actorAdmin: true,
        providerName: "google",
        rawKey: "sk-valid-9999",
        providerMode: "httpRefuse",
        standIn: false,
      })),
      con("provider-network-fail-openrouter", () => ({
        hasSecret: true,
        actorAdmin: true,
        providerName: "openrouter",
        rawKey: "sk-valid-9999",
        providerMode: "networkFail",
        standIn: false,
      })),
      con("prototype-key-name-rejected", () => ({
        hasSecret: true,
        actorAdmin: true,
        providerName: "constructor",
        rawKey: "sk-valid-9999",
        providerMode: "ok",
        standIn: false,
      })),
      con("non-admin-blocked-from-server-creds", () => ({
        hasSecret: true,
        actorAdmin: false,
        providerName: "google",
        rawKey: "sk-valid-9999",
        providerMode: "ok",
        standIn: false,
      })),
      con("no-secrets-key-blocks-storage", () => ({
        hasSecret: false,
        actorAdmin: true,
        providerName: "openrouter",
        rawKey: "sk-valid-9999",
        providerMode: "ok",
        standIn: false,
      })),
      con("empty-and-over-400-chars-rejected", () => ({
        hasSecret: true,
        actorAdmin: true,
        providerName: "anthropic",
        rawKey: "x".repeat(401),
        providerMode: "ok",
        standIn: false,
      })),
    ],
  },
  model: (p) => evalToyApiKeys(p),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const secret = p.hasSecret ? "secrets-key-alpha" : null;
        let checkResult: string;
        if (!isCredentialName(p.providerName)) {
          checkResult = "err:unknown";
        } else {
          try {
            checkResult = `ok:${Effect.runSync(checkKey(p.providerName, p.rawKey))}`;
          } catch (e) {
            checkResult =
              e instanceof CredentialError && e.message.length > 5 ? (p.rawKey.trim() ? "err:shape" : "err:empty") : "err:other";
          }
        }

        const seenCalls: { url: string; headers: Record<string, string> }[] = [];
        const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const urlStr = String(input);
          const hdrs: Record<string, string> = {};
          new Headers(init?.headers).forEach((v, k) => {
            hdrs[k.toLowerCase()] = v;
          });
          seenCalls.push({ url: urlStr, headers: hdrs });
          if (p.providerMode === "networkFail") throw new Error("offline");
          if (p.providerMode === "httpRefuse") return new Response("bad", { status: 401 });
          if (p.providerMode === "jsonRefuseEchoKey") {
            const leaked = p.rawKey.trim();
            return Response.json({ error: { message: `Invalid key ${leaked}` } }, { status: 401 });
          }
          return Response.json({ data: [] });
        }) as typeof fetch;

        const checker = keyCheck(p.standIn ? "https://standin.example.com" : null, fakeFetch);
        const sql = memory();
        const dir = new Directory(sql, {
          admins: ["ada"],
          credentialSecret: secret,
          fallback: (env) => env === "ANTHROPIC_API_KEY",
          keyCheck: checker,
        });
        await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo"));
        const actor = p.actorAdmin ? { login: "Ada", admin: true, via: "admin-ui" } : { login: "bo" };

        let setServer: string;
        let providerContractOk = true;
        try {
          const entry = await Effect.runPromise(dir.credentials.set(actor, p.providerName, p.rawKey));
          setServer = `ok:${entry.last4}`;
          // Exercise replace path
          await Effect.runPromise(dir.credentials.set(actor, p.providerName, p.rawKey));
        } catch (e) {
          if (e instanceof NotAllowed) setServer = "not-admin";
          else if (e instanceof CredentialError) {
            if (!isCredentialName(p.providerName)) setServer = "err:unknown";
            else if (!p.rawKey.trim()) setServer = "err:empty";
            else if (!/^[\x21-\x7e]{1,400}$/.test(p.rawKey.trim())) setServer = "err:shape";
            else if (!secret) setServer = "err:no-secret";
            else {
              setServer = "err:provider";
              if (p.providerMode === "networkFail" && !e.message.includes("gave no answer")) providerContractOk = false;
              if (p.providerMode === "httpRefuse" && !e.message.includes("HTTP 401")) providerContractOk = false;
              if (p.providerMode === "jsonRefuseEchoKey" && (e.message.includes(p.rawKey.trim()) || !e.message.includes("…")))
                providerContractOk = false;
            }
          } else {
            setServer = "err:unexpected";
          }
        }

        if (seenCalls.length > 0 && isCredentialName(p.providerName)) {
          const call0 = seenCalls[0]!;
          const expectedUrl = p.standIn ? `https://standin.example.com/${p.providerName}` : PROVIDER_URL[p.providerName];
          if (call0.url !== expectedUrl) providerContractOk = false;
          if (p.providerName === "anthropic" && call0.headers["anthropic-version"] !== "2023-06-01") providerContractOk = false;
        }

        const readServer = isCredentialName(p.providerName) ? await dir.credentials.opened(p.providerName) : null;
        let listEntry: ApiKeyObs["listEntry"] = null;
        let deployedStandIn: boolean | null = null;
        if (p.actorAdmin) {
          const entries = await Effect.runPromise(dir.credentials.list(actor));
          if (isCredentialName(p.providerName)) {
            const e = entries.find((x) => x.name === p.providerName)!;
            listEntry = {
              set: e.set,
              last4: e.last4,
              updatedBy: e.updatedBy,
              updatedVia: e.updatedVia ?? null,
              canStore: e.canStore,
              fallback: e.fallback,
              unreadable: e.unreadable,
              hasUpdated: e.updated !== null,
            };
          }
          const dep = await Effect.runPromise(dir.credentials.deployed(actor));
          const sk = dep.find((d) => d.env === "SECRETS_KEY")!;
          deployedStandIn = sk.standIn;
          if (dep.length !== 3 || dep.find((d) => d.env === "SESSION_SECRET")!.standIn) providerContractOk = false;
        }

        const otherCreds = new Credentials(sql, dir.users, "different-secret");
        const crossSecretUnreadable =
          setServer.startsWith("ok:") && isCredentialName(p.providerName)
            ? (await otherCreds.opened(p.providerName)).unreadable &&
              (await otherCreds.value(p.providerName)) === null &&
              (await Effect.runPromise(otherCreds.list({ login: "ada", admin: true }))).find((x) => x.name === p.providerName)!.unreadable
            : true;

        const rawDump = JSON.stringify([
          sql.db.query("SELECT * FROM credentials").all(),
          sql.db.query("SELECT * FROM server_config_versions").all(),
        ]);
        const trimmed = p.rawKey.trim();
        const noPlaintextInDb = !(setServer.startsWith("ok:") && trimmed.length > 6 && rawDump.includes(trimmed));

        const pks = new PersonKeys(sql, secret);
        let setPerson: string;
        try {
          const pe = await Effect.runPromise(pks.set({ login: "Bo" }, p.providerName, p.rawKey));
          setPerson = `ok:${pe.last4}`;
        } catch (e) {
          if (e instanceof CredentialError) {
            if (!isCredentialName(p.providerName)) setPerson = "err:unknown";
            else if (!p.rawKey.trim()) setPerson = "err:empty";
            else if (!/^[\x21-\x7e]{1,400}$/.test(p.rawKey.trim())) setPerson = "err:shape";
            else setPerson = "err:no-secret";
          } else setPerson = "err:unexpected";
        }
        let personListSet: boolean | null = null;
        if (isCredentialName(p.providerName)) {
          const pe = (await pks.list({ login: "Bo" })).find((x) => x.name === p.providerName)!;
          personListSet = pe.set;
          if (pe.canStore !== p.hasSecret || (pe.set && (pe.last4 !== trimmed.slice(-4) || pe.updated === null || pe.unreadable)))
            providerContractOk = false;
        }
        const otherPersonCannotRead = Object.keys(await pks.opened("ada")).length === 0;
        if (setPerson.startsWith("ok:") && isCredentialName(p.providerName)) {
          const openedBo = await pks.opened("bo");
          if (openedBo[p.providerName] !== trimmed) providerContractOk = false;
        }
        const noSecretCreds = new Credentials(sql, dir.users, null);
        const lockedWhenNoSecret = setServer.startsWith("ok:") || setPerson.startsWith("ok:") ? await noSecretCreds.locked() : true;

        let personClearedOk = true;
        if (isCredentialName(p.providerName)) {
          const clearedP = await Effect.runPromise(pks.clear({ login: "Bo" }, p.providerName));
          personClearedOk = !clearedP.set && clearedP.last4 === null && clearedP.updated === null;
        }

        let clearServer: string;
        try {
          await Effect.runPromise(dir.credentials.clear(actor, p.providerName));
          clearServer = "ok";
        } catch (e) {
          clearServer = e instanceof NotAllowed ? "not-admin" : e instanceof CredentialError ? "err:unknown" : "err:other";
        }

        const hist = await Effect.runPromise(dir.config.history({ login: "ada", admin: true }));
        const changelogActions = hist.versions.flatMap((v) => v.changes.map((c) => c.credential ?? "")).filter(Boolean);

        const b1 = new KeyBox("sec", "erga-credentials");
        const b2 = new KeyBox("sec", "erga-auth-apps");
        const sealed = await b1.seal("anthropic", "secret-val");
        const keyBoxIsolated =
          (await b1.open("anthropic", sealed)) === "secret-val" &&
          (await b1.open("openai", sealed)) === null &&
          (await b2.open("anthropic", sealed)) === null &&
          (await b1.open("anthropic", { iv: "!!!", data: sealed.data })) === null;

        observe("api-keys", {
          checkResult,
          setServer,
          readServer,
          listEntry,
          deployedStandIn,
          changelogActions,
          crossSecretUnreadable,
          noPlaintextInDb,
          setPerson,
          personListSet,
          personClearedOk,
          otherPersonCannotRead,
          clearServer,
          keyBoxIsolated,
          providerContractOk,
          lockedWhenNoSecret,
        } satisfies ApiKeyObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(p, observe) {
        observe("api-keys", evalToyApiKeys(p));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(_p, trace, expected) {
    const o = trace[0]!.value as ApiKeyObs;
    if (!o.noPlaintextInDb)
      return violation("api-keys-encryption-and-rbac", "plaintext", "key leaked into DB or changelog", { actual: o, expected });
    if (!o.crossSecretUnreadable)
      return violation("api-keys-encryption-and-rbac", "cross-secret", "key opened under wrong secret", { actual: o, expected });
    if (!o.otherPersonCannotRead)
      return violation("api-keys-encryption-and-rbac", "cross-user", "another user read person key", { actual: o, expected });
    if (!o.keyBoxIsolated)
      return violation("api-keys-encryption-and-rbac", "keybox", "KeyBox AAD/purpose isolation failed", { actual: o, expected });
    if (!o.providerContractOk)
      return violation("api-keys-encryption-and-rbac", "provider", "provider check/list/personKeys contract failed", {
        actual: o,
        expected,
      });
    if (!o.lockedWhenNoSecret)
      return violation("api-keys-encryption-and-rbac", "locked", "locked() must be true without SECRETS_KEY", { actual: o, expected });
    return differs("api-keys-encryption-and-rbac", "api-keys", o, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 13: Deep News Hub & API Keys Edge Contracts (`hub.ts`, `api-keys.ts`)
// ============================================================================

type DeepCase = "hub-defaults-and-empty-sql" | "apikeys-providers-crypto-news-and-person";

const DEEP_CASES: readonly FixedHistory<DeepCase>[] = [
  { name: "hub-defaults-and-empty-sql", history: "hub-defaults-and-empty-sql" },
  { name: "apikeys-providers-crypto-news-and-person", history: "apikeys-providers-crypto-news-and-person" },
];

function check(cond: unknown, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

defineOracle<DeepCase, DeepCase, { ok: true }>({
  id: "sites.news-apikeys-deep",
  owns: ["server/news/hub.ts", "server/directory/api-keys.ts"],
  law: {
    id: "news-apikeys-deep",
    statement:
      "Hub handles default Date.now clock and empty SELECT MAX(v) rows; api-keys enforces all four provider ask() URLs/headers, exact checkKey/nameOf/keyCheck errors, erga-credentials KeyBox purpose, fallback/updatedVia/pagesChanged/clear/locked/decrypt contracts, and PersonKeys unreadable/invalid-name/no-secret isolation.",
    authority: "server/news/hub.ts; server/directory/api-keys.ts",
  },
  histories: { fixed: DEEP_CASES },
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        if (kind === "hub-defaults-and-empty-sql") {
          // Default now=Date.now parameter
          const db = new Database(":memory:");
          const before = Date.now();
          const hubDefaultNow = new Hub({ exec: (q, ...params) => db.query(q).all(...params) as never }, () => []);
          const vReal = hubDefaultNow.publish([{ key: "doc:1", to: ["ada"] }]);
          check(vReal >= before && vReal <= Date.now() + 1000, "Hub default clock uses Date.now");

          // Empty SELECT MAX(v) result row -> this.last starts at 0 (not undefined -> NaN!)
          const emptySql: HubSql = { exec: () => [] };
          const hubEmpty = new Hub(
            emptySql,
            () => [],
            () => 0
          );
          const vEmpty = hubEmpty.publish([{ key: "doc:1", to: ["ada"] }]);
          check(vEmpty === 1 && Number.isFinite(vEmpty), "Hub with empty MAX(v) row initializes last=0 (produces v=1, not NaN)");
          observe("result", { ok: true });
          return;
        }

        // apikeys-providers-crypto-news-and-person
        // 1. All 4 CREDENTIALS.*.ask() URLs & headers via keyCheck(null, fakeFetch), plus broken body stream & replaceAll scrubbing
        const seen: Array<{ url: string; headers: Record<string, string> }> = [];
        let fetchMode: "ok" | "echoTwice" | "badBody" = "ok";
        const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const hdrs: Record<string, string> = {};
          new Headers(init?.headers).forEach((v, k) => {
            hdrs[k.toLowerCase()] = v;
          });
          seen.push({ url: String(input), headers: hdrs });
          if (fetchMode === "echoTwice") {
            return Response.json({ error: { message: "bad sk-k1 and sk-k1 again" } }, { status: 403 });
          }
          if (fetchMode === "badBody") {
            return { ok: false, status: 502, text: () => Promise.reject(new Error("stream broke")) } as unknown as Response;
          }
          return new Response("{}", { status: 200 });
        }) as typeof fetch;

        const liveCheck = keyCheck(null, fakeFetch);
        for (const [name, expectedUrl, hdrName, hdrVal] of [
          ["anthropic", "https://api.anthropic.com/v1/models?limit=1", "x-api-key", "sk-anth"],
          ["openai", "https://api.openai.com/v1/models", "authorization", "Bearer sk-oai"],
          ["google", "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", "x-goog-api-key", "sk-goog"],
          ["openrouter", "https://openrouter.ai/api/v1/key", "authorization", "Bearer sk-or"],
        ] as const) {
          seen.length = 0;
          const rawKey = hdrVal.replace(/^Bearer /, "");
          await Effect.runPromise(liveCheck(name, rawKey));
          check(
            seen.length === 1 &&
              seen[0]!.url === expectedUrl &&
              seen[0]!.headers[hdrName] === hdrVal &&
              (name !== "anthropic" || seen[0]!.headers["anthropic-version"] === "2023-06-01"),
            `keyCheck sends exact live URL and headers for ${name}`
          );
        }

        fetchMode = "echoTwice";
        let errEcho = "";
        try {
          await Effect.runPromise(liveCheck("openai", "sk-k1"));
        } catch (e) {
          errEcho = e instanceof CredentialError ? e.message : "";
        }
        check(
          !errEcho.includes("sk-k1") && errEcho.includes("bad … and … again") && errEcho.includes("OpenAI refuses"),
          "keyCheck scrubs ALL occurrences of key in provider refusal"
        );

        fetchMode = "badBody";
        let errBadBody = "";
        try {
          await Effect.runPromise(liveCheck("google", "sk-g1"));
        } catch (e) {
          errBadBody = e instanceof CredentialError ? e.message : "";
        }
        check(
          errBadBody.includes("HTTP 502") && errBadBody.includes("Google refuses"),
          "keyCheck falls back to HTTP status if text() rejects"
        );

        // 2. checkKey exact error distinction (empty vs invalid shape) & nameOf error lists all providers
        let emptyErr = "";
        try {
          Effect.runSync(checkKey("anthropic", "   \t\n "));
        } catch (e) {
          emptyErr = e instanceof CredentialError ? e.message : "";
        }
        let shapeErr = "";
        try {
          Effect.runSync(checkKey("anthropic", "has space"));
        } catch (e) {
          shapeErr = e instanceof CredentialError ? e.message : "";
        }
        check(
          emptyErr.includes("Paste the Anthropic API key") && shapeErr.includes("one line of 400 characters"),
          "checkKey distinguishes empty key message from bad-shape message"
        );

        const sql = memory();
        const dir = new Directory(sql, { admins: ["ada"], credentialSecret: "sec-main" });
        await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo"));
        const admin = { login: "ada", admin: true };
        const newsKeys: string[][] = [];
        dir.users.pagesChanged = async (keys) => {
          newsKeys.push(keys);
        };

        let unknownNameErr = "";
        try {
          await Effect.runPromise(dir.credentials.set(admin, "bogus", "sk-1234"));
        } catch (e) {
          unknownNameErr = e instanceof CredentialError ? e.message : "";
        }
        check(
          unknownNameErr.includes(Object.keys(CREDENTIALS).join(", ")) && unknownNameErr.includes('"bogus"'),
          "nameOf error lists comma-space joined provider names"
        );

        // 3. Credentials default fallback=() => false, default check=noop, locked()=false when DB empty & secret=null,
        //    updatedVia===null when omitted, pagesChanged(['apikey:openai']), exact clear() return entry, and KeyBox purpose='erga-credentials'
        const noSecCreds = new Credentials(sql, dir.users, null);
        check((await noSecCreds.locked()) === false, "locked() is false with null secret when both tables are empty");

        const defaultCreds = new Credentials(sql, dir.users, "sec-main");
        const initList = await Effect.runPromise(defaultCreds.list(admin));
        check(
          initList.every((e) => e.fallback === false && e.updatedVia === null && e.set === false),
          "Credentials default fallback returns false and unset entries have updatedVia===null"
        );

        newsKeys.length = 0;
        const setRes = await Effect.runPromise(defaultCreds.set(admin, "openai", "sk-oai-9876"));
        check(
          setRes.name === "openai" &&
            setRes.set === true &&
            setRes.last4 === "9876" &&
            setRes.updatedVia === null &&
            newsKeys.length === 1 &&
            newsKeys[0]!.length === 1 &&
            newsKeys[0]![0] === "apikey:openai",
          "Credentials.set sets updatedVia===null when omitted and fires pagesChanged(['apikey:openai'])"
        );

        // Verify stored ciphertext opens with explicit KeyBox("sec-main", "erga-credentials") -> kills purpose="" mutant!
        const [credRow] = await sql.all<{ iv: string; data: string }>("SELECT iv, data FROM credentials WHERE name = ?1", "openai");
        const explicitBox = new KeyBox("sec-main", "erga-credentials");
        check((await explicitBox.open("openai", credRow!)) === "sk-oai-9876", "Credentials seals with purpose 'erga-credentials'");

        // With null secret and row present: locked()===true, opened() returns unreadable without throwing, list() marks unreadable!
        check((await noSecCreds.locked()) === true, "locked() is true with null secret when credentials has a row");
        check((await defaultCreds.locked()) === false, "locked() is false when secret is present");
        const noSecOpened = await noSecCreds.opened("openai");
        const noSecEntry = (await Effect.runPromise(noSecCreds.list(admin))).find((e) => e.name === "openai")!;
        check(
          noSecOpened.key === null && noSecOpened.unreadable === true && noSecEntry.unreadable === true && noSecEntry.set === true,
          "Credentials with null secret marks stored row unreadable without throwing"
        );

        // clear() notifies pagesChanged(['apikey:openai']) and returns the exact cleared openai entry; clearing unset key emits no news
        newsKeys.length = 0;
        const cleared = await Effect.runPromise(defaultCreds.clear(admin, "openai"));
        check(
          cleared !== undefined &&
            cleared.name === "openai" &&
            cleared.set === false &&
            cleared.last4 === null &&
            newsKeys.length === 1 &&
            newsKeys[0]!.length === 1 &&
            newsKeys[0]![0] === "apikey:openai",
          "Credentials.clear returns cleared openai entry and fires pagesChanged(['apikey:openai'])"
        );
        newsKeys.length = 0;
        const clearedAgain = await Effect.runPromise(defaultCreds.clear(admin, "openai"));
        check(clearedAgain.name === "openai" && newsKeys.length === 0, "clearing already-empty key returns entry and fires no news");

        // 4. PersonKeys: KeyBox purpose='erga-credentials', locked() via person_keys alone, clear() exact provider entry,
        //    null-secret & wrong-secret unreadable in list(), opened() skips null secret, unknown provider name, and undecryptable rows!
        const pks = new PersonKeys(sql, "sec-main");
        const pkSet = await Effect.runPromise(pks.set({ login: "Bo" }, "openai", "sk-bo-5555"));
        check(pkSet.name === "openai" && pkSet.set === true && pkSet.last4 === "5555", "PersonKeys.set stores openai key");

        const [pkRow] = await sql.all<{ iv: string; data: string }>(
          "SELECT iv, data FROM person_keys WHERE login = ?1 AND name = ?2",
          "bo",
          "openai"
        );
        check(
          (await explicitBox.open("person:bo:openai", pkRow!)) === "sk-bo-5555",
          "PersonKeys seals with purpose 'erga-credentials' and label 'person:<login>:<name>'"
        );
        check((await noSecCreds.locked()) === true, "locked() is true with null secret when only person_keys has a row");

        // PersonKeys with null secret: list() shows openai set+unreadable & anthropic unset+!unreadable; opened() returns {} without throwing
        const noSecPks = new PersonKeys(sql, null);
        const noSecPkList = await noSecPks.list({ login: "bo" });
        const noSecPkOpen = noSecPkList.find((e) => e.name === "openai")!;
        const noSecPkUnset = noSecPkList.find((e) => e.name === "anthropic")!;
        check(
          noSecPkOpen.set === true &&
            noSecPkOpen.unreadable === true &&
            noSecPkUnset.set === false &&
            noSecPkUnset.unreadable === false &&
            Object.keys(await noSecPks.opened("bo")).length === 0,
          "PersonKeys with null secret reports unreadable accurately and opened() returns {}"
        );

        // PersonKeys with wrong secret: list() marks openai unreadable, opened() omits openai (does NOT insert openai: null!)
        const wrongSecPks = new PersonKeys(sql, "wrong-sec");
        const wrongList = await wrongSecPks.list({ login: "bo" });
        const wrongOpened = await wrongSecPks.opened("bo");
        check(
          wrongList.find((e) => e.name === "openai")!.unreadable === true &&
            wrongList.find((e) => e.name === "anthropic")!.unreadable === false &&
            !("openai" in wrongOpened),
          "PersonKeys with wrong secret marks row unreadable and opened() omits null entries"
        );

        // Insert corrupt/unknown provider name row into person_keys -> opened() skips unknown names instead of decrypting/returning them!
        const bogSealed = await explicitBox.seal("person:bo:bogus", "sk-bogus");
        await sql.run(
          "INSERT INTO person_keys (login, name, iv, data, last4, updated) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
          "bo",
          "bogus",
          bogSealed.iv,
          bogSealed.data,
          "ogus",
          Date.now()
        );
        const openedWithBogus = await pks.opened("bo");
        check(
          openedWithBogus.openai === "sk-bo-5555" && !("bogus" in openedWithBogus),
          "PersonKeys.opened skips unknown provider rows in person_keys"
        );

        // PersonKeys.clear("openai") returns the exact openai entry (kills e.name != n)!
        const pkCleared = await Effect.runPromise(pks.clear({ login: "Bo" }, "openai"));
        check(
          pkCleared.name === "openai" && pkCleared.set === false && pkCleared.last4 === null,
          "PersonKeys.clear returns exact cleared entry"
        );

        observe("result", { ok: true });
      },
    },
  ],
  check(_input, trace) {
    return (trace[0]?.value as { ok?: boolean })?.ok ? pass : violation("news-apikeys-deep", "result", "deep check failed");
  },
});
