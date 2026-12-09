// The directory, with the server's users and
// settings, on D1, through D1's API. A batch is one transaction.

import {
  Directory,
  keyCheck,
  LOCAL_DEFAULTS,
  parseDefaults,
  parseDeployed,
  type Param,
  type Permission,
  type Sql,
} from "../server/directory/index.ts";
import { accountLookup, frontSessionHours, Grants, providersOf, renewalOf } from "../server/identity/index.ts";
import { forgetDecisions } from "../server/documents/index.ts";

import type { Env } from "./env";
import { counted, type D1Took, slowQueryLine } from "./timing";
import { documentOf } from "./objects/document-stub";
import { platform, signInOfEnv } from "./platform";

/** Runs one call to D1, logging it if it's slow (slowQueryLine), whether it answers or fails. */
async function watched<R>(sql: string, call: () => Promise<R>, metaOf: (r: R) => D1Took): Promise<R> {
  const started = Date.now();
  let meta: D1Took | undefined;
  try {
    const r = await call();
    meta = metaOf(r);
    return r;
  } finally {
    const line = slowQueryLine(Date.now() - started, sql, meta);
    if (line) console.log(line);
  }
}

/** The database as Sql, each call counted for the request's Server-Timing, and logged when slow. */
export const sqlOn = (db: D1Database): Sql => {
  const statement = (q: string, params: Param[]) => db.prepare(q).bind(...params);
  return {
    all: <T>(q: string, ...params: Param[]) =>
      counted(
        "db",
        async () =>
          (
            await watched(
              q,
              () => statement(q, params).all<T>(),
              (r) => r.meta
            )
          ).results
      ),
    run: (q, ...params) =>
      counted("db", async () => {
        await watched(
          q,
          () => statement(q, params).run(),
          (r) => r.meta
        );
      }),
    batch: (statements) =>
      counted("db", async () => {
        const sql = `batch of ${statements.length}: ${statements.map(([q]) => q.replace(/\s+/g, " ").trim().slice(0, 60)).join("; ")}`;
        await watched(
          sql,
          () => db.batch(statements.map(([q, ...params]) => statement(q, params))),
          (r) => ({
            duration: r.reduce((n, x) => n + x.meta.duration, 0),
            total_attempts: Math.max(1, ...r.map((x) => x.meta.total_attempts ?? 1)),
          })
        );
      }),
  };
};

// One per isolate, so its memory of documents' routes (they never change) lasts across requests.
let directory: { db: D1Database; dir: Directory } | null = null;

/**
 * The bootstrap admins: locally DEV_LOGIN (who's signed in without GitHub, so local development always has an admin).
 * A deployed server has none: its admins are rows in its database.
 */
const adminsOf = (env: Env): string[] => (env.DEV_LOGIN?.trim() ? [env.DEV_LOGIN.trim().toLowerCase()] : []);

/** The directory, on this Worker's database, with the settings the deploy locks (SERVER_CONFIG). */
export function directoryOf(env: Env): Directory {
  if (directory?.db !== env.DB) {
    // Public sharing or open sign-in changed: the views kept no longer hold (server/documents/view.ts).
    const changed = async (key: string) => {
      if (key == "public_sharing" || key == "anyone_sign_in") forgetDecisions();
    };
    // A document's permissions changed: its object keeps a copy, and decides with it (document/life/document.ts, authorize).
    const permissionsChanged = async (id: string, permissions: Permission[]) => {
      forgetDecisions(id);
      if (permissions.length) await documentOf(env, id).setPermissions(permissions.map((p) => ({ login: p.login, role: p.role })));
    };
    // A front's own session is the re-check of a sign-in there: the setting shows its hours, locked.
    const front = frontSessionHours(env.SSO ?? "");
    const dir = new Directory(sqlOn(env.DB), {
      admins: adminsOf(env),
      locked: { ...parseDeployed(env.SERVER_CONFIG), ...(front != null ? { sign_in_recheck_hours: front } : {}) },
      frontSession: front != null,
      // Where the sign-in has an issuer of Erga's own: the silent re-check of a person who is away asks it.
      renewal: ((r) => r && { ...r, secret: secretsKey(env) })(renewalOf(signInOfEnv(env))),
      // Local development: everyone may sign in there (server/identity/accounts.ts, mayJoin), so anyone may get a share.
      ...(env.DEV_LOGIN?.trim() ? { local: true } : {}),
      // The deploy's defaults (an instance's preset: SERVER_DEFAULTS). Locally users share with anyone with the link,
      // and the Document LLM API is on, with every model (a server starts with all of these off, and no model).
      defaults: {
        ...parseDefaults(env.SERVER_DEFAULTS),
        ...(env.DEV_LOGIN?.trim() ? LOCAL_DEFAULTS : {}),
      },
      // The providers an admin adds a person by here (the sign-in mode's), and an account added by its login: its id,
      // from the provider (locally, the pretend GitHub's), asked as the sign-in app in use (the page's, else the deploy's).
      providers: providersOf(signInOfEnv(env)),
      lookup: accountLookup(() => platform(env)),
      changed,
      permissionsChanged,
      // An open page's rows follow every change (server/news/).
      news: async (news) => {
        await env.NEWS?.getByName("news").publish(news);
      },
      credentialSecret: secretsKey(env),
      fallback: (name) => !!String((env as unknown as Record<string, unknown>)[name] ?? "").trim(),
      // A new API key is checked with its provider; locally (the tests), with the dev server's stand-in for the four.
      keyCheck: keyCheck(env.DEV_LOGIN?.trim() && env.ERGA_DEV_ORIGIN ? `${env.ERGA_DEV_ORIGIN}/__providers` : null),
    });
    directory = { db: env.DB, dir };
  }
  return directory.dir;
}

/**
 * What encrypts the API keys and sign-in secrets admins enter, each with a key of its
 * own derived from it: SECRETS_KEY, or locally the session secret.
 */
export function secretsKey(env: Env): string | null {
  if (env.SECRETS_KEY?.trim()) return env.SECRETS_KEY.trim();
  return env.ERGA_LINK_SECRET && env.DEV_LOGIN ? `local:${env.SESSION_SECRET}` : null;
}

/** The agents' grants, on the same database: revoking a grant evicts its live bridge and room sockets right away. */
export const grantsOf = (env: Env): Grants =>
  new Grants(sqlOn(env.DB), directoryOf(env), {
    revoked: async (login, id) => {
      const who = login.toLowerCase();
      await env.AGENTS?.getByName(who).evict(who, id);
    },
  });
