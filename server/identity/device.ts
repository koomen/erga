// Device authorization for CLI and bridge sign-in (RFC 8628 over Erga's PKCE OAuth flow).
//
// DEPRECATION PLAN: RFC 8628 device flow (/oauth/device_authorization, /oauth/device_authorization/poll, /oauth/device,
// and the non-Access branch of /oauth/device/done) is kept working for one release with a deprecation notice in
// `erga-bridge`, then scheduled for deletion in the release after (replacing with standard PKCE loopback / paste-token
// login). Keep `GET /oauth/device/done` for Cloudflare Access remote PKCE sign-in when deleting the device flow.
//
//   POST /oauth/device_authorization       an unauthenticated client starts a sign-in with its client_id and
//                                          PKCE challenge, getting a short user_code and verification URL
//   GET  /oauth/device[?user_code=...]     a signed-in person opens this URL in any browser, sees the code and
//                                          expiry countdown, and submits Approve or Deny to /oauth/authorize
//   GET  /oauth/device/done?code=&state=   the gate redirects the person's browser here with the PKCE-bound code;
//                                          we attach it to the matching pending device_codes row and show Connected
//   POST /oauth/device_authorization/poll  the client polls until approved, receives the one-time PKCE code,
//                                          and exchanges it with its code_verifier at /oauth/token

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { clientLabel, DEVICE_DONE } from "../../gate/core.ts";
import { esc } from "../../shared/html.ts";
import { call, ctx, html, json, NO_STORE, type Route, text } from "../http.ts";
import { appPage, inlineScript, inlineStyle, pageBars, signInFirst } from "../pages/index.ts";
import { alreadyUsedCard, cmdBox, formatCountdown, isBridgeClient, timedOutCard } from "./authorize.ts";
import { formatUserCode } from "./grants.ts";
import { agentModeOf, isAccessMode } from "./mode.ts";
import { makerOf } from "./tokens-page.ts";

const B64_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

const StartBody = Schema.Struct({
  client_id: Schema.String,
  code_challenge: Schema.String,
  code_challenge_method: Schema.Literal("S256"),
});

const PollBody = Schema.Struct({
  device_code: Schema.String,
  client_id: Schema.String,
});

/** Reads a JSON or URL-encoded form POST body into a plain object; null if malformed. */
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await request.text().catch(() => "");
  if (!raw || raw.length > 8192) return null;
  const type = request.headers.get("content-type") ?? "";
  if (/^application\/json\b/i.test(type)) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed == "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  const params = new URLSearchParams(raw);
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of params) if (!(k in out)) out[k] = v;
  return out;
}

const page = (session: Parameters<typeof pageBars>[0], body: string) =>
  appPage(
    "Approve an agent",
    inlineStyle("tokens"),
    `${pageBars(session, [{ label: "Approve an agent" }], { agent: false })}<main>
  <header><div><h1>Approve an agent</h1></div></header>
  ${body}
</main>`
  );

const codeForm = (value = "", error = "") => {
  const notice = error ? `<p class="notice error">${esc(error)}</p>` : "";
  return `${notice}<section class="card approve"><h2>Open the sign-in link from your terminal</h2>
<p>To approve an agent, open the full verification URL printed in your terminal.</p>
<form method="get" action="/oauth/device"><label class="field"><span>Verification code</span><input type="text" name="code" value="${esc(value)}" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore required autofocus></label><div class="buttons"><button class="new" type="submit">Continue</button></div></form></section>`;
};

/** POST /oauth/device_authorization: starts a remote device-code sign-in (stateless: zero DB writes). */
export const deviceStart: Route = Effect.gen(function* () {
  const { request, platform, url } = yield* ctx;
  if (isAccessMode(platform.signIn) || agentModeOf(platform) != "oauth") return text("Not found", 404, NO_STORE);
  const raw = yield* call(() => readBody(request));
  const parsed = raw ? Schema.decodeUnknownOption(StartBody)(raw) : null;
  if (!parsed || parsed._tag != "Some") {
    return json(
      { error: "invalid_request", error_description: "client_id, code_challenge, and code_challenge_method=S256 are required." },
      400,
      NO_STORE
    );
  }
  const { client_id, code_challenge } = parsed.value;
  if (!client_id || client_id.length > 200 || !B64_CHALLENGE.test(code_challenge)) {
    return json({ error: "invalid_request", error_description: "Invalid client_id or S256 code_challenge." }, 400, NO_STORE);
  }
  const started = yield* call(() => platform.grants.startDevice(platform.secret, client_id, code_challenge));
  const verificationUri = `${url.origin}/oauth/device`;
  return json(
    {
      device_code: started.deviceCode,
      user_code: started.userCode,
      verification_uri: verificationUri,
      verification_uri_complete: `${verificationUri}?code=${encodeURIComponent(started.verifyCode)}`,
      expires_in: started.expiresIn,
      interval: started.interval,
    },
    200,
    NO_STORE
  );
});

/** POST /oauth/device_authorization/poll: checks whether the human approved the device code. */
export const devicePoll: Route = Effect.gen(function* () {
  const { request, platform, url } = yield* ctx;
  if (isAccessMode(platform.signIn) || agentModeOf(platform) != "oauth") return text("Not found", 404, NO_STORE);
  const raw = yield* call(() => readBody(request));
  const parsed = raw ? Schema.decodeUnknownOption(PollBody)(raw) : null;
  if (!parsed || parsed._tag != "Some" || !parsed.value.device_code || !parsed.value.client_id) {
    return json({ error: "invalid_request" }, 400, NO_STORE);
  }
  const polled = yield* call(() => platform.grants.pollDevice(platform.secret, parsed.value.device_code, parsed.value.client_id));
  if (polled.status == "approved") {
    return json({ code: polled.code, redirect_uri: `${url.origin}${DEVICE_DONE}` }, 200, NO_STORE);
  }
  const error =
    polled.status == "pending"
      ? "authorization_pending"
      : polled.status == "denied"
        ? "access_denied"
        : polled.status == "expired"
          ? "expired_token"
          : "invalid_grant";
  return json({ error }, 400, NO_STORE);
});

/** GET /oauth/device[?code=...]: the human verifies the code and approves or denies via /oauth/authorize. */
export const devicePage: Route = Effect.gen(function* () {
  const { request, platform, url } = yield* ctx;
  if (isAccessMode(platform.signIn) || agentModeOf(platform) != "oauth") return text("Not found", 404, NO_STORE);
  const session = yield* call(() => platform.sessionOf(request));
  if (!session) return signInFirst(url.pathname + url.search);
  const who = yield* makerOf;
  if (!who) return text("Only a user, signed in as themselves, can let an app act for them.", 403);

  const askedCode = url.searchParams.get("code")?.trim() || url.searchParams.get("user_code")?.trim() || "";
  if (!askedCode) return html(page(session, codeForm()), 200, NO_STORE);

  const now = Date.now();
  const found = yield* call(() => platform.grants.findDevice(platform.secret, askedCode, now));
  if (!found) {
    return html(page(session, codeForm(askedCode, "That code is invalid or expired. Start sign-in again.")), 200, NO_STORE);
  }

  const label = (clientLabel(found.clientId) || "Agent").slice(0, 80);
  const bridge = isBridgeClient(found.clientId, label);
  if (found.state != "pending") {
    const body = found.state == "expired" ? timedOutCard(label, bridge) : alreadyUsedCard(label, found.state, bridge);
    return html(page(session, `${body}${bridge ? inlineScript("authorize", {}) : ""}`), 200, NO_STORE);
  }

  const admin = yield* call(() => platform.directory.users.isAdmin(session.login));
  const maxDays = yield* call(() => platform.grants.maxDays());
  const daysText = `${maxDays} ${maxDays == 1 ? "day" : "days"} from now`;
  const formatted = formatUserCode(found.userCode);
  const remainingMs = Math.max(0, found.expires - now);
  const action = `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: found.clientId,
    redirect_uri: `${url.origin}${DEVICE_DONE}`,
    code_challenge: found.challenge,
    code_challenge_method: "S256",
    state: found.approveState,
    expires: String(Math.floor(found.expires / 1000)),
  }).toString()}`;
  const choice = admin
    ? `<fieldset class="choice"><legend>Give it</legend>
<label><input type="radio" name="scope" value="documents" checked><span><b>Documents only</b>: all your documents, but no admin power</span></label>
<label><input type="radio" name="scope" value="admin"><span><b>Admin power</b>: all your documents, and the server's settings, users and sign-in</span></label></fieldset>`
    : "";
  const countdownRow = `<dt>Closes in</dt><dd id="handoff-left"${remainingMs <= 30_000 ? ' class="low"' : ""}>${esc(formatCountdown(remainingMs))}</dd>`;
  const countdownTail = `<template id="handoff-expired">${timedOutCard(label, bridge)}</template>${inlineScript("authorize", { remainingMs })}`;
  const card = `<section class="card approve"><h2>An app that calls itself <b>${esc(label)}</b> wants to act for you: reading and editing your documents.</h2>
<dl class="grant"><dt>Code</dt><dd><span class="code">${esc(formatted)}</span></dd>${admin ? "" : `<dt>Scope</dt><dd class="scope-documents">All my documents</dd>`}<dt>Expires</dt><dd>${daysText}</dd>${countdownRow}</dl>
<p>Confirm that the code above matches your terminal before you approve. You can revoke access at any time in Settings (the menu at your picture).</p>
<form method="post" action="${esc(action)}">${choice}<div class="buttons"><button class="new" name="answer" value="approve">Approve</button><button class="deny" name="answer" value="deny">Deny</button></div></form></section>${countdownTail}`;
  return html(page(session, card), 200, NO_STORE);
});

/**
 * GET /oauth/device/done:
 * - Behind Cloudflare Access: remote PKCE callback after Access's consent screen; shows the one-time code to paste
 *   into `erga-bridge` on the remote machine (never stores Access's code on the server).
 * - Outside Access: stores the gate-signed PKCE code (or denial) for the polling client and shows a plain done state.
 */
export const deviceDone: Route = Effect.gen(function* () {
  const { request, platform, url } = yield* ctx;
  const agents = agentModeOf(platform);
  if (agents == "off" || (!isAccessMode(platform.signIn) && agents != "oauth")) return text("Not found", 404, NO_STORE);
  const session = yield* call(() => platform.sessionOf(request));
  if (!session) return signInFirst(url.pathname + url.search);
  const who = yield* makerOf;
  if (!who) return text("Only a user, signed in as themselves, can let an app act for them.", 403);

  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code")?.trim() ?? "";
  const err = url.searchParams.get("error")?.trim() ?? "";

  if (isAccessMode(platform.signIn)) {
    if (err) {
      const card = `<section class="card done"><h2>Denied</h2><p>The agent was not signed in. You can close this tab.</p></section>`;
      return html(page(session, card), 200, NO_STORE);
    }
    if (code && code.length <= 512 && !/[\s\x00-\x1f]/.test(code)) {
      const card = `<section class="card done"><h2>Copy this code to your terminal</h2>
<p>Paste this one-time code into <code>erga-bridge</code> on your remote machine, then close this tab.</p>
${cmdBox(code)}
<p class="hint">This code expires quickly and only works on the machine that started sign-in.</p></section>${inlineScript("authorize", {})}`;
      return html(page(session, card), 200, NO_STORE);
    }
    const card = `<section class="card expired"><h2>Sign-in timed out</h2><p>No authorization code came back from sign-in. Start sign-in again, then close this tab.</p></section>`;
    return html(page(session, card), 200, NO_STORE);
  }

  const done =
    state && (code || err)
      ? yield* call(() => platform.grants.completeDevice(platform.secret, state, !err && code ? { ok: true, code } : { ok: false }))
      : { outcome: "missing" as const };

  if (done.outcome == "approved") {
    const label = (clientLabel(done.clientId) || "Agent").slice(0, 80);
    const card = `<section class="card done"><h2>Connected</h2><p>${esc(label)} is signed in. You can close this tab.</p></section>`;
    return html(page(session, card), 200, NO_STORE);
  }
  if (done.outcome == "denied") {
    const label = (clientLabel(done.clientId) || "Agent").slice(0, 80);
    const card = `<section class="card done"><h2>Denied</h2><p>${esc(label)} was not signed in. You can close this tab.</p></section>`;
    return html(page(session, card), 200, NO_STORE);
  }
  if (done.outcome == "expired") {
    const label = (clientLabel(done.clientId) || "Agent").slice(0, 80);
    const bridge = isBridgeClient(done.clientId, label);
    return html(page(session, `${timedOutCard(label, bridge)}${bridge ? inlineScript("authorize", {}) : ""}`), 200, NO_STORE);
  }
  const card = `<section class="card expired"><h2>Sign-in timed out</h2><p>This sign-in expired or was already used. Start sign-in again, then close this tab.</p></section>`;
  return html(page(session, card), 200, NO_STORE);
});
