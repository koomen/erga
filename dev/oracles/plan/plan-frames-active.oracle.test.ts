// Unified Auth Plan Oracle (Active — Phase 0): Pages-origin service worker & direct file boundaries.
// Encodes the baseline invariants that already hold on `main` and MUST remain true across Phases 1-4:
//   - /erga-sw.js on a document's pages origin returns 200 JavaScript with zero Set-Cookie;
//   - any other path with `Service-Worker: script` is refused with 403;
//   - any unauthenticated direct non-navigation file request on a pages origin is refused with 403
//     and never leaks document bytes.

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";
import { makeHttpsApp, PAGES_DOMAIN, PLAN_PHASE_LABEL } from "./phases.ts";
import { specPagesOrigin } from "./spec-model.ts";

const PagesProbeSchema = Schema.Struct({
  kind: Schema.Literals(["erga-sw", "rogue-sw-root", "rogue-sw-nested", "direct-css", "direct-js", "direct-html-fetch"]),
  method: Schema.Literals(["GET", "HEAD"]),
  docSuffix: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
});
type PagesProbe = typeof PagesProbeSchema.Type;

interface PagesObs {
  readonly status: number;
  readonly setsCookie: boolean;
  readonly leakedBody: boolean;
  readonly isJs: boolean;
}

const SECRET_BODY = "TOP-SECRET-DOCUMENT-CONTENT";

function probePath(plan: PagesProbe): { path: string; swHeader: "script" | ""; dest: "script" | "style" | "empty" } {
  const slug = `doc-${plan.docSuffix}`;
  switch (plan.kind) {
    case "erga-sw":
      return { path: "/erga-sw.js", swHeader: "script", dest: "script" };
    case "rogue-sw-root":
      return { path: `/ada/${slug}/sw.js`, swHeader: "script", dest: "script" };
    case "rogue-sw-nested":
      return { path: `/ada/${slug}/sub/evil-sw.js`, swHeader: "script", dest: "script" };
    case "direct-css":
      return { path: `/ada/${slug}/style.css`, swHeader: "", dest: "style" };
    case "direct-js":
      return { path: `/ada/${slug}/app.js`, swHeader: "", dest: "script" };
    case "direct-html-fetch":
      return { path: `/ada/${slug}/index.html`, swHeader: "", dest: "empty" };
  }
}

defineOracle<PagesProbe, PagesProbe, PagesObs>({
  id: "plan.frames.pages-rogue-sw-and-direct-file",
  owns: ["server/app.ts", "server/documents/pages-origin.ts", "server/pages/worker.ts"],
  law: {
    id: "PLAN.PHASE0.FRAMES_PAGES_SW_AND_DIRECT_FILE",
    statement:
      "[Phase 0] On a document's pages origin, /erga-sw.js returns 200 JS without cookies, any other path with Service-Worker: script returns 403, and any unauthenticated direct non-navigation file request returns 403 without leaking document bytes.",
    authority: `${PLAN_PHASE_LABEL["Phase 0"]}; unified auth plan (Frames); server/app.ts; server/documents/pages-origin.ts`,
  },
  arbitrary: Arbitrary.schema(PagesProbeSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 24,
    constructed: [
      {
        name: "erga-sw-get",
        enters: ["erga-sw"],
        build: () => ({ kind: "erga-sw", method: "GET", docSuffix: 1 }),
      },
      {
        name: "rogue-sw-root",
        enters: ["rogue-sw-root"],
        build: () => ({ kind: "rogue-sw-root", method: "GET", docSuffix: 2 }),
      },
      {
        name: "rogue-sw-nested",
        enters: ["rogue-sw-nested"],
        build: () => ({ kind: "rogue-sw-nested", method: "GET", docSuffix: 3 }),
      },
      {
        name: "direct-css-403",
        enters: ["direct-css"],
        build: () => ({ kind: "direct-css", method: "GET", docSuffix: 4 }),
      },
      {
        name: "direct-js-head-403",
        enters: ["direct-js"],
        build: () => ({ kind: "direct-js", method: "HEAD", docSuffix: 5 }),
      },
      {
        name: "direct-html-fetch-403",
        enters: ["direct-html-fetch"],
        build: () => ({ kind: "direct-html-fetch", method: "GET", docSuffix: 6 }),
      },
    ],
  },
  states: ["erga-sw", "rogue-sw-root", "rogue-sw-nested", "direct-css", "direct-js", "direct-html-fetch"],
  determinism: true,
  model: (plan) => {
    const p = probePath(plan);
    const d = specPagesOrigin({
      path: p.path,
      method: plan.method,
      secFetchMode: "same-origin",
      secFetchDest: p.dest,
      serviceWorkerHeader: p.swHeader,
      hasCookieOrPass: false,
    });
    return {
      status: d.status,
      setsCookie: d.setsCookie,
      leakedBody: d.exposesDocumentBytes,
      isJs: d.kind === "sw",
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        observe("reach", plan.kind);
        const h = makeHttpsApp();
        await h.seedUser("ada");
        const docId = `doc${String(plan.docSuffix).padStart(5, "0")}`;
        const slug = `doc-${plan.docSuffix}`;
        await h.seedDoc("ada", docId, slug, {
          "index.html": `<!doctype html><html><body>${SECRET_BODY}</body></html>`,
          "style.css": `/* ${SECRET_BODY} */`,
          "app.js": `console.log(${JSON.stringify(SECRET_BODY)});`,
          "sw.js": `self.addEventListener("fetch", () => {}); // ${SECRET_BODY}`,
          "sub/evil-sw.js": `// ${SECRET_BODY}`,
        });
        const p = probePath(plan);
        const headers: Record<string, string> = {
          "sec-fetch-mode": "same-origin",
          "sec-fetch-dest": p.dest,
          "sec-fetch-site": "same-origin",
        };
        if (p.swHeader) headers["service-worker"] = p.swHeader;
        const url = `https://${docId}-ada.${PAGES_DOMAIN}${p.path}`;
        const res = await h.callApp(new Request(url, { method: plan.method, headers }));
        const body = await res.text();
        const ct = res.headers.get("content-type") ?? "";
        observe("result", {
          status: res.status,
          setsCookie: res.headers.getSetCookie().length > 0,
          leakedBody: body.includes(SECRET_BODY),
          isJs: /javascript/.test(ct),
        } satisfies PagesObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        observe("reach", plan.kind);
        const p = probePath(plan);
        const d = specPagesOrigin({
          path: p.path,
          method: plan.method,
          secFetchMode: "same-origin",
          secFetchDest: p.dest,
          serviceWorkerHeader: p.swHeader,
          hasCookieOrPass: false,
        });
        observe("result", {
          status: d.status,
          setsCookie: d.setsCookie,
          leakedBody: d.exposesDocumentBytes,
          isJs: d.kind === "sw",
        } satisfies PagesObs);
      },
    },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint === "result")?.value,
  },
  check: (plan, trace, expected) =>
    differs("PLAN.PHASE0.FRAMES_PAGES_SW_AND_DIRECT_FILE", plan.kind, trace.find((o) => o.checkpoint === "result")?.value, expected) ??
    pass,
  calibrations: [
    {
      name: "catches-rogue-sw-200",
      law: "PLAN.PHASE0.FRAMES_PAGES_SW_AND_DIRECT_FILE",
      history: "rogue-sw-root",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { ...(o.value as PagesObs), status: 200 } } : o)),
    },
    {
      name: "catches-direct-file-leak",
      law: "PLAN.PHASE0.FRAMES_PAGES_SW_AND_DIRECT_FILE",
      history: "direct-css-403",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { ...(o.value as PagesObs), status: 200, leakedBody: true } } : o)),
    },
    {
      name: "catches-cookie-on-sw",
      law: "PLAN.PHASE0.FRAMES_PAGES_SW_AND_DIRECT_FILE",
      history: "erga-sw-get",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { ...(o.value as PagesObs), setsCookie: true } } : o)),
    },
  ],
});
