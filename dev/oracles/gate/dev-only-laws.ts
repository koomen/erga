// Laws of local development's exceptions to the gate (worker/dev-only.ts): the dev server's routes (/__erga/) skip the
// gate only on a members-only server in local development, and the SSO issuer's stand-in (ERGA_SSO_ORIGIN) is asked
// only there. It guards who passes the gate: without DEV_LOGIN (every deployed server) neither applies, whatever the
// request's host and path, and the gate trades a code at the issuer the deploy names.
//
// Survivors: none of the faults planted in worker/dev-only.ts (the skip always on, the stand-in honoured without
// DEV_LOGIN, a host or path check dropped).

import { Arbitrary, Schema } from "effect";
import { signInOf } from "../../../server/identity/mode.ts";
import { isDev, skipsGate, ssoStandIn } from "../../../worker/dev-only.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const LAW = "GATE.DEV_ONLY.NEVER_DEPLOYED";
const ISSUER = "https://sso.example.com";
const STAND_IN = "http://127.0.0.1:4401/__sso";
const SSO = JSON.stringify({ oidc: { issuer: ISSUER, authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token`, client: "erga" } });
const NONE = { clientId: "", secret: "" };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

const Plan = Schema.Struct({
  /** DEV_LOGIN: absent (every deployed server), empty, or a login (local development). */
  devLogin: Schema.Literals(["absent", "empty", "set"]),
  mode: Schema.Literals(["gate", "oauth"]),
  host: Schema.Literals(["localhost", "127.0.0.1", "app.example.com", "pages.localhost"]),
  path: Schema.Literals(["/__erga/migrate", "/__erga/link", "/__erga", "/__ergax/migrate", "/documents", "/api/health"]),
  /** ERGA_SSO_ORIGIN, the tests' stand-in for the issuer. */
  standIn: Schema.Boolean,
});
type Plan = typeof Plan.Type;

interface Outcome {
  dev: boolean;
  skip: boolean;
  /** The addresses the gate's exchange of a code asked. */
  asked: string[];
}

const local = (p: Plan) => p.devLogin == "set" && (p.host == "localhost" || p.host == "127.0.0.1");
const stateOf = (p: Plan) => (p.devLogin != "set" ? "deployed" : local(p) ? "local" : "dev-elsewhere");

function model(p: Plan): Outcome {
  const dev = local(p);
  return {
    dev,
    skip: dev && p.mode == "gate" && p.path.startsWith("/__erga/"),
    asked: [p.devLogin == "set" && p.standIn ? `${STAND_IN}/token` : `${ISSUER}/token`],
  };
}

async function drive(p: Plan, observe: (checkpoint: string, value: unknown) => void) {
  observe("reach", stateOf(p));
  const env = {
    ...(p.devLogin == "absent" ? {} : { DEV_LOGIN: p.devLogin == "set" ? "tester" : "" }),
    ...(p.standIn ? { ERGA_SSO_ORIGIN: STAND_IN } : {}),
  };
  const url = new URL(`http://${p.host}${p.path}`);
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input instanceof Request ? input.url : input));
    const claims = {
      iss: ISSUER,
      aud: "erga",
      exp: Math.floor(Date.now() / 1000) + 300,
      sub: "sub-ada",
      email: "ada@example.com",
      email_verified: true,
    };
    return Response.json({ id_token: `${b64({ alg: "RS256" })}.${b64(claims)}.sig` });
  }) as typeof fetch;
  // The gate's exchange of a code, with the issuer the deploy names (SSO) and what the Worker gives it to ask with. Built after the stub: the default (fetch) is bound then.
  const signIn = signInOf({
    sso: SSO,
    ssoSecret: "client-secret",
    oidc: "",
    oidcSecret: "",
    apps: { github: NONE, google: NONE },
    origins: { github: null, google: null },
    ssoAsk: ssoStandIn(env),
  });
  if (signIn.mode != "gate" || signIn.at != "inside") throw new Error("SSO gave no gate inside");
  try {
    const x = { do: "exchange", idp: "sso", code: "code-1", verifier: "v", redirect: `https://${p.host}/_edge/callback`, next: "/" };
    await signIn.sso.exchange(x as Parameters<typeof signIn.sso.exchange>[0]);
  } finally {
    globalThis.fetch = real;
  }
  observe("outcome", { dev: isDev(env, url), skip: skipsGate(env, p.mode, url), asked } satisfies Outcome);
}

const plan = (more: Partial<Plan>): Plan => ({
  devLogin: "set",
  mode: "gate",
  host: "127.0.0.1",
  path: "/__erga/migrate",
  standIn: true,
  ...more,
});
const con = (name: string, p: Plan) => ({ name, bases: 1, enters: [stateOf(p)], build: () => p });
const corrupt = (change: (o: Outcome) => Outcome) => (trace: Observation[]) =>
  trace.map((o) => (o.checkpoint == "outcome" ? { checkpoint: o.checkpoint, value: change(o.value as Outcome) } : o));

defineOracle<Plan, Plan, Outcome>({
  id: "gate.dev-only",
  owns: ["worker/dev-only.ts"],
  law: {
    id: LAW,
    statement:
      "Without DEV_LOGIN (every deployed server), no request skips the gate, /__erga/* included, and the gate trades a code at the SSO issuer the deploy names, never at the stand-in ERGA_SSO_ORIGIN; with DEV_LOGIN, only the dev server's routes (/__erga/...) on localhost or 127.0.0.1 of a members-only server skip it, and the stand-in is asked at the issuer's path.",
    authority: "worker/dev-only.ts",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 120,
    constructed: [
      con("local-members-migrate-skips", plan({})),
      con("deployed-members-erga-gated", plan({ devLogin: "absent" })),
      con("empty-dev-login-gated", plan({ devLogin: "empty", path: "/__erga/link" })),
      con("deployed-stand-in-never-asked", plan({ devLogin: "absent", host: "app.example.com" })),
      con("local-open-erga-gated", plan({ mode: "oauth" })),
      con("local-members-elsewhere-gated", plan({ path: "/documents" })),
      con("local-members-prefix-only", plan({ path: "/__ergax/migrate", host: "localhost" })),
      con("dev-login-on-another-host-gated", plan({ host: "app.example.com" })),
      con("dev-login-under-localhost-gated", plan({ host: "pages.localhost" })),
      con("local-without-stand-in-asks-issuer", plan({ standIn: false })),
    ],
  },
  states: ["deployed", "local", "dev-elsewhere"],
  targets: [{ name: "real", kind: "real", drive }],
  model,
  check: (p, trace, expected) =>
    differs(
      LAW,
      `${p.devLogin}:${p.mode}:${p.host}${p.path}:${p.standIn}`,
      trace.find((o) => o.checkpoint == "outcome")?.value,
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "catches a deployed server's /__erga/ that skips the gate",
      law: LAW,
      history: "deployed-members-erga-gated",
      corrupt: corrupt((o) => ({ ...o, skip: true })),
    },
    {
      name: "catches a deployed server that asks the stand-in",
      law: LAW,
      history: "deployed-stand-in-never-asked",
      corrupt: corrupt((o) => ({ ...o, asked: [`${STAND_IN}/token`] })),
    },
  ],
  determinism: true,
});
