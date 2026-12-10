// Erga Oracle: the pages origin's model (dev/oracles/auth-model.ts, specPagesOrigin) answers as the server does for
// every method, not only GET (server/app.ts). It holds the fix of the model, which said a HEAD navigation gets the loader
// and a POST a 405; the server answers both with its 403 (the loader is a GET's, and nothing else of a document's is
// served there). Random requests at a document's pages origin, run through the model and the real app side by side.
//
// Survivors (on server/app.ts's pages-origin lines 362-383, 29 of 35 caught):
//   - Which worker script /erga-sw.js is (2), Erga's own files there (/_erga/*, /erga/*) (2), and the whole branch
//     `if (pagesSite)` (1): not in this model; sites-pages-origin.oracle.test.ts holds them.
//   - `sec-fetch-dest ?? ""` without its "": null never matches the navigation's names either.

import { Arbitrary, Schema } from "effect";
import { specPagesOrigin } from "../auth-model.ts";
import { makeHttpsApp, PAGES_DOMAIN } from "../https-app.ts";
import { defineOracle, differs, pass } from "../index.ts";

const SECRET = "secret-body-of-the-document";
const PATHS = { loader: "/erga-loader", sw: "/erga-sw.js", page: "/ada/notes/index.html", nested: "/ada/notes/sub/app.js" } as const;
// What sends it: a navigation of the window or a frame, a fetch, a script, the browser registering a service worker.
const SENDERS = {
  window: { mode: "navigate", dest: "document", sw: "" },
  frame: { mode: "navigate", dest: "iframe", sw: "" },
  // (A browser that says one of the two only: the mode, or the destination.)
  "mode-only": { mode: "navigate", dest: "", sw: "" },
  "dest-only": { mode: "", dest: "frame", sw: "" },
  fetch: { mode: "same-origin", dest: "empty", sw: "" },
  script: { mode: "no-cors", dest: "script", sw: "" },
  worker: { mode: "same-origin", dest: "script", sw: "script" },
} as const;

const AskSchema = Schema.Struct({
  method: Schema.Literals(["GET", "HEAD", "POST", "PUT", "DELETE"]),
  path: Schema.Literals(Object.keys(PATHS) as (keyof typeof PATHS)[]),
  sender: Schema.Literals(Object.keys(SENDERS) as (keyof typeof SENDERS)[]),
  cookie: Schema.Boolean,
});
const AsksSchema = Schema.Array(AskSchema).check(Schema.isMinLength(1), Schema.isMaxLength(5));
type Asks = typeof AsksSchema.Type;

/** Each answer: [status, the loader's page or the worker's script or neither, a cookie set, the document's bytes in it]. */
const model = (h: Asks) =>
  h.map((a) => {
    const s = SENDERS[a.sender];
    const d = specPagesOrigin({
      path: PATHS[a.path],
      method: a.method,
      secFetchMode: s.mode,
      secFetchDest: s.dest,
      serviceWorkerHeader: s.sw,
      hasCookieOrPass: a.cookie,
    });
    return [d.status, d.status != 200 ? "none" : d.kind, d.setsCookie, d.exposesDocumentBytes];
  });

defineOracle<Asks>({
  id: "sites.pages-origin-methods",
  owns: ["server/app.ts"],
  law: {
    id: "pages-origin-model-answers-every-method-as-the-server",
    statement:
      "At a document's pages origin the loader is a GET's navigation and /erga-sw.js a GET's or HEAD's; every other request, of any method, is 403 with no cookie and none of the document's bytes, as the model says.",
    authority: "server/app.ts",
  },
  arbitrary: Arbitrary.schema(AsksSchema),
  states: ["head-navigation", "post-navigation"],
  histories: {
    fixedSeeds: [41, 42],
    runs: 10,
    fixed: [
      {
        name: "head-and-post-navigations-are-refused",
        enters: ["head-navigation", "post-navigation"],
        history: [
          { method: "HEAD", path: "page", sender: "frame", cookie: false },
          { method: "POST", path: "page", sender: "frame", cookie: true },
          { method: "HEAD", path: "loader", sender: "window", cookie: false },
          { method: "GET", path: "page", sender: "frame", cookie: false },
          { method: "HEAD", path: "sw", sender: "worker", cookie: false },
        ],
      },
      {
        name: "the-loader-by-its-address-and-a-file-fetched",
        enters: [],
        history: [
          { method: "GET", path: "loader", sender: "fetch", cookie: false },
          { method: "GET", path: "page", sender: "fetch", cookie: true },
          { method: "GET", path: "nested", sender: "script", cookie: false },
        ],
      },
    ],
  },
  model,
  reached: (h) => {
    const s = new Set<string>();
    const nav = (a: Asks[number]) => SENDERS[a.sender].mode == "navigate";
    if (h.some((a) => a.method == "HEAD" && nav(a))) s.add("head-navigation");
    if (h.some((a) => a.method == "POST" && nav(a))) s.add("post-navigation");
    return s;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const app = makeHttpsApp();
        await app.seedUser("ada");
        await app.seedDoc("ada", "doc00001", "notes", { "index.html": `<p>${SECRET}</p>`, "sub/app.js": `// ${SECRET}` });
        const out = [];
        for (const a of h) {
          const s = SENDERS[a.sender];
          const headers: Record<string, string> = { "sec-fetch-mode": s.mode, "sec-fetch-dest": s.dest, "sec-fetch-site": "same-origin" };
          if (s.sw) headers["service-worker"] = s.sw;
          if (a.cookie) headers.cookie = "erga=whatever";
          const r = await app.callApp(new Request(`https://doc00001-ada.${PAGES_DOMAIN}${PATHS[a.path]}`, { method: a.method, headers }));
          const body = await r.text();
          const type = r.headers.get("content-type") ?? "";
          const kind = r.status != 200 ? "none" : /javascript/.test(type) ? "sw" : /html/.test(type) ? "loader" : "other";
          out.push([r.status, kind, r.headers.getSetCookie().length > 0, body.includes(SECRET)]);
        }
        observe("answers", out);
      },
    },
  ],
  check: (_h, trace, expected) => differs("answers", "answers", trace.find((t) => t.checkpoint == "answers")?.value, expected) ?? pass,
});
