// Local development's exceptions to the gate: the dev server's routes skip it, and the SSO issuer has a stand-in. Each
// holds only where DEV_LOGIN is set, which a deployed Worker never has (cloudflare.config.ts declares it in development
// only). The gate oracle's law (dev/oracles/gate/dev-only-laws.ts) holds that without it neither applies.

/**
 * Local development (DEV_LOGIN set, on localhost): sign-in without GitHub, for trying things and for the test suite.
 * Not isLocal: this decides who is signed in, so it stays narrow. A name under localhost is a document's pages origin
 * (its authors' code), which gets no dev login.
 */
export const isDev = (env: { DEV_LOGIN?: string }, url: URL) =>
  !!env.DEV_LOGIN && (url.hostname == "localhost" || url.hostname == "127.0.0.1");

/**
 * Whether a request skips the gate: the dev server's own routes (/__erga/, worker/dev.ts) on a members-only server in
 * local development, where the gate lets nobody by. They prove themselves with the dev server's secret.
 */
export const skipsGate = (env: { DEV_LOGIN?: string }, mode: "oauth" | "gate", url: URL) =>
  mode == "gate" && isDev(env, url) && url.pathname.startsWith("/__erga/");

/**
 * The tests' stand-in for the SSO issuer (tests/mocks/sso-mock.ts): the gate asks it in the issuer's place, at the
 * issuer's path and query. None without DEV_LOGIN.
 */
export const ssoStandIn = (env: { DEV_LOGIN?: string; ERGA_SSO_ORIGIN?: string }): typeof fetch | undefined => {
  const origin = env.DEV_LOGIN ? env.ERGA_SSO_ORIGIN : "";
  if (!origin) return undefined;
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const at = new URL(input instanceof Request ? input.url : input);
    return fetch(`${origin}${at.pathname}${at.search}`, init);
  }) as typeof fetch;
};
