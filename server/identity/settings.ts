// The OAuth mode's settings (apps.ts says what they are and the lockout rules):
// the values an admin sets on /admin/auth, kept in the server's own storage
// (Platform.own), and the app sign-in uses. Each server's page sets its own
// sign-in only: no server sets another's. And what the pages ask of the
// sign-in, whatever its mode (mode.ts): its status, the ways to sign in.

import * as Effect from "effect/Effect";
import { OIDC, SIGN_IN_PROVIDERS, type SignInChoice, SSO } from "../../shared/sign-in.ts";
import type { Act } from "../../shared/attribution.ts";
import { type AccountLookup, label, NotAllowed } from "../directory/index.ts";
import type { Platform } from "../platform.ts";
import {
  type AppContext,
  type AuthOps,
  type AuthStatus,
  AuthApps,
  AuthError,
  cachedCheck,
  checkValues,
  clearApp,
  discardApp,
  inUse,
  type ProvidersOn,
  saveApp,
  statusOf,
} from "./apps.ts";
import { testEnded, type PendingTest, type TestEnd } from "./app-test.ts";
import type { OAuthSignIn } from "./mode.ts";
import { type AppCheck, type AppValues, type Provider, providerOf, PROVIDERS } from "./providers.ts";

export type SignInPlatform = Pick<Platform, "deploy" | "signIn" | "own" | "directory" | "dev">;

const IDS = Object.keys(PROVIDERS) as Provider[];

const NO_OAUTH = "A gate in front of this server signs people in: it has no OAuth providers. The deploy sets its sign-in.";

/** Refuses on a server with a gate in front: it has no OAuth providers to set. What changes them asks this first. */
const mustOAuth = (platform: Pick<Platform, "signIn">): Effect.Effect<void, AuthError> =>
  platform.signIn.mode == "oauth" ? Effect.void : Effect.fail(new AuthError({ message: NO_OAUTH }));

/** The OAuth mode's values, for code that runs only in that mode: each way in asks the mode first (mustOAuth, or the route). */
function oauthOf(platform: Pick<Platform, "signIn">): OAuthSignIn {
  if (platform.signIn.mode != "oauth") throw new Error(NO_OAUTH);
  return platform.signIn;
}

/** The page's values, in this server's own storage (not D1: apps.ts says why). */
const appsOf = (platform: SignInPlatform) => new AuthApps(platform.own, platform.signIn.encryptionKey);

// One per isolate and provider: a page that opens often asks a provider at most once a minute for the same values.
const checks = new Map<Provider, { origin: string | null; check: (v: AppValues) => Promise<AppCheck> }>();
const checkOf = (platform: SignInPlatform, provider: Provider) => {
  const origin = oauthOf(platform).origins[provider];
  const had = checks.get(provider);
  if (had && had.origin == origin) return had.check;
  const check = cachedCheck((v) => PROVIDERS[provider].check(v, { origin }));
  checks.set(provider, { origin, check });
  return check;
};

const contextOf = (platform: SignInPlatform, provider: Provider): AppContext => ({
  apps: appsOf(platform),
  provider,
  deploy: oauthOf(platform).apps[provider],
  check: checkOf(platform, provider),
  log: async (by, change) => {
    try {
      await platform.directory.config.record(
        by.login,
        [{ key: "sign-in", from: null, to: null, signIn: change }],
        Date.now(),
        by.via ?? null,
        by.grant ?? null
      );
    } catch (e) {
      console.log(`couldn't write the changelog: ${e}`);
    }
  },
});

/**
 * The app sign-in uses: the values in use (the page's, else the deploy's), or those waiting for a
 * test sign-in (null if none). A server whose own storage doesn't answer signs in with the deploy's.
 * The deploy's values are the way back in: when the page's stop working (the provider refuses them)
 * and the deploy's work, sign-in uses the deploy's, so an admin can sign in and fix the page's.
 */
export async function signInApp(platform: SignInPlatform, which: "active" | "pending", provider: Provider): Promise<AppValues | null> {
  const deploy = oauthOf(platform).apps[provider];
  try {
    const apps = appsOf(platform);
    if (which == "pending") return await apps.values(provider, "pending");
    const now = await inUse({ apps, provider, deploy });
    if (now.source == "page" && deploy.clientId && deploy.secret) {
      const check = checkOf(platform, provider);
      if ((await check(now)).state == "misconfigured" && (await check(deploy)).state == "working") {
        console.log(`the ${PROVIDERS[provider].label} values set on /admin/auth don't work, so sign-in uses the deploy's`);
        return deploy;
      }
    }
    return now;
  } catch (e) {
    console.log(`couldn't read the sign-in values set on /admin/auth, so the deploy's stand: ${e instanceof Error ? e.message : e}`);
    return which == "active" ? deploy : null;
  }
}

/**
 * A test sign-in with the pending values `clientId` ended (app-test.ts): an admin's that worked puts them in use;
 * any other end leaves the values in use as they are, and the page says why. True: the values are in use now.
 */
export async function testedSignIn(platform: SignInPlatform, clientId: string, end: TestEnd, provider: Provider): Promise<boolean> {
  const c = contextOf(platform, provider);
  const { pending } = await c.apps.read(provider);
  const now: PendingTest = pending ? { state: "waiting", clientId: pending.clientId, test: pending.test } : { state: "none" };
  const { effect } = testEnded(now, { clientId, end, at: Date.now() });
  if (effect.do == "promote") {
    if (!(await c.apps.promote(provider, clientId))) return false;
    await c.log({ login: effect.login }, { provider, event: "tested", clientId });
    return true;
  }
  // Nothing changed, so the changelog has no line for it: the page shows it beside the pending values.
  if (effect.do == "note") await c.apps.noteTest(provider, clientId, effect.result);
  return false;
}

/**
 * A provider's account by its login, for a person an admin adds by a login (server/directory/people.ts): asked as the
 * sign-in app in use. `platform`: asked at each lookup (the directory is made before its platform).
 */
export const accountLookup = (platform: () => SignInPlatform): AccountLookup =>
  Effect.fnUntraced(function* (provider, login) {
    const p = platform();
    const id = providerOf(provider);
    const lookup = id && PROVIDERS[id].lookup;
    if (!lookup || p.signIn.mode != "oauth")
      return yield* new NotAllowed({ message: `This server can't ask ${label(provider)} for an account's id.` });
    return yield* lookup(p.signIn.origins[id], yield* Effect.promise(() => signInApp(p, "active", id)), login);
  });

// ------------------------------------------------------------ which providers are on

const ON_KEY = "auth:providers";
/** Until an admin chooses: GitHub alone. */
const DEFAULT_ON: ProvidersOn = { github: true, google: false };

/**
 * Which providers people may sign in with here, as an admin chose on /admin/auth: kept in the server's own storage, as
 * the apps are (a database that came from another server never changes them).
 */
export async function providersOn(platform: Pick<Platform, "own">): Promise<ProvidersOn> {
  try {
    return await readProviders(platform);
  } catch (e) {
    console.log(`couldn't read which sign-in providers are on, so GitHub alone: ${e instanceof Error ? e.message : e}`);
    return DEFAULT_ON;
  }
}

/** A lockout check cannot assume GitHub is enabled when storage fails. */
async function readProviders(platform: Pick<Platform, "own">): Promise<ProvidersOn> {
  const kept = (await platform.own.get(ON_KEY)) as Partial<ProvidersOn> | undefined;
  return Object.fromEntries(IDS.map((id) => [id, kept?.[id] ?? DEFAULT_ON[id]])) as ProvidersOn;
}

/**
 * The ways to sign in here, for the sign-in page and a page's sign-in dialog (shared/sign-in.ts): the providers that
 * are on, and the deploy's issuer beside them; or the gate in front. Each one's sign-in is at /auth/<id>.
 */
export async function signInChoices(platform: Pick<Platform, "own" | "signIn">): Promise<SignInChoice[]> {
  if (platform.signIn.mode == "gate") return [{ id: SSO, label: SIGN_IN_PROVIDERS[SSO].label }];
  const on = await providersOn(platform);
  const issuer = platform.signIn.issuer;
  const choices: SignInChoice[] = IDS.filter((id) => on[id]).map((id) => ({ id, label: PROVIDERS[id].label }));
  return issuer ? [...choices, { id: OIDC, label: issuer.label }] : choices;
}

/**
 * Turns sign-in with a provider on or off. The rules, so nobody is locked out: a provider goes on only while its app
 * works; one goes off only while another is on and works, and only by an admin whose account signs in with another.
 */
const setProvider = Effect.fnUntraced(function* (
  platform: SignInPlatform,
  by: Act,
  provider: Provider,
  on: boolean
): Effect.fn.Return<ProvidersOn, AuthError> {
  if (!providerOf(provider)) return yield* new AuthError({ message: `"${provider}" isn't a sign-in provider: ${IDS.join(" or ")}.` });
  yield* mustOAuth(platform);
  const dev = platform.signIn.devLogin != null;
  const now = yield* Effect.promise(() => providersOn(platform));
  if (now[provider] == on) return now;
  const label = PROVIDERS[provider].label;
  // Local development signs in without a provider: anything works there.
  const works = async (p: Provider) =>
    dev ||
    (await contextOf(platform, p).check((await signInApp(platform, "active", p)) ?? { clientId: "", secret: "" })).state == "working";
  if (on && !(yield* Effect.promise(() => works(provider))))
    return yield* new AuthError({
      message: `${label}'s app doesn't work on this server yet: set its values below, and turn it on when the check says it works. Nothing changed.`,
    });
  if (!on) {
    const names = (ids: Provider[]) => ids.map((p) => PROVIDERS[p].label).join(" or ");
    const others = IDS.filter((p) => p != provider);
    const on = others.filter((p) => now[p]);
    if (!on.length)
      return yield* new AuthError({
        message: `Sign-in with ${label} is the only one on: turn on ${names(others)} first, so people can still sign in. Nothing changed.`,
      });
    const working: Provider[] = [];
    for (const p of on) if (yield* Effect.promise(() => works(p))) working.push(p);
    if (!working.length)
      return yield* new AuthError({
        message: `${names(on)}'s app doesn't work now, so turning ${label} off would stop sign-in. Nothing changed.`,
      });
    // Each account signs in with one provider (an account with no identity yet: the one whose login is its username).
    const mine =
      (yield* Effect.promise(() => platform.directory.identities.of(by.login)))[0]?.provider ??
      IDS.find((p) => SIGN_IN_PROVIDERS[p].handle == "login");
    if (mine == provider)
      return yield* new AuthError({
        message: `Your account signs in with ${label}: turning it off would lock you out. An admin whose account signs in with ${names(working)} can turn it off. Nothing changed.`,
      });
  }
  const next = { ...now, [provider]: on };
  yield* Effect.promise(() => platform.own.put(ON_KEY, next));
  yield* Effect.promise(() => contextOf(platform, provider).log(by, { provider, event: on ? "on" : "off" }));
  return next;
});

/**
 * A new server's setup page sets a provider's app (setup.ts): the values are checked with the provider, and in use at
 * once (a server with no admin has nobody to lock out). Then the providers that are on are those with an app, so the
 * sign-in page offers no provider that has none.
 */
export const setUpApp = Effect.fnUntraced(function* (
  platform: SignInPlatform,
  provider: Provider,
  input: { clientId?: unknown; secret?: unknown }
): Effect.fn.Return<void, AuthError> {
  const c = contextOf(platform, provider);
  const v = yield* checkValues(input, provider);
  const fresh = yield* Effect.promise(() => c.check(v));
  if (fresh.state != "working")
    return yield* new AuthError({ message: `${fresh.summary}${fresh.reasons.length ? ` ${fresh.reasons.join(" ")}` : ""}` });
  yield* c.apps.keep(provider, "active", v, { login: "setup" });
  yield* Effect.promise(() => c.log({ login: "setup" }, { provider, event: "set", clientId: v.clientId }));
  const has = yield* Effect.promise(() => appsSet(platform));
  yield* Effect.promise(() => platform.own.put(ON_KEY, has));
});

/** Which providers have an app that sign-in uses: set on a page, or the deploy's. No check with the provider. */
export async function appsSet(platform: SignInPlatform): Promise<ProvidersOn> {
  const apps = appsOf(platform);
  const set = await Promise.all(
    IDS.map(async (id) => !!(await inUse({ apps, provider: id, deploy: oauthOf(platform).apps[id] })).clientId)
  );
  return Object.fromEntries(IDS.map((id, i) => [id, set[i]])) as ProvidersOn;
}

/** Another enabled provider is useful only if it signs this admin into the same account. */
async function anotherWayIn(platform: SignInPlatform, login: string, provider: Provider, dev: boolean): Promise<boolean> {
  const oauth = oauthOf(platform);
  if (dev && platform.signIn.devLogin) return true;
  const mine = (await platform.directory.identities.of(login)).map((i) => i.provider);
  if (oauth.issuer && mine.includes(OIDC)) return true;
  const on = await readProviders(platform);
  for (const other of IDS) {
    if (other === provider || !on[other]) continue;
    if (mine.length ? !mine.includes(other) : SIGN_IN_PROVIDERS[other].handle !== "login") continue;
    const active = await signInApp(platform, "active", other);
    if (active && (await checkOf(platform, other)(active)).state === "working") return true;
  }
  return false;
}

export const pendingForSkip = (s: AuthStatus, version: unknown): Effect.Effect<NonNullable<AuthStatus["pending"]>, AuthError> =>
  !s.pending || s.pending.updated !== version
    ? Effect.fail(new AuthError({ message: "The pending values changed or are gone. Check the sign-in settings again." }))
    : s.skipTestBlocked
      ? Effect.fail(new AuthError({ message: s.skipTestBlocked }))
      : Effect.succeed(s.pending);

export const skipWarning = (provider: Provider) =>
  `People may be unable to sign in with ${PROVIDERS[provider].label} until the new app works.`;

/** This server's own status. `origin`: where it's reached (the callback URL is under it). */
async function localStatus(platform: SignInPlatform, origin: string, provider: Provider, login: string): Promise<AuthStatus> {
  const pagePlace = `on this server's Sign-in page (${origin}/admin/auth)`;
  const status = await statusOf(contextOf(platform, provider), {
    origin,
    dev: platform.dev(new URL(origin)),
    pagePlace,
  });
  const skipTestBlocked =
    status.pending && !(await anotherWayIn(platform, login, provider, status.dev))
      ? `Choose Test sign-in. Your account has no other working way to sign in.`
      : null;
  return { ...status, skipTestBlocked };
}

/**
 * What the page and the admin agent do, as `origin`'s server. Admins only: each call checks
 * who's asking (Users.mustAdmin), as server/directory/api-keys.ts does.
 */
export function authOps(platform: SignInPlatform, origin: string): AuthOps {
  const mustAdmin = (by: Act & { admin?: boolean }) =>
    platform.directory.users.mustAdmin({ login: by.login, admin: by.admin, via: by.via ?? undefined });
  /** An admin's change to the OAuth providers: the two checks each one starts with. */
  const mayChange = (by: Act & { admin?: boolean }) => Effect.andThen(mustAdmin(by), mustOAuth(platform));
  return {
    status: Effect.fnUntraced(function* (by) {
      yield* mustAdmin(by);
      if (platform.signIn.mode == "gate") return { mode: "gate" };
      const [apps, providers] = yield* Effect.promise(() =>
        Promise.all([Promise.all(IDS.map((id) => localStatus(platform, origin, id, by.login))), providersOn(platform)])
      );
      return { mode: "oauth", apps: Object.fromEntries(IDS.map((id, i) => [id, apps[i]])) as Record<Provider, AuthStatus>, providers };
    }),
    setProvider: (by, provider, on) => Effect.andThen(mustAdmin(by), setProvider(platform, by, provider, on)),
    save: (by, input, provider) =>
      Effect.andThen(
        mayChange(by),
        Effect.suspend(() => saveApp(contextOf(platform, provider), input, by))
      ),
    skipTest: Effect.fnUntraced(function* (by, provider, version) {
      yield* mayChange(by);
      const pending = yield* pendingForSkip(yield* Effect.promise(() => localStatus(platform, origin, provider, by.login)), version);
      const c = contextOf(platform, provider);
      if (!(yield* Effect.promise(() => c.apps.promote(provider, pending.clientId, version))))
        return yield* new AuthError({ message: "The pending values changed. Check the sign-in settings again." });
      yield* Effect.promise(() => c.log(by, { provider, event: "skipped", clientId: pending.clientId }));
      return { message: `Saved the new ${PROVIDERS[provider].label} values without a test sign-in.` };
    }),
    discard: (by, provider) =>
      Effect.andThen(
        mayChange(by),
        Effect.promise(() => discardApp(contextOf(platform, provider), by))
      ),
    clear: (by, force, provider) =>
      Effect.andThen(
        mayChange(by),
        Effect.suspend(() => clearApp(contextOf(platform, provider), by, force))
      ),
  };
}
