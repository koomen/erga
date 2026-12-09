// Remote PKCE callback page (GET /oauth/device/done): after a human approves an OAuth request on a remote/SSH
// machine (both on standard Erga OAuth and behind Cloudflare Access), the authorization server redirects here with
// the one-time PKCE-bound code. The page displays the code to paste into `erga-bridge` on the remote terminal and
// never stores the code on the server.

import * as Effect from "effect/Effect";
import { call, ctx, html, NO_STORE, type Route, text } from "../http.ts";
import { appPage, inlineScript, inlineStyle, pageBars, signInFirst } from "../pages/index.ts";
import { cmdBox } from "./authorize.ts";
import { agentModeOf } from "./mode.ts";
import { makerOf } from "./tokens-page.ts";

const page = (session: Parameters<typeof pageBars>[0], body: string) =>
  appPage(
    "Approve an agent",
    inlineStyle("tokens"),
    `${pageBars(session, [{ label: "Approve an agent" }], { agent: false })}<main>
  <header><div><h1>Approve an agent</h1></div></header>
  ${body}
</main>`
  );

/** GET /oauth/device/done: displays the one-time PKCE authorization code for a remote terminal (stateless). */
export const deviceDone: Route = Effect.gen(function* () {
  const { request, platform, url } = yield* ctx;
  if (agentModeOf(platform) == "off") return text("Not found", 404, NO_STORE);
  const session = yield* call(() => platform.sessionOf(request));
  if (!session) return signInFirst(url.pathname + url.search);
  const who = yield* makerOf;
  if (!who) return text("Only a user, signed in as themselves, can let an app act for them.", 403);

  const code = url.searchParams.get("code")?.trim();
  const err = url.searchParams.get("error")?.trim();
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
});
