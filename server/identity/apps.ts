// The OAuth mode's apps (mode.ts): a server's OAuth app at each provider
// (providers.ts), as the Sign-in page shows it (/admin/auth,
// server/admin/auth.ts) and the admin agent reads it.
//
// The deploy gives each server its app: the public client ID as a text
// binding (GITHUB_CLIENT_ID), the client secret as a Worker secret
// (GITHUB_CLIENT_SECRET). An admin may also paste a client ID and secret on
// the page, so a server can be fixed without a deploy. Those win over the
// deploy's while they are set; Clear goes back to the deploy's.
//
// Where the page's values are kept, and how:
//
//   - In the server's own Pipeline Durable Object, not in
//     D1: a database that is replaced (a restore, a copy of another
//     server's) would drop its values and bring in the other's. The
//     Durable Object is each server's own.
//   - The secret is encrypted with AES-GCM, a fresh IV each time, under a key
//     derived from SECRETS_KEY (KeyBox of server/directory/api-keys.ts, with a
//     derivation of its own), with the provider and the client ID as the
//     additional data, so it opens only for that app.
//   - Nothing answers the secret to a page or an agent: only whether one is set.
//   - The changelog gets who changed the app and its client ID (public),
//     never the secret.
//
// Lockout: a wrong value could stop everyone, admins too, from signing in.
// So (saveApp):
//
//   1. New values are checked with the provider before they are kept (its
//      entry's check: the client ID must exist and the secret must be right).
//      If they fail, nothing changes.
//   2. If the app in use works, the new values wait ("pending"): sign-in keeps
//      the values that work until an admin signs in with the new ones (Test
//      sign-in, server/identity/sign-in.ts). Only that real sign-in proves the callback URL,
//      which a provider checks during a sign-in only. An admin with another way into
//      their account can explicitly skip that step (settings.ts).
//   3. If the app in use doesn't work (or there is none), there is nothing to
//      lose: the new values are used at once.
//   4. Clear refuses to go back to deploy values that don't work while the
//      page's do, unless told to (force).
//
// Sessions people already have are signed with SESSION_SECRET, not the app,
// so a change here never signs anyone out.
//
// Each server's page sets its own sign-in only, each provider's alike:
// no server sets another's. The way back in, when the page's values stop
// working, is the deploy's (settings.ts, signInApp): sign-in falls back to
// them while they work, so an admin can sign in and fix the page's.
//
// Each provider has its own app, and the same rules.

import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Schema from "effect/Schema";
import type { Act } from "../../shared/attribution.ts";
import { sha256 } from "../../shared/bytes.ts";
import { KeyBox, type NotAllowed, type SignInChange } from "../directory/index.ts";
import { type AppCheck, type AppValues, CALLBACK_PATH, type Provider, PROVIDERS } from "./providers.ts";

/** A value an admin pasted that can't be used; the message says why, for a person or an agent to act on. */
export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", { message: Schema.String }) {
  readonly status = 400;
}

const SECRET = /^[\x21-\x7e]{16,200}$/;

/** Checks and tidies the values as pasted. */
export const checkValues = Effect.fnUntraced(function* (
  input: { clientId?: unknown; secret?: unknown },
  provider: Provider
): Effect.fn.Return<AppValues, AuthError> {
  const clientId = String(input.clientId ?? "").trim(),
    secret = String(input.secret ?? "").trim();
  if (!clientId) return yield* new AuthError({ message: "Paste the app's Client ID." });
  if (!PROVIDERS[provider].clientId.test(clientId))
    return yield* new AuthError({ message: `That isn't ${PROVIDERS[provider].clientIdShape}` });
  if (!secret) return yield* new AuthError({ message: PROVIDERS[provider].noSecret });
  if (!SECRET.test(secret))
    return yield* new AuthError({ message: "That isn't a client secret: it is one line of 16 to 200 characters, with no spaces." });
  return { clientId, secret };
});

// ------------------------------------------------------------ the page's values, kept

/** Where the values are kept: a server's own Durable Object, or a Map in the tests. */
export interface AuthStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

interface Kept {
  clientId: string;
  iv: string;
  data: string;
  updated: number;
  updatedBy: string;
  updatedVia?: string | null;
}

/** A test sign-in with pending values: how it went. */
export interface TestResult {
  at: number;
  ok: boolean;
  by?: string;
  error?: string;
}

interface Record_ {
  active?: Kept;
  pending?: Kept & { test?: TestResult };
}

/** Values set on the page, as an admin sees them: never the secret. */
export interface KeptView {
  clientId: string;
  updated: number;
  updatedBy: string;
  updatedVia?: string | null;
  test?: TestResult;
}

const view = (k: Kept & { test?: TestResult }): KeptView => ({
  clientId: k.clientId,
  updated: k.updated,
  updatedBy: k.updatedBy,
  ...(k.updatedVia ? { updatedVia: k.updatedVia } : {}),
  ...(k.test ? { test: k.test } : {}),
});

export class AuthApps {
  private box: KeyBox | null;

  /** `secret`: SECRETS_KEY (null: this server can't keep values). */
  constructor(
    private storage: AuthStorage,
    secret: string | null
  ) {
    this.box = secret ? new KeyBox(secret, "erga-auth-apps") : null;
  }

  get canStore(): boolean {
    return !!this.box;
  }

  private async record(p: Provider): Promise<Record_> {
    return ((await this.storage.get(`auth:${p}`)) as Record_ | undefined) ?? {};
  }

  private async write(p: Provider, r: Record_): Promise<void> {
    if (r.active || r.pending) await this.storage.put(`auth:${p}`, r);
    else await this.storage.delete(`auth:${p}`);
  }

  /** What a secret is bound to: it opens only for that app. (Each server has its own SECRETS_KEY and its own storage.) */
  private label = (p: Provider, clientId: string) => `erga-auth:${p}:${clientId}`;

  /** What the page set, without secrets. */
  async read(p: Provider): Promise<{ active: KeptView | null; pending: KeptView | null }> {
    const r = await this.record(p);
    return { active: r.active ? view(r.active) : null, pending: r.pending ? view(r.pending) : null };
  }

  /** The values themselves, for the server's own sign-in; null if none, or they don't open (another key, another server). */
  async values(p: Provider, which: "active" | "pending"): Promise<AppValues | null> {
    const k = (await this.record(p))[which];
    if (!k || !this.box) return null;
    const secret = await this.box.open(this.label(p, k.clientId), k);
    return secret == null ? null : { clientId: k.clientId, secret };
  }

  /** Keeps values, as the ones in use (active) or waiting for a test sign-in (pending). */
  keep(p: Provider, which: "active" | "pending", v: AppValues, by: Act): Effect.Effect<void, AuthError> {
    return Effect.gen({ self: this }, function* () {
      const box = this.box;
      if (!box)
        return yield* new AuthError({
          message:
            "This server has no SECRETS_KEY to encrypt the secret with, so it can't keep values from this page: set them in the deploy.",
        });
      const sealed = yield* Effect.promise(() => box.seal(this.label(p, v.clientId), v.secret));
      const r = yield* Effect.promise(() => this.record(p));
      r[which] = {
        clientId: v.clientId,
        ...sealed,
        // A second save within the same millisecond must invalidate the old approval.
        updated: Math.max(Date.now(), (r.pending?.updated ?? 0) + 1),
        updatedBy: by.login.toLowerCase(),
        updatedVia: by.via ?? null,
      };
      // Values in use make any that waited stale.
      if (which == "active") delete r.pending;
      yield* Effect.promise(() => this.write(p, r));
    });
  }

  /** A successful test names the app. A skip must also match the pending secret's revision. */
  async promote(p: Provider, clientId: string, version?: number): Promise<boolean> {
    const r = await this.record(p);
    if (!r.pending || r.pending.clientId != clientId || (version !== undefined && r.pending.updated !== version)) return false;
    const { test: _, ...kept } = r.pending;
    await this.write(p, { active: kept });
    return true;
  }

  async noteTest(p: Provider, clientId: string, result: TestResult): Promise<void> {
    const r = await this.record(p);
    if (!r.pending || r.pending.clientId != clientId) return;
    r.pending.test = result;
    await this.write(p, r);
  }

  async drop(p: Provider, which: "active" | "pending" | "both"): Promise<void> {
    const r = await this.record(p);
    if (which != "pending") delete r.active;
    if (which != "active") delete r.pending;
    await this.write(p, r);
  }
}

// ------------------------------------------------------------ the policy: saving, discarding, clearing

/** What a server needs to decide: its kept values, the deploy's, and a check (cached by the caller). */
export interface AppContext {
  apps: AuthApps;
  provider: Provider;
  deploy: AppValues;
  check(v: AppValues): Promise<AppCheck>;
  /** A line in the changelog. */
  log(by: Act, change: SignInChange): Promise<void>;
}

/** The values the server signs in with now: the page's while they open, else the deploy's. */
export async function inUse(c: Pick<AppContext, "apps" | "provider" | "deploy">): Promise<AppValues & { source: "page" | "deploy" }> {
  const page = await c.apps.values(c.provider, "active");
  return page ? { ...page, source: "page" } : { ...c.deploy, source: "deploy" };
}

export interface SaveResult {
  kept: "active" | "pending";
  message: string;
}

/** Saves pasted values, with the lockout rules (the top of this file). */
export const saveApp = Effect.fnUntraced(function* (
  c: AppContext,
  input: { clientId?: unknown; secret?: unknown },
  by: Act
): Effect.fn.Return<SaveResult, AuthError> {
  const v = yield* checkValues(input, c.provider);
  const name = PROVIDERS[c.provider].label;
  if (!c.apps.canStore)
    return yield* new AuthError({
      message: "This server has no SECRETS_KEY to encrypt the secret with, so it can't keep values from this page: set them in the deploy.",
    });
  const fresh = yield* Effect.promise(() => c.check(v));
  if (fresh.state != "working")
    return yield* new AuthError({
      message: `${fresh.summary}${fresh.reasons.length ? ` ${fresh.reasons.join(" ")}` : ""} Nothing changed.`,
    });
  const now = yield* Effect.promise(() => inUse(c));
  const working = now.clientId ? (yield* Effect.promise(() => c.check(now))).state == "working" : false;
  if (working && !(now.clientId == v.clientId && now.secret == v.secret)) {
    yield* c.apps.keep(c.provider, "pending", v, by);
    yield* Effect.promise(() => c.log(by, { provider: c.provider, event: "pending", clientId: v.clientId }));
    return {
      kept: "pending",
      message: `${name} accepts the new values. The current app stays in use. Choose Test sign-in to check the new app’s callback URL.`,
    };
  }
  yield* c.apps.keep(c.provider, "active", v, by);
  yield* Effect.promise(() => c.log(by, { provider: c.provider, event: "set", clientId: v.clientId }));
  return {
    kept: "active",
    message: working
      ? "These are the values in use already."
      : `${name} accepts the values, and sign-in uses them now. Sign in with them to check the callback URL.`,
  };
});

/** Drops values that wait for a test sign-in. */
export async function discardApp(c: AppContext, by: Act): Promise<{ discarded: boolean }> {
  const { pending } = await c.apps.read(c.provider);
  if (!pending) return { discarded: false };
  await c.apps.drop(c.provider, "pending");
  await c.log(by, { provider: c.provider, event: "discarded", clientId: pending.clientId });
  return { discarded: true };
}

/**
 * Clears the page's values: the server goes back to the deploy's. Refuses (unless `force`) when the page's values
 * work and the deploy's don't, which would stop sign-in for everyone.
 */
export const clearApp = Effect.fnUntraced(function* (
  c: AppContext,
  by: Act,
  force = false
): Effect.fn.Return<{ cleared: boolean; message: string }, AuthError> {
  const { active, pending } = yield* Effect.promise(() => c.apps.read(c.provider));
  if (!active && !pending) return { cleared: false, message: "This server has no values from the page: it uses the deploy's." };
  if (active && !force) {
    const page = yield* Effect.promise(() => c.apps.values(c.provider, "active"));
    const [mine, theirs] = yield* Effect.promise(() => Promise.all([page ? c.check(page) : null, c.check(c.deploy)]));
    if (mine?.state == "working" && theirs.state != "working") {
      return yield* new AuthError({
        message: `Clearing would stop sign-in for everyone, admins too: the page's values work, and the deploy's don't (${theirs.summary}). Fix the deploy's values first, or clear anyway (force).`,
      });
    }
  }
  yield* Effect.promise(() => c.apps.drop(c.provider, "both"));
  yield* Effect.promise(() => c.log(by, { provider: c.provider, event: "cleared", clientId: null }));
  return { cleared: true, message: "Cleared: sign-in uses the deploy's values." };
});

// ------------------------------------------------------------ the status, as the page and the agent see it

/** One server's sign-in, as the Sign-in page shows it. Never a secret. */
export interface AuthStatus {
  provider: Provider;
  origin: string;
  /** The URLs to enter on the provider's page. */
  homepageUrl: string;
  callbackUrl: string;
  /** Local development: everyone signs in as DEV_LOGIN, without a provider. */
  dev: boolean;
  /** What sign-in uses now. `secretLast4`: the last 4 characters of a secret set on the page (never the secret; the deploy's: null). */
  inUse: { clientId: string | null; secretSet: boolean; secretLast4: string | null; source: "page" | "deploy" };
  deploy: { clientId: string | null; secretSet: boolean; idEnv: string; secretEnv: string };
  /** Values set on the page: in use, and waiting for a test sign-in. */
  page: KeptView | null;
  pending: KeptView | null;
  /** A reason this admin must test the pending values. */
  skipTestBlocked: string | null;
  /** This server can keep values from the page (it has SECRETS_KEY). */
  canStore: boolean;
  check: AppCheck;
  pendingCheck: AppCheck | null;
  /** How to make the app, when there is none that works. */
  setup: string[] | null;
}

/** The steps to make a provider's OAuth app for a server, and where its values go. */
export function setupSteps(o: { origin: string; pagePlace: string; provider: Provider }): string[] {
  const p = PROVIDERS[o.provider];
  return [
    ...p.setup({ name: `Erga (${new URL(o.origin).host})`, origin: o.origin, pagePlace: o.pagePlace }),
    `Or set them in the deploy: ${p.idEnv} as a text binding, and ${p.secretEnv} as a Worker secret.`,
  ];
}

/** One server's status: what it uses, what the page set, and a live check of each. */
export async function statusOf(
  c: AppContext,
  o: { origin: string; dev: boolean; pagePlace: string }
): Promise<Omit<AuthStatus, "skipTestBlocked">> {
  const [now, kept, pendingValues] = await Promise.all([inUse(c), c.apps.read(c.provider), c.apps.values(c.provider, "pending")]);
  const [check, pendingCheck] = await Promise.all([c.check(now), pendingValues ? c.check(pendingValues) : null]);
  return {
    provider: c.provider,
    origin: o.origin,
    homepageUrl: o.origin,
    callbackUrl: `${o.origin}${CALLBACK_PATH}`,
    dev: o.dev,
    inUse: {
      clientId: now.clientId || null,
      secretSet: !!now.secret,
      secretLast4: now.source == "page" && now.secret ? now.secret.slice(-4) : null,
      source: now.source,
    },
    deploy: {
      clientId: c.deploy.clientId || null,
      secretSet: !!c.deploy.secret,
      idEnv: PROVIDERS[c.provider].idEnv,
      secretEnv: PROVIDERS[c.provider].secretEnv,
    },
    page: kept.active,
    pending: kept.pending,
    canStore: c.apps.canStore,
    check,
    pendingCheck,
    setup: check.state == "working" ? null : setupSteps({ origin: o.origin, pagePlace: o.pagePlace, provider: c.provider }),
  };
}

/** Someone acting on sign-in: their login, how, and whether they come with admin power. */
export type By = Act & { admin?: boolean };

/**
 * How people sign in on a server, as the Sign-in page and the admin agent see it: its mode (mode.ts), and that
 * mode's own status. Never a secret.
 */
export type SignInStatus = { mode: "oauth"; apps: Record<Provider, AuthStatus>; providers: ProvidersOn } | { mode: "gate" };

/**
 * What the Sign-in page and the admin agent do, on this server only. Admins only. No call answers a secret.
 * All but `status` are the OAuth mode's: with a gate in front they refuse (the deploy sets the gate: nothing to change here).
 */
export interface AuthOps {
  /** `by`: who asks, with their admin power (Users.actsAsAdmin): each call checks it. */
  status(by: By): Effect.Effect<SignInStatus, NotAllowed>;
  /** Turns sign-in with a provider on or off, with the rules that keep someone able to sign in. */
  setProvider(by: By, provider: Provider, on: boolean): Effect.Effect<ProvidersOn, NotAllowed | AuthError>;
  save(by: By, input: { clientId?: unknown; secret?: unknown }, provider: Provider): Effect.Effect<SaveResult, NotAllowed | AuthError>;
  skipTest(by: By, provider: Provider, version: number): Effect.Effect<{ message: string }, NotAllowed | AuthError>;
  discard(by: By, provider: Provider): Effect.Effect<{ discarded: boolean }, NotAllowed | AuthError>;
  clear(by: By, force: boolean, provider: Provider): Effect.Effect<{ cleared: boolean; message: string }, NotAllowed | AuthError>;
}

/** Which providers people may sign in with on a server. */
export type ProvidersOn = Record<Provider, boolean>;

/**
 * A check, remembered for a minute by the values' hash, so a page that opens
 * often doesn't ask the provider each time. A failure to reach it isn't kept.
 */
export function cachedCheck(check: (v: AppValues) => Promise<AppCheck>, ttlMs = 60_000): (v: AppValues) => Promise<AppCheck> {
  // Trap: cache only resolved checks, never in-flight Promises (celld #317: a cancelled request leaves shared Promises unsettled).
  const seen = new Map<string, { at: number; check: AppCheck }>();
  return async (v) => {
    const key = Base64.encode(await sha256(`${v.clientId}\n${v.secret}`));
    const hit = seen.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.check;
    const result = await check(v);
    if (result.state != "unknown") {
      if (seen.size >= 50) seen.delete(seen.keys().next().value!);
      seen.set(key, { at: Date.now(), check: result });
    } else {
      seen.delete(key);
    }
    return result;
  };
}
