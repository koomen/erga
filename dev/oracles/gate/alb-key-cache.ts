// Erga Oracle 6 for `gate/alb.ts`: ALB public key cache isolation (celld #317 — never cache an in-flight Promise).

import { Arbitrary, Schema } from "effect";
import { ALB_HEADER, albOf } from "../../../gate/alb.ts";
import { defineOracle, differs, pass } from "../index.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const SIGNER = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga-alb/0123456789abcdef";
const ISSUER = "https://cognito-idp.us-west-2.amazonaws.com/us-west-2_TestPool";
const CLIENT = "alb-client-id-1";
const KID = "11111111-2222-3333-4444-555555555555";
const NOW_MS = 1_800_000_000_000;
const NOW_S = Math.floor(NOW_MS / 1000);

let cachedKey: Promise<{ privateKey: CryptoKey; pem: string }> | null = null;
function keyFixture() {
  return (cachedKey ??= (async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const b64 = Buffer.from(spki)
      .toString("base64")
      .replace(/(.{64})/g, "$1\n");
    return { privateKey: pair.privateKey, pem: `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n` };
  })());
}

async function signJwt(key: CryptoKey, kid: string): Promise<string> {
  const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  const head = enc({ alg: "ES256", kid, signer: SIGNER, iss: ISSUER, client: CLIENT, exp: NOW_S + 300 });
  const body = enc({ sub: "sub-ada", email: "ada@example.com", email_verified: true, name: "Ada" });
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`))
  );
  return `${head}.${body}.${Buffer.from(sig).toString("base64url")}`;
}

const bounded = <T>(p: Promise<T>): Promise<T | "hung"> =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve("hung"), 100);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve("hung");
      }
    );
  });

const KeyCacheSchema = Schema.Struct({
  scenario: Schema.Literals(["unsettledDoesNotBlock", "failedFetchNotCached", "resolvedKeyCached", "cacheEvictsAtCap"]),
});
type KeyCachePlan = Schema.Schema.Type<typeof KeyCacheSchema>;

defineOracle<KeyCachePlan, KeyCachePlan, { ok: boolean; fetches: number }>({
  id: "gate.alb.key-cache",
  owns: ["gate/alb.ts"],
  law: {
    id: "gate.alb.key-cache",
    statement:
      "keyOf() caches only resolved CryptoKeys (never an in-flight Promise that an aborted request can leave unsettled), does not cache failed/empty key fetches, reuses resolved keys, and evicts once the 16-entry cache cap is reached.",
    authority: "gate/alb.ts",
  },
  arbitrary: Arbitrary.schema(KeyCacheSchema),
  histories: {
    fixedSeeds: [0],
    runs: 8,
    constructed: [
      con("unsettled-fetch-does-not-block", ["ok"], () => ({ scenario: "unsettledDoesNotBlock" })),
      con("failed-fetch-not-cached", ["ok"], () => ({ scenario: "failedFetchNotCached" })),
      con("resolved-key-cached", ["ok"], () => ({ scenario: "resolvedKeyCached" })),
      con("cache-evicts-at-cap", ["ok"], () => ({ scenario: "cacheEvictsAtCap" })),
    ],
  },
  states: ["ok"],
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const f = await keyFixture();
        const alb = { signer: SIGNER, issuer: ISSUER, client: CLIENT };
        const reqFor = async (kid: string) =>
          new Request("https://erga.example.com/documents", { headers: { [ALB_HEADER]: await signJwt(f.privateKey, kid) } });
        let fetches = 0;
        let ok = false;
        if (plan.scenario == "unsettledDoesNotBlock") {
          const ask = (() =>
            ++fetches == 1 ? new Promise<Response>(() => {}) : Promise.resolve(new Response(f.pem))) as unknown as typeof fetch;
          const req = await reqFor(KID);
          void albOf(req, alb, ask, NOW_MS);
          const second = await bounded(albOf(req, alb, ask, NOW_MS));
          ok = second !== "hung" && second?.sub === "sub-ada";
        } else if (plan.scenario == "failedFetchNotCached") {
          const ask = (async () => {
            const n = ++fetches;
            if (n == 1) return new Response(f.pem, { status: 500 });
            if (n == 2) return new Response("   ", { status: 200 });
            return new Response(f.pem, { status: 200 });
          }) as unknown as typeof fetch;
          const req = await reqFor(KID);
          const r1 = await albOf(req, alb, ask, NOW_MS);
          const r2 = await albOf(req, alb, ask, NOW_MS);
          const r3 = await albOf(req, alb, ask, NOW_MS);
          ok = r1 === null && r2 === null && r3?.sub === "sub-ada";
        } else if (plan.scenario == "resolvedKeyCached") {
          const ask = (async () => (++fetches, new Response(f.pem, { status: 200 }))) as unknown as typeof fetch;
          const req0 = await reqFor(`${KID}-0`);
          const req1 = await reqFor(`${KID}-1`);
          const r1 = await albOf(req0, alb, ask, NOW_MS);
          const r2 = await albOf(req1, alb, ask, NOW_MS);
          const r3 = await albOf(req0, alb, ask, NOW_MS);
          ok = r1?.sub === "sub-ada" && r2?.sub === "sub-ada" && r3?.sub === "sub-ada";
        } else {
          const ask = (async () => (++fetches, new Response(f.pem, { status: 200 }))) as unknown as typeof fetch;
          const reqs = await Promise.all(Array.from({ length: 17 }, (_, i) => reqFor(`kid-${i}`)));
          let allOk = true;
          for (const r of reqs) allOk &&= (await albOf(r, alb, ask, NOW_MS))?.sub === "sub-ada";
          allOk &&= (await albOf(reqs[0]!, alb, ask, NOW_MS))?.sub === "sub-ada";
          ok = allOk;
        }
        observe("reach", "ok");
        observe("cache", { ok, fetches });
      },
    },
  ],
  model: (plan) => ({
    ok: true,
    fetches:
      plan.scenario == "unsettledDoesNotBlock"
        ? 2
        : plan.scenario == "failedFetchNotCached"
          ? 3
          : plan.scenario == "resolvedKeyCached"
            ? 2
            : 18,
  }),
  check: (_plan, trace, expected) => {
    const c = trace.find((o) => o.checkpoint === "cache")?.value as Record<string, unknown>;
    return (
      differs("gate.alb.key-cache", "ok", c?.ok, expected.ok) ??
      differs("gate.alb.key-cache", "fetches", c?.fetches, expected.fetches) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches unsettled key fetch blocking later request",
      law: "gate.alb.key-cache",
      history: "unsettled-fetch-does-not-block",
      corrupt: (trace) => {
        const c = trace.find((o) => o.checkpoint === "cache");
        if (c) (c.value as Record<string, unknown>).ok = false;
        return trace;
      },
    },
  ],
});
