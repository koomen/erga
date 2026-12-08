// MCP's sign-in, Erga's part (the MCP authorization spec: OAuth 2.1 with PKCE). The gate is the authorization server
// (gate/core.ts: its metadata, the token endpoint, the tokens; it alone signs). An outside MCP app (Claude Code) adds
// <origin>/mcp and opens /oauth/authorize in its person's browser; device sign-in (/oauth/device) also submits its
// Approve or Deny form here. The gate lets that request through only for a person who is signed in, with a request that
// is whole (a client, a redirect to this computer or one the deploy allows, a PKCE challenge). Here the person decides:
//
//   GET  /oauth/authorize?...   the approval page: which app asks, what it gets, and a countdown if a deadline was given
//   POST /oauth/authorize?...   Approve: single-use handoff claim + a grant (grants.ts) + gate code redirect
//                               Deny: single-use handoff claim + gate access_denied redirect
//                               Late (past deadline) or second submit: stays on Erga with no grant and no redirect
//
// The app trades the code at the gate for a token of one hour and a refresh grant; every request with the token reads
// the grant's row (admit.ts), so Revoke in Settings stops the app at once. An app registers at the gate and keeps
// nothing there (gate/core.ts, register): its client ID carries its name, which is only a label on the page and in
// Settings (clientLabel).

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { allowedRedirect, clientLabel } from "../../gate/core.ts";
import { addressOf, UNTITLED } from "../../document/model/names.ts";
import { esc } from "../../shared/html.ts";
import { call, ctx, Field, form, html, NO_STORE, type Route, text } from "../http.ts";
import { appPage, inlineScript, inlineStyle, pageBars, signInFirst } from "../pages/index.ts";
import { whoOf } from "../platform.ts";
import { asking } from "./caller.ts";
import { ScopeError } from "./grants.ts";
import { agentModeOf, isAccessMode } from "./mode.ts";
import { makerOf } from "./tokens-page.ts";

const ApproveForm = Schema.Struct({ answer: Field, scope: Field, doc: Field, label: Field });
const COPY_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const BRIDGE_RETRY_CMD = "erga-bridge login";

/** Where a redirect URI sends the person, in words for the page: an app on their own computer, or a site. */
function whereBack(uri: string): string {
  const u = URL.canParse(uri) ? new URL(uri) : null;
  if (!u || (u.protocol == "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) return "the app, on this computer";
  return u.origin != "null" ? u.origin : `${u.protocol}//${u.host}`;
}

/** Parses an optional epoch-seconds deadline query param (`expires`) into epoch ms; null if absent or malformed. */
export function parseDeadlineMs(raw: string | null): number | null {
  if (!raw || !/^\d{9,12}$/.test(raw)) return null;
  const ms = Number(raw) * 1000;
  return Number.isFinite(ms) ? ms : null;
}

/** Formats remaining milliseconds as `m:ss` (rounded up to whole seconds). */
export function formatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

export const isBridgeClient = (clientId: string, label: string) =>
  /^Erga Bridge(?:\s*·|$)/i.test(label) || /^Erga-Bridge(?:[.~]|$)/i.test(clientId);

/** Extracts an explicitly requested single-document reference from `?scope=document&doc=<ref>` or `?scope=document:<ref>`. */
export function requestedDocumentRef(params: URLSearchParams): string | null {
  const scope = (params.get("scope") ?? "").trim();
  const doc = (params.get("doc") ?? "").trim();
  if (scope.startsWith("document:")) return scope.slice("document:".length).trim() || null;
  if (scope == "document" || doc) return doc || null;
  return null;
}

export const cmdBox = (cmd: string) =>
  `<div class="cmd-box"><code>${esc(cmd)}</code><button type="button" class="copy-cmd" data-cmd="${esc(cmd)}">${COPY_ICON}<span>Copy</span></button></div>`;

export const timedOutCard = (label: string, bridge: boolean) =>
  `<section class="card expired"><h2>Sign-in timed out</h2>
<p>${esc(label)} stopped waiting.</p>${
    bridge
      ? `\n<p>Run again:</p>\n${cmdBox(BRIDGE_RETRY_CMD)}\n<p class="hint">You can close this tab.</p>`
      : `\n<p>Start sign-in again in ${esc(label)}. You can close this tab.</p>`
  }</section>`;

export const alreadyUsedCard = (label: string, outcome: "approved" | "denied", bridge: boolean) =>
  `<section class="card done"><h2>${outcome == "approved" ? "Already approved" : "Already denied"}</h2>
<p>${esc(label)} ${outcome == "approved" ? "is signed in" : "was not signed in"}. You can close this tab.</p>${
    bridge ? `\n<p>To sign in again, run:</p>\n${cmdBox(BRIDGE_RETRY_CMD)}` : ""
  }</section>`;

/** /oauth/authorize: the person lets an agent's app act for them, or not. */
export const authorize: Route = Effect.gen(function* () {
  const { request, platform, url } = yield* ctx;
  const agents = agentModeOf(platform);
  const oauthUi = agents == "oauth" || !!platform.oauth?.privateHost;
  if (isAccessMode(platform.signIn) || !oauthUi) return text("Not found", 404, NO_STORE);
  const post = request.method == "POST";
  if (!post && request.method != "GET" && request.method != "HEAD") return text("GET or POST.", 405, { Allow: "GET, POST" });
  // Only this site's own page may approve or deny.
  if (post && request.headers.get("origin") != url.origin) return text("Forbidden", 403);
  const session = yield* call(() => platform.sessionOf(request));
  // Signed in at the gate, with no account yet: the account first.
  if (!session) return signInFirst(url.pathname + url.search);
  const who = yield* makerOf;
  if (!who) return text("Only a user, signed in as themselves, can let an app act for them.", 403);

  const clientId = url.searchParams.get("client_id") ?? "";
  const label = (clientLabel(clientId) || "Agent").slice(0, 80);
  const bridge = isBridgeClient(clientId, label);
  const challenge = url.searchParams.get("code_challenge") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const redirectAllowed =
    !!redirectUri &&
    !redirectUri.includes("#") &&
    allowedRedirect(redirectUri, {
      https: url.protocol == "https:",
      shell: url.host.toLowerCase(),
      agents,
      redirects: platform.oauth?.redirects,
    });
  if (agents == "off" && !redirectAllowed) return text("This authorization request isn't valid.", 400, NO_STORE);
  const state = url.searchParams.get("state") ?? "";
  const deadlineMs = parseDeadlineMs(url.searchParams.get("expires"));
  const now = Date.now();

  // Single-use check: Back button or second submit never creates a duplicate grant or redirects to a closed listener.
  const prior = yield* call(() => platform.grants.handoffOutcome(challenge, redirectUri, state, now));
  if (prior) {
    return html(page(session, `${alreadyUsedCard(label, prior, bridge)}${bridge ? inlineScript("authorize", {}) : ""}`), 200, NO_STORE);
  }

  // Deadline check: once the bridge's listener has stopped waiting, stay on Erga with no grant and no redirect.
  if (deadlineMs != null && deadlineMs <= now) {
    return html(page(session, `${timedOutCard(label, bridge)}${bridge ? inlineScript("authorize", {}) : ""}`), 200, NO_STORE);
  }

  const admin = yield* call(() => platform.directory.users.isAdmin(session.login));
  const askedScope = (url.searchParams.get("scope") ?? "").trim();
  const askedDocRef = requestedDocumentRef(url.searchParams);
  const singleDocRequested = askedScope == "document" || askedScope.startsWith("document:") || askedDocRef != null;
  const scopedDoc = askedDocRef
    ? yield* call(async () => {
        const d = await platform.directory.find(askedDocRef);
        return d && (await platform.directory.access(whoOf(session), d)) ? d : null;
      })
    : null;
  if (singleDocRequested && !scopedDoc) {
    return html(page(session, `<p class="notice error">That document wasn't found or you don't have access to it.</p>`), 403, NO_STORE);
  }
  const maxDays = yield* call(() => platform.grants.maxDays());
  const daysText = `${maxDays} ${maxDays == 1 ? "day" : "days"} from now`;
  const done = (line: string) =>
    html(appPage("Approve an agent", inlineStyle("tokens"), `<main><p class="notice">${line}</p></main>`), 200, NO_STORE);

  // Deploy-trusted OAuth clients (matched by redirect URI, which must also be allowed) authorize silently on a
  // top-level GET for a signed-in person, strictly with documents scope (never admin).
  const trusted = platform.oauth?.trustedRedirects ?? [];
  const isFramed = /^(i?frame|object|embed|fencedframe)$/.test(request.headers.get("sec-fetch-dest") ?? "");
  const silentTrusted =
    !post && request.method == "GET" && !isFramed && !singleDocRequested && redirectAllowed && trusted.includes(redirectUri);
  if (silentTrusted) {
    const claim = yield* call(() => platform.grants.claimHandoff(challenge, redirectUri, state, "approved", now));
    if (!claim.claimed) {
      return html(
        page(session, `${alreadyUsedCard(label, claim.outcome, bridge)}${bridge ? inlineScript("authorize", {}) : ""}`),
        200,
        NO_STORE
      );
    }
    const made = yield* call(() => platform.grants.make(who, label, { scope: "documents" }));
    return asking(done("Approved. Go back to the app."), `code ${made.id}`);
  }

  if (post) {
    const f = yield* form(ApproveForm).pipe(Effect.catchTag("BadInput", () => Effect.succeed(null)));
    if (!f) return text("Bad request", 400);
    const outcome: "approved" | "denied" = f.answer == "approve" ? "approved" : "denied";
    const claim = yield* call(() => platform.grants.claimHandoff(challenge, redirectUri, state, outcome, now));
    if (!claim.claimed) {
      return html(
        page(session, `${alreadyUsedCard(label, claim.outcome, bridge)}${bridge ? inlineScript("authorize", {}) : ""}`),
        200,
        NO_STORE
      );
    }
    if (outcome == "denied") return asking(done("Denied. Go back to the app."), "deny");
    const chosenLabel = f.label.trim() || label;
    // Single-document requests never widen to documents or admin; admin power only when an admin explicitly chose it.
    const ask = scopedDoc
      ? { scope: "document" as const, docId: scopedDoc.id }
      : f.scope == "document" && f.doc.trim()
        ? { scope: "document" as const, docId: f.doc.trim() }
        : { scope: (admin && f.scope == "admin" ? "admin" : "documents") as "admin" | "documents" };
    const made = yield* Effect.tryPromise({
      try: () => platform.grants.make(who, chosenLabel, ask),
      catch: (e) => e,
    }).pipe(
      Effect.catchIf(
        (e): e is ScopeError => e instanceof ScopeError,
        (e) => Effect.succeed(e)
      ),
      Effect.orDie
    );
    if (made instanceof ScopeError) return html(page(session, `<p class="notice error">${esc(made.message)}</p>`), 403, NO_STORE);
    return asking(done("Approved. Go back to the app."), `code ${made.id}`);
  }

  // Single-document authorize locks scope to that document; otherwise an admin chooses documents only (default) or admin power.
  const docLabel = scopedDoc ? `${scopedDoc.title || UNTITLED} (${addressOf(scopedDoc)})` : "";
  const scopeRow = scopedDoc
    ? `<dt>Scope</dt><dd class="scope-document">One document: <b>${esc(docLabel)}</b></dd>`
    : admin
      ? ""
      : `<dt>Scope</dt><dd class="scope-documents">All my documents</dd>`;
  const choice = scopedDoc
    ? `<input type="hidden" name="scope" value="document"><input type="hidden" name="doc" value="${esc(scopedDoc.id)}">`
    : admin
      ? `<fieldset class="choice"><legend>Give it</legend>
<label><input type="radio" name="scope" value="documents" checked><span><b>Documents only</b>: all your documents, but no admin power</span></label>
<label><input type="radio" name="scope" value="admin"><span><b>Admin power</b>: all your documents, and the server's settings, users and sign-in</span></label></fieldset>`
      : "";
  const remainingMs = deadlineMs != null ? Math.max(0, deadlineMs - now) : null;
  const countdownRow =
    remainingMs != null
      ? `<dt>Closes in</dt><dd id="handoff-left"${remainingMs <= 30_000 ? ' class="low"' : ""}>${esc(formatCountdown(remainingMs))}</dd>`
      : "";
  const countdownTail =
    remainingMs != null
      ? `<template id="handoff-expired">${timedOutCard(label, bridge)}</template>${inlineScript("authorize", { remainingMs })}`
      : "";
  const summary = scopedDoc
    ? `wants to act for you on <b>${esc(scopedDoc.title || UNTITLED)}</b> only.`
    : "wants to act for you: reading and editing your documents.";
  const card = `<section class="card approve"><h2>An app that calls itself <b>${esc(label)}</b> ${summary}</h2>
<dl class="grant">${scopeRow}<dt>Expires</dt><dd>${daysText}</dd>${countdownRow}</dl>
<p>Approve only if you just added Erga to this app. Approve sends you back to <b>${esc(whereBack(redirectUri))}</b>. You can revoke it at any time in Settings (the menu at your picture).</p>
<form method="post" action="${esc(url.pathname + url.search)}">${choice}<div class="buttons"><button class="new" name="answer" value="approve">Approve</button><button class="deny" name="answer" value="deny">Deny</button></div></form></section>${countdownTail}`;
  return html(page(session, card), 200, NO_STORE);
});

/** The approval page. No agent here: the person alone approves or denies. */
const page = (session: Parameters<typeof pageBars>[0], body: string) =>
  appPage(
    "Approve an agent",
    inlineStyle("tokens"),
    `${pageBars(session, [{ label: "Approve an agent" }], { agent: false })}<main>
  <header><div><h1>Approve an agent</h1></div></header>
  ${body}
</main>`
  );
