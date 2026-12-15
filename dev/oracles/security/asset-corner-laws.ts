// Erga Oracle: the editor's built files go out as they were built, to everyone (server/app.ts). It holds the fix of a bug
// that could show a person's name to someone else: the account corner (who is signed in) went into the editor's page
// /_erga/editor-<hash>.html, which goes out as `public, max-age=31536000, immutable`, so a shared cache (Cloudflare's, as
// on staging) kept the first asker's corner and gave it to every later one.

import { Arbitrary, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { app } from "../../../server/app.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { server } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { disposeServer } from "../api/fixtures.ts";
import { MANIFEST_PATH, WEB_APP_MANIFEST } from "../../../shared/logo/web-app.ts";

const BUILT: Record<string, { body: string; type: string }> = {
  "/_erga/editor-abcd1234.html": {
    body: '<!doctype html><html><head></head><body><main></main><script src="/_erga/main-aaaa1111.js"></script></body></html>',
    type: "text/html",
  },
  "/_erga/main-aaaa1111.js": { body: "console.log(1);", type: "text/javascript" },
  "/logo.png": { body: "PNGDATA", type: "image/png" },
  [MANIFEST_PATH]: { body: WEB_APP_MANIFEST, type: "application/manifest+json" },
};
/** A page of the site's own, beside them: it does get the corner. */
const PAGE = "/a-page";
const PAGE_HTML = "<!doctype html><html><head></head><body><p>Hi</p><script>1</script></body></html>";
const PEOPLE: Record<string, Session | null> = {
  ada: { login: "ada", name: "Ada Example", admin: true },
  bea: { login: "bea", name: "Bea Example", admin: false },
  out: null,
};

const AsksSchema = Schema.Array(
  Schema.Struct({ path: Schema.Literals([...Object.keys(BUILT), PAGE]), who: Schema.Literals(Object.keys(PEOPLE)) })
).check(Schema.isMinLength(1), Schema.isMaxLength(6));
type Asks = typeof AsksSchema.Type;

/**
 * Each answer: [status, body (a page: whose corner it has, and its scripts' nonce), Cache-Control, X-Frame-Options]. The hashed files are kept for a
 * year by any cache; the logo is as the assets give it.
 */
const model = (h: Asks) =>
  h.map((a) =>
    a.path == PAGE
      ? [200, `corner:${PEOPLE[a.who]?.name ?? "out"} nonce:true`, null, "SAMEORIGIN"]
      : [200, BUILT[a.path]!.body, a.path.startsWith("/_erga/") ? "public, max-age=31536000, immutable" : null, "SAMEORIGIN"]
  );
const cornerOf = (html: string) =>
  `corner:${/aria-label="You \(([^)]*)\)"/.exec(html)?.[1] ?? (html.includes('data-erga-account="out"') ? "out" : "none")} nonce:${/<script nonce=/.test(html)}`;

defineOracle<Asks>({
  id: "security.asset-corner",
  owns: ["server/app.ts"],
  law: {
    id: "security-built-files-go-out-as-built",
    statement:
      "An editor's built file (/_erga/…, /logo.png, /manifest.webmanifest) is the same bytes for every asker, signed in or not: nothing of a person goes into a file that any cache may keep for everyone.",
    authority: "server/app.ts",
  },
  arbitrary: Arbitrary.schema(AsksSchema),
  states: ["editor-page-signed-in"],
  histories: {
    fixedSeeds: [21, 22],
    runs: 8,
    fixed: [
      {
        name: "editor-page-asked-by-ada-then-signed-out",
        enters: ["editor-page-signed-in"],
        history: [
          { path: "/_erga/editor-abcd1234.html", who: "ada" },
          { path: "/_erga/editor-abcd1234.html", who: "out" },
        ],
      },
    ],
  },
  model,
  reached: (h) => new Set(h.some((a) => a.path.endsWith(".html") && a.who != "out") ? ["editor-page-signed-in"] : []),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const s = server();
        try {
          const assets: Platform["assets"] = async (request) => {
            const file = BUILT[new URL(request.url).pathname];
            return file ? new Response(file.body, { headers: { "Content-Type": file.type } }) : s.platform.assets(request);
          };
          const out = [];
          for (const a of h) {
            const p = { ...s.platform, assets, sessionOf: async () => PEOPLE[a.who] ?? null } as Platform;
            const outside = (u: URL) =>
              Effect.succeed(u.pathname == PAGE ? HttpServerResponse.text(PAGE_HTML, { contentType: "text/html" }) : null);
            const r = toWeb(await runOn(app(outside), new Request(`http://localhost${a.path}`), p));
            const body = await r.text();
            out.push([r.status, a.path == PAGE ? cornerOf(body) : body, r.headers.get("cache-control"), r.headers.get("x-frame-options")]);
          }
          observe("answers", out);
        } finally {
          await disposeServer(s);
        }
      },
    },
  ],
  check: (_h, trace, expected) => differs("answers", "answers", trace.find((t) => t.checkpoint == "answers")?.value, expected) ?? pass,
});
