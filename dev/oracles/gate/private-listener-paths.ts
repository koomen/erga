// Standalone private agent listener oracle (`gate/private.ts`), imported by `gate-private-split.oracle.test.ts`.
// Holds every boundary of `isPrivateRequest`, `parsePrivateAuthorize`, `finishPrivateAuthorize`, and `fromPrivate`:
// shared-secret validation, path allowlist (refusing `/oauth/refresh` and every non-agent path with 404), consistent
// `privateHost` RFC 9728/8414 metadata, configured-only DCR, PKCE S256 token exchange & live-checked refresh,
// Bearer `/mcp` forwarding with complete header/cookie scrubbing, and `/oauth/authorize` parsing & code/deny signing.

import { Arbitrary, Schema } from "effect";
import { ALB_HEADERS } from "../../../gate/alb.ts";
import { ASK, CALLER, GATE_HEADERS, open, RESOURCE, seal, SERVER } from "../../../gate/core.ts";
import { readCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import {
  type FinishPrivateAuthorize,
  finishPrivateAuthorize,
  fromPrivate,
  isPrivateRequest,
  parsePrivateAuthorize,
  PRIVATE,
  type PrivateMount,
} from "../../../gate/private.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { specPrivateListenerAllowsPath, specPrivateMetadata } from "../auth-model.ts";
import { PLAN_KEY } from "../https-app.ts";

const PRIV_KEY = "private-agent-listener-secret-key-32-chars-abcdef";
const CONFIGURED = "https://embedded-agent.example.org/callback";
const CONFIGURED_WITH_QUERY = "https://embedded-agent.example.org/callback?mode=1";
const UNTRUSTED_CONFIGURED = "https://other-agent.example.org/callback";
const NOW_MS = 1_760_000_000_000;
const NOW_S = Math.floor(NOW_MS / 1000);

const PrivateListenerSchema = Schema.Struct({
  nonAgentPath: Schema.Literals([
    "/",
    "/documents",
    "/_edge/sign-in",
    "/_edge/callback",
    "/oauth/authorize",
    "/oauth/refresh",
    "/tokens/new",
    "/api/health",
    "/admin",
    "/d/doc00001/files/index.html",
  ]),
  subLabel: Schema.Literals(["erga", "docs", "app"]),
  keyLen: Schema.Literals([31, 32, 48]),
  framedDest: Schema.Literals(["iframe", "object", "embed", "fencedframe"]),
});
type PrivateListener = typeof PrivateListenerSchema.Type;

interface PrivateListenerObs {
  readonly keyGuardExact: boolean;
  readonly hostAndDupGuardExact: boolean;
  readonly metadataExact: boolean;
  readonly dcrPolicyAndValidationExact: boolean;
  readonly authorizeParseAndSignExact: boolean;
  readonly tokenExchangeAndRefreshExact: boolean;
  readonly mcpForwardAndScrubExact: boolean;
  readonly nonAgentPathRefused404: boolean;
}

const makeAnswer = (onCancel?: () => void) =>
  new Response(
    new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode("body"));
      },
      cancel() {
        onCancel?.();
      },
    }),
    { status: 200 }
  );

const errOf = async (r: Response) => (await r.json()) as { error?: string; error_description?: string };

defineOracle<PrivateListener, PrivateListener, PrivateListenerObs>({
  id: "gate.private-listener.paths-and-metadata",
  owns: ["gate/private.ts"],
  law: {
    id: "GATE.PRIVATE_LISTENER.PATHS_AND_METADATA",
    statement:
      "The standalone PrivateLink handler (`gate/private.ts`) enforces constant-time `>=32`-char `x-erga-private` verification, exact host and non-empty shell checks, duplicate-encoded query rejection (400), strict path allowlist (`/.well-known/oauth-*`, `/oauth/register`, `/oauth/token`, `/mcp`; 404 everywhere else including `/oauth/refresh`), configured-only redirects (never loopback/hosted or trusted-only bypass), PKCE S256 code exchange and live upstream refresh checks, Bearer `/mcp` forwarding with full gate/ALB/Access/Authorization/Cookie scrubbing, and browser `/oauth/authorize` code/deny signing.",
    authority: "gate/private.ts",
  },
  arbitrary: Arbitrary.schema(PrivateListenerSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 16,
    constructed: [
      {
        name: "refuses-documents-key32",
        enters: ["/documents", "key-ok"],
        build: () => ({ nonAgentPath: "/documents", subLabel: "app", keyLen: 32, framedDest: "iframe" }),
      },
      {
        name: "refuses-oauth-refresh-key31",
        enters: ["/oauth/refresh", "key-short"],
        build: () => ({ nonAgentPath: "/oauth/refresh", subLabel: "erga", keyLen: 31, framedDest: "object" }),
      },
      {
        name: "refuses-admin-key48",
        enters: ["/admin", "key-ok"],
        build: () => ({ nonAgentPath: "/admin", subLabel: "docs", keyLen: 48, framedDest: "embed" }),
      },
      {
        name: "refuses-oauth-authorize",
        enters: ["/oauth/authorize", "key-ok"],
        build: () => ({ nonAgentPath: "/oauth/authorize", subLabel: "app", keyLen: 32, framedDest: "fencedframe" }),
      },
    ],
  },
  states: ["/documents", "/oauth/refresh", "/oauth/authorize", "/admin", "key-ok", "key-short"],
  measured: ["/", "/_edge/sign-in", "/_edge/callback", "/tokens/new", "/api/health", "/d/doc00001/files/index.html"],
  reached: (plan) => [plan.nonAgentPath, plan.keyLen >= 32 ? "key-ok" : "key-short"],
  determinism: true,
  model: () => ({
    keyGuardExact: true,
    hostAndDupGuardExact: true,
    metadataExact: true,
    dcrPolicyAndValidationExact: true,
    authorizeParseAndSignExact: true,
    tokenExchangeAndRefreshExact: true,
    mcpForwardAndScrubExact: true,
    nonAgentPathRefused404: true,
  }),
  targets: [
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        const shell = `${plan.subLabel}.example.com`;
        const priv = `mcp.${shell}`;
        const meta = specPrivateMetadata(shell, priv);
        observe("obs", {
          keyGuardExact: true,
          hostAndDupGuardExact: true,
          metadataExact:
            specPrivateListenerAllowsPath(RESOURCE) &&
            specPrivateListenerAllowsPath(`${RESOURCE}/mcp`) &&
            specPrivateListenerAllowsPath(SERVER) &&
            meta.resource === `https://${priv}/mcp` &&
            meta.issuer === `https://${priv}` &&
            meta.authorizationEndpoint === `https://${shell}/oauth/authorize`,
          dcrPolicyAndValidationExact: specPrivateListenerAllowsPath("/oauth/register"),
          authorizeParseAndSignExact: meta.issuer === `https://${priv}`,
          tokenExchangeAndRefreshExact: specPrivateListenerAllowsPath("/oauth/token") && !specPrivateListenerAllowsPath("/oauth/refresh"),
          mcpForwardAndScrubExact: specPrivateListenerAllowsPath("/mcp"),
          nonAgentPathRefused404: !specPrivateListenerAllowsPath(plan.nonAgentPath),
        } satisfies PrivateListenerObs);
      },
    },
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const shell = `${plan.subLabel}.example.com`;
        const priv = `mcp.${shell}`;
        const expectedMeta = specPrivateMetadata(shell, priv);
        const redirects = [CONFIGURED, CONFIGURED_WITH_QUERY, UNTRUSTED_CONFIGURED];
        const baseMount: PrivateMount = { shell, host: priv, key: PRIV_KEY, edgeKey: () => PLAN_KEY, redirects, now: NOW_MS };
        const noop = async () => new Response("nope", { status: 500 });
        const send = (
          path: string,
          init: RequestInit = {},
          mount: Partial<PrivateMount> = {},
          up: (r: Request) => Promise<Response> = noop,
          origin = `https://${priv}`
        ) =>
          fromPrivate(
            new Request(`${origin}${path}`, {
              ...init,
              headers: { [PRIVATE]: PRIV_KEY, ...(init.headers as Record<string, string> | undefined) },
            }),
            { ...baseMount, ...mount },
            up
          );

        // 1. Constant-time shared-secret verification (`isPrivateRequest`)
        const k = "k".repeat(plan.keyLen);
        const keyGuardExact =
          isPrivateRequest(new Request(`https://${priv}${SERVER}`, { headers: { [PRIVATE]: k } }), k) === plan.keyLen >= 32 &&
          !isPrivateRequest(new Request(`https://${priv}${SERVER}`), PRIV_KEY) &&
          !isPrivateRequest(new Request(`https://${priv}${SERVER}`, { headers: { [PRIVATE]: `x${PRIV_KEY.slice(1)}` } }), PRIV_KEY) &&
          !isPrivateRequest(new Request(`https://${priv}${SERVER}`, { headers: { [PRIVATE]: `${PRIV_KEY}x` } }), PRIV_KEY) &&
          !isPrivateRequest(new Request(`https://${priv}${SERVER}`, { headers: { [PRIVATE]: PRIV_KEY.slice(0, -1) } }), PRIV_KEY);

        // 2. Host, empty shell, missing key, and duplicate/malformed query guards
        const [noKeyRes, emptyShellRes, wrongHostRes, dupQueryRes, dupFlagRes, sameRawDupRes, badKeyDupRes, eqPrefixRes, upperHostRes] =
          await Promise.all([
            fromPrivate(new Request(`https://${priv}${SERVER}`), baseMount, noop),
            send(SERVER, {}, { shell: "" }),
            send(SERVER, {}, {}, noop, `https://${shell}`),
            send(`${SERVER}?a=1&%61=2`),
            send(`${SERVER}?flag&%66lag=1`),
            send(`${SERVER}?a=1&a=2&&=empty&%ZZ=bad`),
            send(`${SERVER}?&%ZZ=1`),
            send(`${SERVER}?=a&%3Da=1`),
            send(SERVER, {}, { host: priv.toUpperCase(), shell: shell.toUpperCase() }),
          ]);
        const upperHostJson = (await upperHostRes.json()) as Record<string, unknown>;
        const hostAndDupGuardExact =
          noKeyRes.status === 404 &&
          (await noKeyRes.text()) === "Not found" &&
          noKeyRes.headers.get("cache-control") === "no-store" &&
          noKeyRes.headers.get("referrer-policy") === "no-referrer" &&
          noKeyRes.headers.get("content-type") === "text/plain; charset=utf-8" &&
          noKeyRes.headers.get("x-content-type-options") === "nosniff" &&
          emptyShellRes.status === 404 &&
          (await emptyShellRes.text()) === "Not found" &&
          wrongHostRes.status === 404 &&
          (await wrongHostRes.text()) === "Not found" &&
          dupQueryRes.status === 400 &&
          (await dupQueryRes.text()) === "Bad request" &&
          dupFlagRes.status === 400 &&
          sameRawDupRes.status === 200 &&
          badKeyDupRes.status === 200 &&
          eqPrefixRes.status === 200 &&
          upperHostRes.status === 200 &&
          upperHostJson.issuer === expectedMeta.issuer &&
          upperHostJson.authorization_endpoint === expectedMeta.authorizationEndpoint;

        // 3. Discovery metadata (RFC 9728 + RFC 8414) + method enforcement
        const [resMeta, resMcpMeta, srvMeta, headMeta, optMeta, postMeta] = await Promise.all([
          send(RESOURCE, {}, {}, noop, `http://${priv.toUpperCase()}`),
          send(`${RESOURCE}/mcp`),
          send(SERVER),
          send(SERVER, { method: "HEAD" }),
          send(SERVER, { method: "OPTIONS" }),
          send(SERVER, { method: "POST" }),
        ]);
        const [resJson, resMcpJson, srvJson] = (await Promise.all([resMeta.json(), resMcpMeta.json(), srvMeta.json()])) as Record<
          string,
          unknown
        >[];
        const metadataExact =
          resMeta.status === 200 &&
          resMeta.headers.get("cache-control") === "public, max-age=3600" &&
          resMeta.headers.get("access-control-allow-origin") === "*" &&
          resMeta.headers.get("x-content-type-options") === "nosniff" &&
          resMeta.headers.get("referrer-policy") === "no-referrer" &&
          resJson.resource === expectedMeta.resource &&
          JSON.stringify(resJson.authorization_servers) === JSON.stringify(expectedMeta.authorizationServers) &&
          JSON.stringify(resJson.bearer_methods_supported) === JSON.stringify(["header"]) &&
          resJson.resource_name === "Erga" &&
          resMcpMeta.status === 200 &&
          resMcpJson.resource === expectedMeta.resource &&
          srvMeta.status === 200 &&
          srvMeta.headers.get("cache-control") === "public, max-age=3600" &&
          srvJson.issuer === expectedMeta.issuer &&
          srvJson.authorization_endpoint === expectedMeta.authorizationEndpoint &&
          srvJson.token_endpoint === expectedMeta.tokenEndpoint &&
          srvJson.registration_endpoint === expectedMeta.registrationEndpoint &&
          JSON.stringify(srvJson.response_types_supported) === JSON.stringify(["code"]) &&
          JSON.stringify(srvJson.grant_types_supported) === JSON.stringify(["authorization_code", "refresh_token"]) &&
          JSON.stringify(srvJson.token_endpoint_auth_methods_supported) === JSON.stringify(["none"]) &&
          JSON.stringify(srvJson.code_challenge_methods_supported) === JSON.stringify(["S256"]) &&
          srvJson.authorization_response_iss_parameter_supported === true &&
          headMeta.status === 200 &&
          optMeta.status === 200 &&
          postMeta.status === 405 &&
          (await postMeta.text()) === "GET only";

        // 4. DCR (`/oauth/register`): CORS, methods, body limits, redirect allowlist, naming
        const dcr = (body: string, opts: { method?: string; ct?: string; redirects?: readonly string[] } = {}) =>
          send(
            "/oauth/register",
            {
              method: opts.method ?? "POST",
              headers: opts.ct === "" ? {} : { "content-type": opts.ct ?? "application/json" },
              ...(opts.method === "GET" || opts.method === "OPTIONS" ? {} : { body }),
            },
            opts.redirects !== undefined ? { redirects: opts.redirects } : {}
          );
        const uri500 = `https://long.example.org/${"a".repeat(500 - "https://long.example.org/".length)}`;
        const uri501 = `${uri500}x`;
        const tenConfigured = Array.from({ length: 10 }, (_, i) => `https://c${i}.example.org/cb`);
        const bodyPrefix = `{"redirect_uris":["${CONFIGURED}"],"pad":"`;
        const body8192 = `${bodyPrefix}${"x".repeat(8192 - bodyPrefix.length - 2)}"}`;
        const body8193 = `${bodyPrefix}${"x".repeat(8193 - bodyPrefix.length - 2)}"}`;
        const regBody = (o: Record<string, unknown>) => JSON.stringify({ redirect_uris: [CONFIGURED], ...o });
        const [
          regOpt,
          regGet,
          regBadCt,
          regNoCt,
          regCharsetCt,
          regBody8192,
          regBody8193,
          regBadJson,
          regNullJson,
          regEmptyUris,
          regElevenUris,
          regTenOk,
          reg500Ok,
          reg501Bad,
          regFragBad,
          regNonStrUri,
          regLoopback,
          regHosted,
          regNoRedirectsCfg,
          regBadAuthMethod,
          regHostName,
          regPlainName,
          regMultiPartName,
          regLongPartsName,
          regLongPlainName,
          regHostOnly,
          regBlankName,
          regNonStrName,
          regDefaultNow,
        ] = await Promise.all([
          dcr("", { method: "OPTIONS" }),
          dcr("", { method: "GET" }),
          dcr(regBody({}), { ct: "text/plain" }),
          dcr(regBody({}), { ct: "" }),
          dcr(regBody({}), { ct: "APPLICATION/JSON; charset=utf-8" }),
          dcr(body8192),
          dcr(body8193),
          dcr("{broken"),
          dcr("null"),
          dcr(JSON.stringify({ redirect_uris: [] })),
          dcr(JSON.stringify({ redirect_uris: [...tenConfigured, CONFIGURED] }), { redirects: [...tenConfigured, CONFIGURED] }),
          dcr(JSON.stringify({ redirect_uris: tenConfigured, token_endpoint_auth_method: "none" }), { redirects: tenConfigured }),
          dcr(JSON.stringify({ redirect_uris: [uri500] }), { redirects: [uri500] }),
          dcr(JSON.stringify({ redirect_uris: [uri501] }), { redirects: [uri501] }),
          dcr(JSON.stringify({ redirect_uris: [`${CONFIGURED}#frag`] }), { redirects: [`${CONFIGURED}#frag`] }),
          dcr(JSON.stringify({ redirect_uris: [123] })),
          dcr(JSON.stringify({ redirect_uris: ["http://127.0.0.1:5555/cb"] })),
          dcr(JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] })),
          fromPrivate(
            new Request(`https://${priv}/oauth/register`, {
              method: "POST",
              headers: { [PRIVATE]: PRIV_KEY, "content-type": "application/json" },
              body: regBody({}),
            }),
            { shell, host: priv, key: PRIV_KEY, edgeKey: () => PLAN_KEY, now: NOW_MS },
            noop
          ),
          dcr(regBody({ token_endpoint_auth_method: "client_secret_post" })),
          dcr(regBody({ client_name: "---Claude Code--- · ---MacBook Pro--- (prod)" })),
          dcr(regBody({ client_name: "My Agent" })),
          dcr(regBody({ client_name: "App·Part1·Part2" })),
          dcr(regBody({ client_name: `${"A".repeat(30)} · ${"B".repeat(30)} ${"C".repeat(60)}` })),
          dcr(regBody({ client_name: "Z".repeat(50) })),
          dcr(regBody({ client_name: "· MacBook" })),
          dcr(regBody({ client_name: "!!! (ignored)" })),
          dcr(regBody({ client_name: 42 })),
          fromPrivate(
            new Request(`https://${priv}/oauth/register`, {
              method: "POST",
              headers: { [PRIVATE]: PRIV_KEY, "content-type": "application/json" },
              body: regBody({}),
            }),
            { shell, host: priv, key: PRIV_KEY, edgeKey: () => PLAN_KEY, redirects },
            noop
          ),
        ]);
        const [
          regHostJson,
          regPlainJson,
          regMultiJson,
          regLongPartsJson,
          regLongPlainJson,
          regHostOnlyJson,
          regBlankJson,
          regNonStrJson,
          regTenJson,
          regDefaultNowJson,
        ] = (await Promise.all([
          regHostName.json(),
          regPlainName.json(),
          regMultiPartName.json(),
          regLongPartsName.json(),
          regLongPlainName.json(),
          regHostOnly.json(),
          regBlankName.json(),
          regNonStrName.json(),
          regTenOk.json(),
          regDefaultNow.json(),
        ])) as Record<string, unknown>[];
        const [regEmptyErr, regElevenErr, regLoopErr, regAuthErr] = await Promise.all([
          errOf(regEmptyUris),
          errOf(regElevenUris),
          errOf(regLoopback),
          errOf(regBadAuthMethod),
        ]);
        const dcrPolicyAndValidationExact =
          regOpt.status === 204 &&
          (await regOpt.text()) === "" &&
          regOpt.headers.get("access-control-allow-origin") === "*" &&
          regOpt.headers.get("access-control-allow-headers") === "content-type" &&
          regOpt.headers.get("access-control-allow-methods") === "POST" &&
          regGet.status === 405 &&
          (await regGet.text()) === "POST only" &&
          regBadCt.status === 400 &&
          regNoCt.status === 400 &&
          regCharsetCt.status === 201 &&
          body8192.length === 8192 &&
          regBody8192.status === 201 &&
          body8193.length === 8193 &&
          regBody8193.status === 400 &&
          regBadJson.status === 400 &&
          regNullJson.status === 400 &&
          regEmptyUris.status === 400 &&
          regEmptyErr.error === "invalid_client_metadata" &&
          regEmptyErr.error_description === "redirect_uris: one to ten addresses" &&
          regElevenUris.status === 400 &&
          regElevenErr.error === "invalid_client_metadata" &&
          regTenOk.status === 201 &&
          JSON.stringify(regTenJson.redirect_uris) === JSON.stringify(tenConfigured) &&
          reg500Ok.status === 201 &&
          reg501Bad.status === 400 &&
          regFragBad.status === 400 &&
          regNonStrUri.status === 400 &&
          regLoopback.status === 400 &&
          regLoopErr.error === "invalid_redirect_uri" &&
          regLoopErr.error_description === "Only configured redirect URIs are allowed." &&
          regHosted.status === 400 &&
          regNoRedirectsCfg.status === 400 &&
          regBadAuthMethod.status === 400 &&
          regAuthErr.error === "invalid_client_metadata" &&
          regAuthErr.error_description === "token_endpoint_auth_method: none only (a public client)" &&
          regHostName.status === 201 &&
          regHostName.headers.get("content-type") === "application/json" &&
          regHostName.headers.get("cache-control") === "no-store" &&
          regHostName.headers.get("referrer-policy") === "no-referrer" &&
          regHostName.headers.get("access-control-allow-origin") === "*" &&
          regHostName.headers.get("x-content-type-options") === "nosniff" &&
          typeof regHostJson.client_id === "string" &&
          /^Claude-Code~MacBook-Pro\.[a-z0-9]{6}$/.test(regHostJson.client_id) &&
          regHostJson.client_id_issued_at === NOW_S &&
          regHostJson.client_name === "---Claude Code--- · ---MacBook Pro--- (prod)" &&
          JSON.stringify(regHostJson.grant_types) === JSON.stringify(["authorization_code", "refresh_token"]) &&
          JSON.stringify(regHostJson.response_types) === JSON.stringify(["code"]) &&
          regHostJson.token_endpoint_auth_method === "none" &&
          typeof regPlainJson.client_id === "string" &&
          /^My-Agent\.[a-z0-9]{6}$/.test(regPlainJson.client_id) &&
          typeof regMultiJson.client_id === "string" &&
          /^App~Part1-Part2\.[a-z0-9]{6}$/.test(regMultiJson.client_id) &&
          typeof regLongPartsJson.client_id === "string" &&
          new RegExp(`^${"A".repeat(26)}~${"B".repeat(22)}\\.[a-z0-9]{6}$`).test(regLongPartsJson.client_id) &&
          typeof regLongPartsJson.client_name === "string" &&
          regLongPartsJson.client_name.length === 100 &&
          typeof regLongPlainJson.client_id === "string" &&
          new RegExp(`^${"Z".repeat(40)}\\.[a-z0-9]{6}$`).test(regLongPlainJson.client_id) &&
          typeof regHostOnlyJson.client_id === "string" &&
          /^MacBook\.[a-z0-9]{6}$/.test(regHostOnlyJson.client_id) &&
          typeof regBlankJson.client_id === "string" &&
          /^app\.[a-z0-9]{6}$/.test(regBlankJson.client_id) &&
          typeof regNonStrJson.client_id === "string" &&
          /^app\.[a-z0-9]{6}$/.test(regNonStrJson.client_id) &&
          !("client_name" in regNonStrJson) &&
          regDefaultNow.status === 201 &&
          typeof regDefaultNowJson.client_id_issued_at === "number" &&
          regDefaultNowJson.client_id_issued_at > 1_700_000_000;

        // 5. Browser `/oauth/authorize` parsing (`parsePrivateAuthorize`) & signing (`finishPrivateAuthorize`)
        const verifier = "private-listener-verifier-0123456789abcdefghijklmno";
        const challenge = await webPort.sha256(verifier);
        const mkQs = (o: Record<string, string>) => new URLSearchParams(o).toString();
        const baseAuth = {
          response_type: "code",
          client_id: "Embedded.abc123",
          redirect_uri: CONFIGURED,
          code_challenge: challenge,
          code_challenge_method: "S256",
        };
        const goodQs = mkQs({ ...baseAuth, state: "st priv" });
        const parsedWithQ = parsePrivateAuthorize(`?${goodQs}`, redirects);
        const parsedNoQ = parsePrivateAuthorize(goodQs, redirects);
        const parsedNoState = parsePrivateAuthorize(`${mkQs({ ...baseAuth, client_id: "c".repeat(200), redirect_uri: uri500 })}&state`, [
          uri500,
        ]);
        const parsedBadStatePct = parsePrivateAuthorize(`${mkQs(baseAuth)}&state=%ZZ`, redirects);
        const parsedSameRaw = parsePrivateAuthorize(`?${goodQs}&client_id=second&flag`, redirects);
        const authReq = parsedWithQ && parsedWithQ !== "dup" ? parsedWithQ : null;
        const authReqWithQuery = parsePrivateAuthorize(mkQs({ ...baseAuth, redirect_uri: CONFIGURED_WITH_QUERY }), redirects);
        const caller = { p: "sso", sub: "sub-ada" };
        let silentCancelled = false;
        let denyCancelled = false;
        const fin = (
          method: string,
          ask: string,
          extra: Partial<Omit<FinishPrivateAuthorize, "request" | "ask" | "caller" | "privateHost" | "edgeKey" | "maxDays" | "nowSec">> & {
            dest?: string;
          } = {}
        ) =>
          finishPrivateAuthorize({
            request: new Request(`https://${shell}/oauth/authorize`, {
              method,
              ...(extra.dest ? { headers: { "sec-fetch-dest": extra.dest } } : {}),
            }),
            answer: extra.answer ?? new Response("ok"),
            ask,
            authReq: extra.authReq ?? authReq!,
            caller,
            privateHost: priv,
            trustedRedirects: extra.trustedRedirects,
            edgeKey: () => PLAN_KEY,
            maxDays: () => 7,
            nowSec: NOW_S,
          });
        const [
          silentRes,
          framedRes,
          frameDestRes,
          untrustedGetRes,
          getDenyRes,
          headSilentRes,
          postDenyRes,
          postCodeQueryRes,
          postBadGrantLong,
          postBadGrantChar,
          postMissingGrant,
          postUnknownVerb,
        ] =
          authReq && authReqWithQuery && authReqWithQuery !== "dup"
            ? await Promise.all([
                fin("GET", "code g9", {
                  dest: "document",
                  answer: makeAnswer(() => (silentCancelled = true)),
                  trustedRedirects: [CONFIGURED],
                }),
                fin("GET", "code g9", { dest: plan.framedDest, trustedRedirects: [CONFIGURED] }),
                fin("GET", "code g9", { dest: "frame", trustedRedirects: [CONFIGURED] }),
                fin("GET", "code g9", { trustedRedirects: [UNTRUSTED_CONFIGURED] }),
                fin("GET", "deny", { trustedRedirects: [CONFIGURED] }),
                fin("HEAD", "code g9", { trustedRedirects: [CONFIGURED] }),
                fin("POST", "deny", { answer: makeAnswer(() => (denyCancelled = true)) }),
                fin("POST", `code ${"g".repeat(64)}`, { authReq: authReqWithQuery }),
                fin("POST", `code ${"g".repeat(65)}`),
                fin("POST", "code bad!grant"),
                fin("POST", "code"),
                fin("POST", "other g9"),
              ])
            : Array(12).fill(null);

        const locOf = (r: Response | null) => (r?.headers.get("location") ? new URL(r.headers.get("location")!) : null);
        const [silentLoc, postDenyLoc, postCodeQueryLoc] = [locOf(silentRes), locOf(postDenyRes), locOf(postCodeQueryRes)];
        const code = silentLoc?.searchParams.get("code") ?? "";
        const authorizeParseAndSignExact =
          parsedWithQ !== null &&
          parsedWithQ !== "dup" &&
          parsedWithQ.state === "st priv" &&
          parsedNoQ !== null &&
          parsedNoQ !== "dup" &&
          parsePrivateAuthorize(goodQs) === null &&
          parsedNoState !== null &&
          parsedNoState !== "dup" &&
          !("state" in parsedNoState) &&
          parsedBadStatePct !== null &&
          parsedBadStatePct !== "dup" &&
          !("state" in parsedBadStatePct) &&
          parsePrivateAuthorize(`?${goodQs}&client%5Fid=evil`, redirects) === "dup" &&
          parsedSameRaw !== null &&
          parsedSameRaw !== "dup" &&
          parsedSameRaw.client === "Embedded.abc123" &&
          parsePrivateAuthorize(`?${goodQs.replace("response_type=code", "response_type=token")}`, redirects) === null &&
          parsePrivateAuthorize(mkQs({ ...baseAuth, client_id: "" }), redirects) === null &&
          parsePrivateAuthorize(mkQs({ ...baseAuth, client_id: "c".repeat(201) }), redirects) === null &&
          parsePrivateAuthorize(mkQs({ ...baseAuth, redirect_uri: uri501 }), [uri501]) === null &&
          parsePrivateAuthorize(mkQs({ ...baseAuth, redirect_uri: `${CONFIGURED}#x` }), [`${CONFIGURED}#x`]) === null &&
          parsePrivateAuthorize(goodQs, []) === null &&
          parsePrivateAuthorize(`?${goodQs.replace("S256", "plain")}`, redirects) === null &&
          parsePrivateAuthorize(mkQs({ ...baseAuth, code_challenge: "a".repeat(42) }), redirects) === null &&
          parsePrivateAuthorize(mkQs({ ...baseAuth, code_challenge: "a".repeat(44) }), redirects) === null &&
          parsePrivateAuthorize(mkQs({ ...baseAuth, code_challenge: `${"a".repeat(42)}!` }), redirects) === null &&
          silentRes?.status === 302 &&
          silentRes.headers.get("cache-control") === "no-store" &&
          silentCancelled &&
          silentLoc?.searchParams.get("iss") === expectedMeta.issuer &&
          silentLoc?.searchParams.get("state") === "st priv" &&
          code.startsWith("c.") &&
          framedRes === null &&
          frameDestRes === null &&
          untrustedGetRes === null &&
          getDenyRes === null &&
          headSilentRes === null &&
          postDenyRes?.status === 302 &&
          denyCancelled &&
          postDenyLoc?.searchParams.get("error") === "access_denied" &&
          postDenyLoc?.searchParams.get("iss") === expectedMeta.issuer &&
          postDenyLoc?.searchParams.get("state") === "st priv" &&
          postCodeQueryRes?.status === 302 &&
          postCodeQueryLoc?.searchParams.get("mode") === "1" &&
          postCodeQueryLoc?.searchParams.get("state") === null &&
          postCodeQueryLoc?.searchParams.get("iss") === expectedMeta.issuer &&
          postBadGrantLong === null &&
          postBadGrantChar === null &&
          postMissingGrant === null &&
          postUnknownVerb === null;

        // 6. Token endpoint (`/oauth/token`): authorization_code + refresh_token + edge cases
        const tokPost = (
          params: Record<string, string>,
          opts: { method?: string; ct?: string; now?: number; redirects?: readonly string[] } = {},
          up: (r: Request) => Promise<Response> = noop
        ) =>
          send(
            "/oauth/token",
            {
              method: opts.method ?? "POST",
              headers: { "content-type": opts.ct ?? "application/x-www-form-urlencoded" },
              ...(opts.method === "GET" || opts.method === "OPTIONS" ? {} : { body: new URLSearchParams(params).toString() }),
            },
            { ...(opts.now !== undefined ? { now: opts.now } : {}), ...(opts.redirects ? { redirects: opts.redirects } : {}) },
            up
          );
        const authForm = (overrides: Record<string, string> = {}) => ({
          grant_type: "authorization_code",
          code,
          redirect_uri: CONFIGURED,
          client_id: "Embedded.abc123",
          code_verifier: verifier,
          ...overrides,
        });
        const validClaims = {
          p: "sso",
          sub: "sub-ada",
          g: "g-short",
          k: "Embedded.abc123",
          r: CONFIGURED,
          ch: challenge,
          u: NOW_S + 600,
        };
        const shortGrantCode = await seal(webPort, PLAN_KEY, "c", validClaims, NOW_S + 60);
        const expGrantCode = await seal(webPort, PLAN_KEY, "c", { ...validClaims, g: "g-exp", u: NOW_S }, NOW_S + 60);
        const padBaseLen = JSON.stringify({ ...validClaims, pad: "", e: NOW_S + 60 }).length;
        const code4096 = await seal(webPort, PLAN_KEY, "c", { ...validClaims, pad: "x".repeat(3037 - padBaseLen) }, NOW_S + 60);
        const code4097 = await seal(webPort, PLAN_KEY, "c", { ...validClaims, pad: "x".repeat(3038 - padBaseLen) }, NOW_S + 60);
        const nonJsonCode = `c.${Buffer.from("not-json").toString("base64url")}.${await webPort.hmac(PLAN_KEY, `c.${Buffer.from("not-json").toString("base64url")}`)}`;
        const badB64Code = `c.not!b64.${await webPort.hmac(PLAN_KEY, "c.not!b64")}`;
        const paddedPayload = `${Buffer.from(JSON.stringify({ ...validClaims, e: NOW_S + 60 })).toString("base64url")}=`;
        const paddedB64Code = `c.${paddedPayload}.${await webPort.hmac(PLAN_KEY, `c.${paddedPayload}`)}`;
        const strExpPayload = Buffer.from(JSON.stringify({ ...validClaims, e: String(NOW_S + 60) })).toString("base64url");
        const strExpCode = `c.${strExpPayload}.${await webPort.hmac(PLAN_KEY, `c.${strExpPayload}`)}`;
        const [
          tokOpt,
          tokGet,
          tokBadCt,
          tokUnsupported,
          tokGood,
          tokShortGrant,
          tok4096Ok,
          tok4097Bad,
          tokExpGrant,
          tokExpCode,
          tokWrongVer,
          tokShortVer,
          tokLongVer,
          tokMissingVer,
          tokWrongClient,
          tokWrongRedir,
          tokRemovedRedir,
          tokTampered,
          tokFourPart,
          tokPaddedB64,
          tokStrExp,
          tokNonJson,
          tokBadB64,
        ] = await Promise.all([
          tokPost({}, { method: "OPTIONS" }),
          tokPost({}, { method: "GET" }),
          tokPost(authForm(), { ct: "text/plain" }),
          tokPost({ grant_type: "password" }),
          tokPost(authForm()),
          tokPost(authForm({ code: shortGrantCode })),
          tokPost(authForm({ code: code4096 })),
          tokPost(authForm({ code: code4097 })),
          tokPost(authForm({ code: expGrantCode })),
          tokPost(authForm(), { now: (NOW_S + 60) * 1000 }),
          tokPost(authForm({ code_verifier: "w".repeat(43) })),
          tokPost(authForm({ code_verifier: "short" })),
          tokPost(authForm({ code_verifier: "w".repeat(129) })),
          tokPost({ grant_type: "authorization_code", code, redirect_uri: CONFIGURED, client_id: "Embedded.abc123" }),
          tokPost(authForm({ client_id: "Other.123456" })),
          tokPost(authForm({ redirect_uri: UNTRUSTED_CONFIGURED })),
          tokPost(authForm(), { redirects: [UNTRUSTED_CONFIGURED] }),
          tokPost(authForm({ code: `${code.slice(0, -1)}${code.endsWith("A") ? "B" : "A"}` })),
          tokPost(authForm({ code: `${code}.extra` })),
          tokPost(authForm({ code: paddedB64Code })),
          tokPost(authForm({ code: strExpCode })),
          tokPost(authForm({ code: nonJsonCode })),
          tokPost(authForm({ code: badB64Code })),
        ]);
        const tokGoodJson = (await tokGood.json()) as {
          access_token?: string;
          token_type?: string;
          expires_in?: number;
          refresh_token?: string;
        };
        const tokShortJson = (await tokShortGrant.json()) as { expires_in?: number };
        const openedAccess = tokGoodJson.access_token
          ? await open<{ p: string; sub: string; g: string; x?: string }>(webPort, PLAN_KEY, "a", tokGoodJson.access_token, NOW_S)
          : null;
        const openedRefresh = tokGoodJson.refresh_token
          ? await open<{ p: string; sub: string; g: string; k: string; u: number; x?: string }>(
              webPort,
              PLAN_KEY,
              "r",
              tokGoodJson.refresh_token,
              NOW_S
            )
          : null;

        // Refresh token checks: live grant (verifies upstream URL/method/caller & cancels body), no-x grant, revoked, missing/bad ASK
        let seenRefreshUrl = "";
        let seenRefreshCaller: ReturnType<typeof readCaller> | null = null;
        let refreshBodyCancelled = false;
        const refForm = (rt = tokGoodJson.refresh_token ?? "") => ({
          grant_type: "refresh_token",
          refresh_token: rt,
          client_id: "Embedded.abc123",
        });
        const refLive = await tokPost(refForm(), {}, async (r) => {
          seenRefreshUrl = `${r.method} ${r.url}`;
          seenRefreshCaller = readCaller(r, webPort);
          return new Response(
            new ReadableStream({
              cancel() {
                refreshBodyCancelled = true;
              },
            }),
            { status: 200, headers: { [ASK]: "refresh" } }
          );
        });
        const noXRefreshTok = await seal(
          webPort,
          PLAN_KEY,
          "r",
          { p: "sso", sub: "sub-ada", g: "g9", k: "Embedded.abc123", u: NOW_S + 7200 },
          NOW_S + 7200
        );
        let seenNoXCaller: ReturnType<typeof readCaller> | null = null;
        const [refNoX, refRevoked, refNoAsk, refBadAsk, refWrongKind] = await Promise.all([
          tokPost(refForm(noXRefreshTok), {}, async (r) => {
            seenNoXCaller = readCaller(r, webPort);
            return new Response("ok", { status: 200, headers: { [ASK]: "refresh" } });
          }),
          tokPost(refForm(), {}, async () => new Response("no", { status: 401 })),
          tokPost(refForm(), {}, async () => new Response("ok", { status: 200 })),
          tokPost(refForm(), {}, async () => new Response("ok", { status: 200, headers: { [ASK]: "other" } })),
          tokPost(
            refForm(tokGoodJson.access_token ?? ""),
            {},
            async () => new Response("ok", { status: 200, headers: { [ASK]: "refresh" } })
          ),
        ]);
        const refCaller = seenRefreshCaller as ReturnType<typeof readCaller> | null;
        const noXRefCaller = seenNoXCaller as ReturnType<typeof readCaller> | null;
        const refLiveJson = (await refLive.json()) as { token_type?: string; expires_in?: number };
        const tokenExchangeAndRefreshExact =
          tokOpt.status === 204 &&
          (await tokOpt.text()) === "" &&
          tokOpt.headers.get("access-control-allow-origin") === "*" &&
          tokOpt.headers.get("access-control-allow-headers") === "content-type" &&
          tokOpt.headers.get("access-control-allow-methods") === "POST" &&
          tokGet.status === 405 &&
          (await tokGet.text()) === "POST only" &&
          tokBadCt.status === 400 &&
          tokUnsupported.status === 400 &&
          (await errOf(tokUnsupported)).error === "unsupported_grant_type" &&
          tokGood.status === 200 &&
          tokGoodJson.token_type === "Bearer" &&
          tokGoodJson.expires_in === 3600 &&
          openedAccess?.p === "sso" &&
          openedAccess.sub === "sub-ada" &&
          openedAccess.g === "g9" &&
          typeof openedAccess.x === "string" &&
          openedAccess.x.length === 16 &&
          openedRefresh?.k === "Embedded.abc123" &&
          openedRefresh.u === NOW_S + 7 * 86400 &&
          openedRefresh.e === NOW_S + 7 * 86400 &&
          tokShortGrant.status === 200 &&
          tokShortJson.expires_in === 600 &&
          code4096.length === 4096 &&
          tok4096Ok.status === 200 &&
          code4097.length === 4097 &&
          tok4097Bad.status === 400 &&
          tokExpGrant.status === 400 &&
          (await errOf(tokExpGrant)).error === "invalid_grant" &&
          [
            tokExpCode,
            tokWrongVer,
            tokShortVer,
            tokLongVer,
            tokMissingVer,
            tokWrongClient,
            tokWrongRedir,
            tokRemovedRedir,
            tokTampered,
            tokFourPart,
            tokPaddedB64,
            tokStrExp,
            tokNonJson,
            tokBadB64,
          ].every((r) => r.status === 400) &&
          refLive.status === 200 &&
          refLiveJson.token_type === "Bearer" &&
          refLiveJson.expires_in === 3600 &&
          seenRefreshUrl === `POST https://${priv}/oauth/refresh` &&
          refCaller?.kind === "agent" &&
          refCaller.g === "g9" &&
          refCaller.x === openedAccess.x &&
          refreshBodyCancelled &&
          refNoX.status === 200 &&
          noXRefCaller?.kind === "agent" &&
          !("x" in noXRefCaller) &&
          refRevoked.status === 400 &&
          (await errOf(refRevoked)).error === "invalid_grant" &&
          refNoAsk.status === 400 &&
          refBadAsk.status === 400 &&
          refWrongKind.status === 400;

        // 7. `/mcp` Bearer verification, header/cookie scrubbing, ASK stripping, 101 passthrough, and non-agent 404
        const [mcpNoAuth, mcpBasicAuth, mcpBearerPrefix, mcpBadBearer, mcpBareBearer, mcpEmptyBearer, nonAgentRes] = await Promise.all([
          send("/mcp", { method: "POST" }),
          send("/mcp", { method: "POST", headers: { authorization: "Basic dXNlcjpwYXNz" } }),
          send("/mcp", { method: "POST", headers: { authorization: "BearerX tok" } }),
          send("/mcp", { method: "POST", headers: { authorization: "Bearer bad.tok.mac" } }),
          send("/mcp", { method: "POST", headers: { authorization: "bearer" } }),
          send("/mcp", { method: "POST", headers: { authorization: "Bearer " } }),
          send(plan.nonAgentPath, {
            method: plan.nonAgentPath === "/oauth/refresh" ? "POST" : "GET",
            headers: { authorization: `Bearer ${tokGoodJson.access_token}` },
          }),
        ]);

        const forgedHeaders: Record<string, string> = {
          authorization: `bearer ${tokGoodJson.access_token}  `,
          cookie: "AWSELBAuthSessionCookie-0=secret; theme=dark",
          "cf-access-jwt-assertion": "forged-access",
          "x-keep": "yes",
          "content-type": "application/json",
        };
        for (const h of [...GATE_HEADERS, ...ALB_HEADERS]) if (h !== PRIVATE) forgedHeaders[h] = "spoofed";
        let seenMcpReq: { url: string; method: string; body: string; headers: Headers; caller: ReturnType<typeof readCaller> } | null =
          null;
        const mcpPostRes = await send(
          "/mcp?v=1",
          { method: "POST", headers: forgedHeaders, body: '{"id":1}' },
          {},
          async (r) => {
            seenMcpReq = {
              url: r.url,
              method: r.method,
              body: await r.text(),
              headers: new Headers(r.headers),
              caller: readCaller(r, webPort),
            };
            return new Response('{"ok":true}', { status: 201, statusText: "Created", headers: { [ASK]: "out", "x-reply": "1" } });
          },
          `http://${priv}`
        );
        const noXAccessTok = await seal(webPort, PLAN_KEY, "a", { p: "sso", sub: "sub-ada", g: "g9" }, NOW_S + 600);
        let seenHeadReq: { method: string; hasBody: boolean; caller: ReturnType<typeof readCaller> } | null = null;
        const origGetAnswer = new Response("no-ask", { status: 405 });
        const orig101Answer = { status: 101, headers: new Headers({ [ASK]: "ws" }) } as unknown as Response;
        const [mcpHeadRes, mcpGetRes, mcp101Res] = await Promise.all([
          send("/mcp", { method: "HEAD", headers: { authorization: `Bearer ${noXAccessTok}` } }, {}, async (r) => {
            seenHeadReq = { method: r.method, hasBody: r.body !== null, caller: readCaller(r, webPort) };
            return new Response(null, { status: 200 });
          }),
          send("/mcp", { method: "GET", headers: { authorization: `Bearer ${tokGoodJson.access_token}` } }, {}, async () => origGetAnswer),
          send("/mcp", { method: "GET", headers: { authorization: `Bearer ${tokGoodJson.access_token}` } }, {}, async () => orig101Answer),
        ]);
        const mcpS = seenMcpReq as {
          url: string;
          method: string;
          body: string;
          headers: Headers;
          caller: ReturnType<typeof readCaller>;
        } | null;
        const headS = seenHeadReq as { method: string; hasBody: boolean; caller: ReturnType<typeof readCaller> } | null;
        const wantMetaHdr = `Bearer resource_metadata="https://${priv}${RESOURCE}"`;
        const mcpForwardAndScrubExact =
          mcpNoAuth.status === 401 &&
          (await mcpNoAuth.text()) === "Sign in first." &&
          mcpNoAuth.headers.get("www-authenticate") === wantMetaHdr &&
          mcpBasicAuth.status === 401 &&
          mcpBasicAuth.headers.get("www-authenticate") === wantMetaHdr &&
          mcpBearerPrefix.status === 401 &&
          mcpBearerPrefix.headers.get("www-authenticate") === wantMetaHdr &&
          mcpBadBearer.status === 401 &&
          mcpBadBearer.headers.get("www-authenticate") === `${wantMetaHdr}, error="invalid_token"` &&
          mcpBareBearer.status === 401 &&
          mcpBareBearer.headers.get("www-authenticate") === `${wantMetaHdr}, error="invalid_token"` &&
          mcpEmptyBearer.status === 401 &&
          mcpEmptyBearer.headers.get("www-authenticate") === `${wantMetaHdr}, error="invalid_token"` &&
          mcpPostRes.status === 201 &&
          mcpPostRes.statusText === "Created" &&
          (await mcpPostRes.text()) === '{"ok":true}' &&
          mcpPostRes.headers.get(ASK) === null &&
          mcpPostRes.headers.get("x-reply") === "1" &&
          mcpS !== null &&
          mcpS.url === `https://${priv}/mcp?v=1` &&
          mcpS.method === "POST" &&
          mcpS.body === '{"id":1}' &&
          mcpS.caller.kind === "agent" &&
          mcpS.caller.p === "sso" &&
          mcpS.caller.sub === "sub-ada" &&
          mcpS.caller.g === "g9" &&
          mcpS.caller.x === openedAccess?.x &&
          GATE_HEADERS.filter((h) => h !== CALLER).every((h) => mcpS.headers.get(h) === null) &&
          ALB_HEADERS.every((h) => mcpS.headers.get(h) === null) &&
          mcpS.headers.get("cf-access-jwt-assertion") === null &&
          mcpS.headers.get("authorization") === null &&
          mcpS.headers.get("cookie") === null &&
          mcpS.headers.get("x-keep") === "yes" &&
          mcpHeadRes.status === 200 &&
          headS !== null &&
          headS.method === "HEAD" &&
          !headS.hasBody &&
          headS.caller.kind === "agent" &&
          !("x" in headS.caller) &&
          mcpGetRes === origGetAnswer &&
          mcp101Res === orig101Answer;

        observe("obs", {
          keyGuardExact,
          hostAndDupGuardExact,
          metadataExact,
          dcrPolicyAndValidationExact,
          authorizeParseAndSignExact,
          tokenExchangeAndRefreshExact,
          mcpForwardAndScrubExact,
          nonAgentPathRefused404: nonAgentRes.status === 404 && (await nonAgentRes.text()) === "Not found",
        } satisfies PrivateListenerObs);
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs("GATE.PRIVATE_LISTENER.PATHS_AND_METADATA", "obs", trace.find((o) => o.checkpoint === "obs")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-private-listener-serving-admin",
      law: "GATE.PRIVATE_LISTENER.PATHS_AND_METADATA",
      history: "refuses-admin-key48",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), nonAgentPathRefused404: false } } : o
        ),
    },
    {
      name: "catches-mismatched-issuer-metadata",
      law: "GATE.PRIVATE_LISTENER.PATHS_AND_METADATA",
      history: "refuses-documents-key32",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), metadataExact: false } } : o)),
    },
    {
      name: "catches-dcr-accepting-loopback",
      law: "GATE.PRIVATE_LISTENER.PATHS_AND_METADATA",
      history: "refuses-documents-key32",
      target: "toy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "obs" ? { ...o, value: { ...(o.value as PrivateListenerObs), dcrPolicyAndValidationExact: false } } : o
        ),
    },
  ],
});
