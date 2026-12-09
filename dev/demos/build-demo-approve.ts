// Builds erga-approve.js for the architecture demo: Erga's real approval pages (GET /oauth/authorize, then
// GET /oauth/device/done after Approve), as the server on this checkout answers them (tests/helpers/app.ts: the whole
// app behind the gate, in memory). Each page is made self-contained: its scripts are taken out (the demo shows the
// page, and runs nothing of it), its stylesheet link becomes the stylesheet's text, and its font is the kit's file.
//   bun dev/demos/build-demo-approve.ts <out-dir> [origin]

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, server, signIn } from "../../tests/helpers/app.ts";

const W = resolve(import.meta.dir, "../..");
const ORIGIN = process.argv[3] ?? "https://erga.example";
const PAGE = { "sec-fetch-dest": "document", accept: "text/html" };
const b64 = (buf: ArrayBuffer) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const s = server();
const { cookie } = await signIn(s, "ada");
const verifier = b64(crypto.getRandomValues(new Uint8Array(40)).buffer);
const challenge = b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
const redirectDone = `${ROOT}/oauth/device/done`;
const regBridge = (await (
  await s.fetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Erga Bridge",
      redirect_uris: [redirectDone],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  })
).json()) as { client_id: string };
const queryBridge = new URLSearchParams({
  response_type: "code",
  client_id: regBridge.client_id,
  redirect_uri: redirectDone,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "s1",
});
const approve = await (await s.fetch(`/oauth/authorize?${queryBridge}`, { headers: { ...PAGE, Cookie: cookie } })).text();
const action = /<form method="post" action="([^"]+)"/.exec(approve)![1].replace(/&amp;/g, "&");
const approved = await s.fetch(action, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Origin: ROOT },
  body: "answer=approve",
});
if (approved.status != 302) throw new Error(`approve: ${approved.status}`);
const doneUrl = new URL(approved.headers.get("location")!);
if (doneUrl.pathname != "/oauth/device/done") throw new Error(`approve went to ${doneUrl.pathname}`);
const done = await (await s.fetch(doneUrl.pathname + doneUrl.search, { headers: { ...PAGE, Cookie: cookie } })).text();
if (!done.includes("Copy this code")) throw new Error("the done page does not show the one-time code card");

// The authorize page for an outside agent on its own (Claude Code, over Erga's MCP): it registers with its own loopback.
const redirectCC = "http://localhost:53125/callback";
const regCC = (await (
  await s.fetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude Code (erga)",
      redirect_uris: [redirectCC],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  })
).json()) as { client_id: string };
const queryCC = new URLSearchParams({
  response_type: "code",
  client_id: regCC.client_id,
  redirect_uri: redirectCC,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "s2",
});
const authorizeCCRes = await s.fetch(`/oauth/authorize?${queryCC}`, { headers: { ...PAGE, Cookie: cookie } });
if (authorizeCCRes.status != 200) throw new Error(`authorize (Claude Code): ${authorizeCCRes.status}`);
const authorizeCC = await authorizeCCRes.text();

const style = ["client/style.css", "client/styles/agent.css"].map((f) => readFileSync(join(W, f), "utf8")).join("\n");
const range =
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
const fonts = `<style id="erga-fonts">@font-face{font-family:"Erga Inter";font-style:normal;font-weight:400 700;font-display:swap;src:url(FONTS/inter-latin-normal.woff2) format("woff2");unicode-range:${range}}@font-face{font-family:"Erga Inter";font-style:italic;font-weight:400 700;font-display:swap;src:url(FONTS/inter-latin-italic.woff2) format("woff2");unicode-range:${range}}</style>`;
function own(html: string): string {
  let h = html
    .replace(/<script\b[\s\S]*?<\/script>/g, "")
    .replace(/<link rel="(?:icon|preload)"[^>]*>/g, "")
    .replace(/<style id="erga-fonts">[\s\S]*?<\/style>/, fonts)
    .replace(/<link rel="stylesheet" href="\/_erga\/style-[^"]*">/, () => `<style>${style}</style>`)
    .replace(/<meta name="erga-build"[^>]*>/, "")
    .replace(/ nonce="[^"]*"/g, "")
    .split(ROOT)
    .join(ORIGIN);
  if (/\/_erga\//.test(h.replace(/data-fonts="[^"]*"/g, ""))) throw new Error("the page still names a built asset");
  // The page's own first script sets the tone's class from the system's scheme: the demo sets it (TONE).
  h = h.replace(/<html lang="en">/, '<html lang="en" class="TONE">');
  return h;
}
const a = own(approve),
  d = own(done);
const cut = (h: string) => {
  const i = h.indexOf("<main>"),
    j = h.indexOf("</main>") + 7;
  return [h.slice(0, i), h.slice(i, j), h.slice(j)];
};
const [head, mainA, tail] = cut(a),
  [headD, mainD, tailD] = cut(d),
  [headC, mainC, tailC] = cut(own(authorizeCC));
if (head != headD || tail != tailD || head != headC || tail != tailC) throw new Error("the pages differ outside <main>");
const sources = [
  "server/identity/device.ts",
  "server/identity/authorize.ts",
  "server/pages/chrome.ts",
  "server/pages/bars.ts",
  "client/style.css",
  "client/styles/agent.css",
  "client/inline/app.css",
  "client/inline/tokens.css",
  "client/inline/bars.css",
  "client/inline/account.css",
];
const hash = createHash("sha256");
for (const f of sources) hash.update(f).update(readFileSync(join(W, f)));
const out = `// Erga's own approval pages, as the server answers them (GET /oauth/authorize, GET /oauth/device/done): made by a
// script from the code on main, never by hand. Their scripts are taken out; FONTS and TONE are filled in by the demo.
window.ERGA_APPROVE = ${JSON.stringify({
  hash: hash.digest("hex").slice(0, 10),
  clientCC: regCC.client_id,
  head,
  approve: mainA,
  done: mainD,
  authorizeCC: mainC,
  tail,
})};
`;
writeFileSync(join(process.argv[2], "erga-approve.js"), out);
console.log(
  `erga-approve.js: ${(out.length / 1024).toFixed(1)} KB; head ${head.length}, approve ${mainA.length}, done ${mainD.length}, tail ${tail.length}`
);
