// Erga Sites Oracle 2: Viewer Decision Caching / Revocation & Document Creation.
// Owns: server/documents/view.ts, server/documents/make.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { HOME_OWNER, HOME_SLUG } from "../../../document/model/names.ts";
import { Directory } from "../../../server/directory/index.ts";
import { makeDoc, newDoc, scratchDoc, startingFiles, templateFiles } from "../../../server/documents/make.ts";
import { FILE } from "../../../server/documents/pages-origin.ts";
import { DECISION_MS, forgetDecisions, locating, viewAddress, viewPublic } from "../../../server/documents/view.ts";
import { runOn, toWeb } from "../../../server/http.ts";
import { BUILD_HEADER, CHECK_HEADER } from "../../../server/live.ts";
import { OWN_ACCOUNT, TEMPLATES } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { signed } from "../../../server/signed.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { MAKE_CHECK_CASES, type MakeCheckCase, runMakeCheckCase } from "./make-checks.ts";
import { runRoute as respond, runViewCheckCase, VIEW_CHECK_CASES, type ViewCheckCase } from "./view-cache-checks.ts";

// ============================================================================
// Oracle 4b: Deep Viewer Cache/Revocation/Role & Document Creation Laws
// ============================================================================

defineOracle<ViewCheckCase | MakeCheckCase>({
  id: "sites.view-make-deep",
  owns: ["server/documents/view.ts", "server/documents/make.ts"],
  law: {
    id: "sites-view-make-deep",
    statement:
      "view.ts enforces decision TTL/epoch/edge-key invalidation, raw-file PDF/sandbox CSP headers, per-role metadata isolation, and ETag/HEAD/prefetch/activity semantics; make.ts enforces /new and /scratch auth/CSRF/onlyDoc/dev boundaries, expiry/modified/title/slug rules, and bounded retries.",
    authority: "server/documents/view.ts; server/documents/make.ts",
  },
  histories: {
    fixed: [...VIEW_CHECK_CASES, ...MAKE_CHECK_CASES],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        const ok =
          kind === "make-newdoc-and-scratchdoc-routes" || kind === "make-doc-expiry-metadata-and-retries"
            ? await runMakeCheckCase(kind)
            : await runViewCheckCase(kind);
        observe("result", { ok });
      },
    },
  ],
  check: (_c, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("sites-view-make-deep", "result", obs, expected, "deep view/make check failed") ?? pass;
  },
  determinism: false,
});

const con = <H>(name: string, build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });

// ============================================================================
// Oracle 5: Viewer Decision Cache, Revocation & Raw Files (`view.ts`)
// ============================================================================

const ViewPlanSchema = Schema.Struct({
  scenario: Schema.Literals([
    "cachedHitEdgeAndPerCallerIsolation",
    "homepageKeptThenForgetAll",
    "linkReaderNeverKept",
    "inFlightRevocationPerDocAndGlobal",
    "rawPdfInlineVsSvgSandbox",
    "rawSignedOutFile",
    "canonicalRedirectAndTrailingSlash",
    "refused403WithAskState",
    "missingDocAndMissingPage404",
    "headAnd304AndBuildCheck",
    "editorAdminFeedbackScratchAndHandOff",
    "agentAndCommenterRoles",
  ]),
});
type ViewPlan = Schema.Schema.Type<typeof ViewPlanSchema>;

interface ViewObs {
  readonly ok: boolean;
  readonly detail: string;
}

defineOracle<ViewPlan, ViewPlan, null>({
  id: "sites.view-decisions",
  owns: ["server/documents/view.ts"],
  law: {
    id: "view-decisions-and-revocation",
    statement:
      "viewAddress/viewPublic cache quiet decisions per-caller in memory and edge for DECISION_MS, forgetDecisions(id)/forgetDecisions() immediately invalidate memory/edge/keptAt and prevent in-flight revocation races, raw files enforce PDF inline vs SVG sandbox CSP, and private docs never leak to signed-out callers.",
    authority: "server/documents/view.ts",
  },
  arbitrary: Arbitrary.schema(ViewPlanSchema),
  histories: {
    fixedSeeds: [0],
    runs: 25,
    constructed: [
      con("cached-hit-edge-and-per-caller", () => ({ scenario: "cachedHitEdgeAndPerCallerIsolation" })),
      con("homepage-kept-and-forget-all", () => ({ scenario: "homepageKeptThenForgetAll" })),
      con("link-reader-never-kept", () => ({ scenario: "linkReaderNeverKept" })),
      con("in-flight-revocation-per-doc-and-global", () => ({ scenario: "inFlightRevocationPerDocAndGlobal" })),
      con("raw-pdf-vs-svg", () => ({ scenario: "rawPdfInlineVsSvgSandbox" })),
      con("raw-signed-out-file", () => ({ scenario: "rawSignedOutFile" })),
      con("canonical-redirect-and-slash", () => ({ scenario: "canonicalRedirectAndTrailingSlash" })),
      con("refused-403", () => ({ scenario: "refused403WithAskState" })),
      con("missing-404", () => ({ scenario: "missingDocAndMissingPage404" })),
      con("head-304-build", () => ({ scenario: "headAnd304AndBuildCheck" })),
      con("editor-admin-feedback-scratch-handoff", () => ({ scenario: "editorAdminFeedbackScratchAndHandOff" })),
      con("roles-agent-commenter", () => ({ scenario: "agentAndCommenterRoles" })),
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        forgetDecisions();
        const sql = memory();
        const dir = new Directory(sql, {
          admins: ["ada"],
          credentialSecret: "local:secret",
          defaults: {
            public_sharing: true,
            feedback: true,
            feedback_context: true,
            delete_docs_after_hours: 24,
          },
        });
        const adaAdmin = { login: "ada", admin: true };
        await Effect.runPromise(dir.users.add(adaAdmin, "bo"));
        const docId = `v${p.scenario
          .slice(0, 7)
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "0")
          .padEnd(7, "1")}`;
        const { doc } = await dir.add({
          id: docId,
          owner: "ada",
          title: "Spec",
          created: 1,
          expires: p.scenario === "editorAdminFeedbackScratchAndHandOff" ? 9_999_999 : null,
          scratch: p.scenario === "editorAdminFeedbackScratchAndHandOff",
          slug: "spec",
          slugSet: true,
        });
        await Effect.runPromise(dir.share({ login: "ada" }, docId, "bo", "viewer"));

        let viewCalls = 0;
        let roleForBo: "viewer" | "editor" | "commenter" | "owner" | null = "viewer";
        let answersSignedOut = false;
        let holdView = false;
        let viewEnteredResolve!: () => void;
        let viewEntered = new Promise<void>((r) => {
          viewEnteredResolve = r;
        });
        let gateViewResolve!: () => void;
        let gateView = new Promise<void>((r) => {
          gateViewResolve = r;
        });
        const resetGate = () => {
          viewEntered = new Promise<void>((r) => {
            viewEnteredResolve = r;
          });
          gateView = new Promise<void>((r) => {
            gateViewResolve = r;
          });
        };

        const edgeMap = new Map<string, Response>();
        const bg: Promise<unknown>[] = [];
        const plat = {
          secret: "view-secret-1234",
          pagesDomain: () => "pages.example.com",
          deploy: { app: "app.example.com", domains: [], version: "v" },
          signIn:
            p.scenario === "editorAdminFeedbackScratchAndHandOff"
              ? {
                  mode: "gate",
                  at: "alb",
                  alb: {
                    signer: "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef",
                    issuer: "https://idp.example.com",
                    client: "sso-c",
                  },
                }
              : { mode: "oauth" },
          directory: dir,
          edge: {
            cache: {
              match: async (k: string) => edgeMap.get(k)?.clone(),
              put: async (k: string, r: Response) => {
                edgeMap.set(k, r.clone());
              },
              delete: async (k: string) => edgeMap.delete(k),
            },
            background: (pr: Promise<unknown>) => {
              bg.push(pr.catch(() => {}));
            },
            siteRecheckMs: 5000,
          },
          docs: {
            view: async (_id: string, who: { login: string } | null, o: { page: string; anyone?: boolean }) => {
              viewCalls++;
              if (holdView) {
                viewEnteredResolve();
                await gateView;
              }
              if (o.anyone) {
                if (!answersSignedOut) return null;
                if (o.page === "cover.png") return { role: "viewer", ver: "v1", file: null, canonical: "", shares: 2, quiet: true };
                if (o.page === "missing") return { role: "viewer", ver: "v1", file: null, canonical: "", quiet: true };
                return { role: "viewer", ver: "v1", file: "index.html", canonical: "", shares: 2, quiet: true };
              }
              if (who?.login === "bo" && !roleForBo) return { role: null, ver: "v1", file: null, canonical: "", quiet: false };
              if (o.page === "paper.pdf" || o.page === "pic.svg" || o.page === "gone.png") {
                return { role: roleForBo ?? "owner", ver: "v1", file: null, canonical: "", shares: 1, quiet: true };
              }
              if (o.page === "missing") return { role: "owner", ver: "v1", file: null, canonical: "", quiet: true };
              if (o.page === "sub") return { role: "owner", ver: "v1", file: "sub.html", canonical: "sub", shares: 1, quiet: true };
              return {
                role: who?.login === "ada" ? "owner" : roleForBo,
                ver: "v1",
                file: "index.html",
                canonical: "",
                shares: 1,
                quiet: true,
              };
            },
            fetch: async (_at: unknown, req: Request) => {
              const path = new URL(req.url).pathname;
              if (path.endsWith(".pdf")) return new Response("%PDF-1.4", { status: 200, headers: { "Content-Type": "application/pdf" } });
              if (path.endsWith(".svg")) return new Response("<svg/>", { status: 200, headers: { "Content-Type": "image/svg+xml" } });
              if (path.endsWith(".png") && !path.includes("gone"))
                return new Response("PNG", { status: 200, headers: { "Content-Type": "image/png" } });
              return new Response("Not found", { status: 404 });
            },
          },
        } as unknown as Platform;

        const bo: Session = { login: "bo", name: "Bo" };
        const ada: Session = { login: "ada", name: "Ada", admin: true };
        const req = (path: string, init?: RequestInit) => new Request(`https://app.example.com${path}`, init);

        let out: ViewObs = { ok: true, detail: "ok" };

        if (p.scenario === "cachedHitEdgeAndPerCallerIsolation") {
          const u = new URL(`https://app.example.com/ada/${doc.slug}`);
          const loc1 = locating(plat, u, "ada", doc.slug);
          const r1 = await respond(viewAddress(bo, "ada", doc.slug, "", loc1), req(`/ada/${doc.slug}`), plat);
          await Promise.all(bg);
          const loc2 = locating(plat, u, "ada", doc.slug);
          const r2 = await respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          // Ada is a distinct caller on same URL -> MUST NOT reuse Bo's cached decision!
          const rAda = await respond(viewAddress(ada, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          // Forgetting another doc must NOT evict docId
          forgetDecisions("other999");
          const r2b = await respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          // Edge cache hit for a fresh decision key pre-seeded in edgeMap (not in isolate memory)
          const edgeKey = `https://app.example.com/_erga-cache/view/ada/${doc.slug}?who=${encodeURIComponent(JSON.stringify({ login: "cy" }))}`;
          const freshEdge = {
            at: Date.now() + 50,
            d: {
              id: docId,
              owner: "ada",
              slug: doc.slug,
              title: "Spec",
              role: "viewer",
              ver: "v1",
              file: "index.html",
              canonical: "",
              shares: 1,
            },
          };
          edgeMap.set(edgeKey, Response.json(freshEdge));
          const callsBeforeEdge = viewCalls;
          const rEdge = await respond(viewAddress({ login: "cy", name: "Cy" }, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const edgeHitWorked = rEdge.status === 200 && viewCalls === callsBeforeEdge;
          // Expired edge entry must be ignored
          const expKey = `https://app.example.com/_erga-cache/view/ada/${doc.slug}?who=${encodeURIComponent(JSON.stringify({ login: "dee" }))}`;
          edgeMap.set(expKey, Response.json({ ...freshEdge, at: Date.now() - DECISION_MS - 1 }));
          await respond(viewAddress({ login: "dee", name: "Dee" }, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const expiredIgnored = viewCalls === callsBeforeEdge + 1;
          // Now revoke Bo and forgetDecisions(docId): must ignore stale edgeMap entry too!
          roleForBo = null;
          forgetDecisions(docId);
          const locAfterForget = locating(plat, u, "ada", doc.slug);
          const r3 = await respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const ok =
            loc1 !== null &&
            loc2 === null &&
            locAfterForget !== null &&
            r1.status === 200 &&
            r2.status === 200 &&
            r2b.status === 200 &&
            rAda.status === 200 &&
            edgeHitWorked &&
            expiredIgnored &&
            r3.status === 403 &&
            viewCalls === 4;
          out = {
            ok,
            detail: ok
              ? "ok"
              : `cache/edge failed: calls=${viewCalls} edgeHit=${edgeHitWorked} expIgn=${expiredIgnored} r3=${r3.status} locAfter=${locAfterForget !== null}`,
          };
        } else if (p.scenario === "homepageKeptThenForgetAll") {
          // Signed out, a share with everyone opens nothing, and the document is not asked: only the default homepage's
          // decision is kept under nobody's key.
          const rById = await runOn(viewPublic("d", docId, "", null), req(`/d/${docId}`), plat);
          await Effect.runPromise(dir.share({ login: "ada" }, docId, "*", "viewer"));
          answersSignedOut = true;
          const r0 = await runOn(viewPublic("ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const r0Again = await runOn(viewPublic("ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const everyoneAsked = viewCalls;
          await dir.add({ id: "vhome001", owner: HOME_OWNER, slug: HOME_SLUG, slugSet: true, title: "Home", created: 1, expires: null });
          const r1Raw = await runOn(viewPublic(HOME_OWNER, HOME_SLUG, "", null), req("/_home"), plat);
          const r2Raw = await runOn(viewPublic(HOME_OWNER, HOME_SLUG, "", null), req("/_home"), plat);
          const r1 = r1Raw ? toWeb(r1Raw) : null;
          const r2 = r2Raw ? toWeb(r2Raw) : null;
          const html = r1 ? await r1.text() : "";
          // The homepage is gone: the kept decision still answers until it is forgotten, then the directory does.
          await dir.remove("vhome001");
          const r2bRaw = await runOn(viewPublic(HOME_OWNER, HOME_SLUG, "", null), req("/_home"), plat);
          const keptCalls = viewCalls;
          forgetDecisions();
          const r3 = await runOn(viewPublic(HOME_OWNER, HOME_SLUG, "", null), req("/_home"), plat);
          const ok =
            rById === null &&
            r0 === null &&
            r0Again === null &&
            everyoneAsked === 0 &&
            r1?.status === 200 &&
            r2?.status === 200 &&
            r2bRaw !== null &&
            keptCalls === 1 &&
            html.includes('name="erga-llm-token"') &&
            r3 === null &&
            viewCalls === 1;
          out = {
            ok,
            detail: ok
              ? "ok"
              : `homepage/forgetAll failed: r0=${r0 === null} r1=${r1?.status} calls=${viewCalls} everyone=${everyoneAsked}`,
          };
        } else if (p.scenario === "linkReaderNeverKept") {
          // A share link's reader (the cookie POST /s/ gives, link-reader.ts) is asked each time, and its decision is
          // kept under no key: whoever comes next with no cookie gets nothing, and so does the reader once the switch is off.
          await Effect.runPromise(dir.config.set(adaAdmin, "signed_out_links", true));
          await Effect.runPromise(dir.share({ login: "ada" }, docId, "/s", "viewer"));
          const link = await dir.links.find((await dir.links.token(docId))!);
          const sealed = await signed("link-reader", Schema.Struct({ doc: Schema.String, hash: Schema.String }), 60).seal(
            plat.secret,
            link!
          );
          const mine = { headers: { cookie: `__Host-erga_link_${docId}=${sealed}` } };
          answersSignedOut = true;
          const at = `/ada/${doc.slug}`;
          const r1Raw = await runOn(viewPublic("ada", doc.slug, "", null), req(at, mine), plat);
          const r2Raw = await runOn(viewPublic("ada", doc.slug, "", null), req(at, mine), plat);
          await Promise.all(bg);
          const readerCalls = viewCalls;
          const html = r1Raw ? await toWeb(r1Raw).text() : "";
          const nobody = await runOn(viewPublic("ada", doc.slug, "", null), req(at), plat);
          const img = await runOn(viewPublic("ada", doc.slug, "cover.png", null), req(`${at}/cover.png`, mine), plat);
          const imgNobody = await runOn(viewPublic("ada", doc.slug, "cover.png", null), req(`${at}/cover.png`), plat);
          const callsOn = viewCalls;
          await Effect.runPromise(dir.config.set(adaAdmin, "signed_out_links", false));
          const off = await runOn(viewPublic("ada", doc.slug, "", null), req(at, mine), plat);
          const ok =
            r1Raw !== null &&
            toWeb(r1Raw).status === 200 &&
            r2Raw !== null &&
            toWeb(r2Raw).status === 200 &&
            readerCalls === 2 &&
            edgeMap.size === 0 &&
            !html.includes('name="erga-llm-token"') &&
            nobody === null &&
            img !== null &&
            toWeb(img).status === 200 &&
            imgNobody === null &&
            callsOn === 3 &&
            off === null &&
            viewCalls === 3;
          out = {
            ok,
            detail: ok
              ? "ok"
              : `link reader kept or refused: calls=${viewCalls} edge=${edgeMap.size} nobody=${nobody === null} off=${off === null}`,
          };
        } else if (p.scenario === "inFlightRevocationPerDocAndGlobal") {
          // 1. Per-doc forgetDecisions(docId) mid-flight
          holdView = true;
          const inFlight1 = respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          await viewEntered;
          roleForBo = null;
          forgetDecisions(docId);
          holdView = false;
          gateViewResolve();
          await inFlight1;
          const after1 = await respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          // 2. Global forgetDecisions() mid-flight
          roleForBo = "viewer";
          resetGate();
          holdView = true;
          const inFlight2 = respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          await viewEntered;
          roleForBo = null;
          forgetDecisions();
          holdView = false;
          gateViewResolve();
          await inFlight2;
          const after2 = await respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const ok = after1.status === 403 && after2.status === 403;
          out = { ok, detail: ok ? "ok" : `in-flight race failed: after1=${after1.status} after2=${after2.status}` };
        } else if (p.scenario === "rawPdfInlineVsSvgSandbox") {
          const pdf = await respond(viewAddress(ada, "ada", doc.slug, "paper.pdf", null), req(`/ada/${doc.slug}/paper.pdf`), plat);
          const svg = await respond(viewAddress(ada, "ada", doc.slug, "pic.svg", null), req(`/ada/${doc.slug}/pic.svg`), plat);
          const gone = await respond(viewAddress(ada, "ada", doc.slug, "gone.png", null), req(`/ada/${doc.slug}/gone.png`), plat);
          const ok =
            pdf.status === 200 &&
            pdf.headers.get("content-disposition") === "inline" &&
            pdf.headers.get("content-security-policy") === "default-src 'none'; frame-ancestors 'self'" &&
            svg.status === 200 &&
            svg.headers.get("content-security-policy") === "sandbox" &&
            svg.headers.get(OWN_ACCOUNT) === "1" &&
            gone.status === 404 &&
            FILE.test("paper.pdf") &&
            !FILE.test("index.html");
          out = { ok, detail: ok ? "ok" : "raw file headers mismatch" };
        } else if (p.scenario === "rawSignedOutFile") {
          // A file of the default homepage, signed out; the same file of a document shared with everyone is nobody's.
          await Effect.runPromise(dir.share({ login: "ada" }, docId, "*", "viewer"));
          await dir.add({ id: "vhome001", owner: HOME_OWNER, slug: HOME_SLUG, slugSet: true, title: "Home", created: 1, expires: null });
          answersSignedOut = true;
          const everyone = await runOn(viewPublic("ada", doc.slug, "cover.png", null), req(`/ada/${doc.slug}/cover.png`), plat);
          const imgRaw = await runOn(viewPublic(HOME_OWNER, HOME_SLUG, "cover.png", null), req("/_home/cover.png"), plat);
          const img = imgRaw ? toWeb(imgRaw) : null;
          const ok =
            everyone === null &&
            img?.status === 200 &&
            (await img.text()) === "PNG" &&
            img.headers.get("content-security-policy") === "sandbox";
          out = { ok, detail: ok ? "ok" : `raw signed-out file failed: ${img?.status} everyone=${everyone === null}` };
        } else if (p.scenario === "canonicalRedirectAndTrailingSlash") {
          const rId = await respond(viewAddress(ada, "d", docId, "", null), req(`/d/${docId}?x=1`), plat);
          const rSlash = await respond(viewAddress(ada, "ada", doc.slug, "", null), req(`/ada/${doc.slug}/`), plat);
          const rSub = await respond(viewAddress(ada, "ada", doc.slug, "sub", null), req(`/ada/${doc.slug}/sub`), plat);
          const ok =
            rId.status === 302 &&
            rId.headers.get("location") === `/ada/${doc.slug}?x=1` &&
            rId.headers.get("cache-control") === "no-store" &&
            rSlash.status === 200 &&
            rSub.status === 200;
          out = { ok, detail: ok ? "ok" : `canonical check failed: rId=${rId.status} rSlash=${rSlash.status} rSub=${rSub.status}` };
        } else if (p.scenario === "refused403WithAskState") {
          roleForBo = null;
          const r1 = await respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const html1 = await r1.text();
          await Effect.runPromise(dir.requests.ask(docId, "bo"));
          const r2 = await respond(viewAddress(bo, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const html2 = await r2.text();
          const ok =
            r1.status === 403 &&
            html1.includes("Ask ada for access") &&
            html1.includes(`data-doc="${docId}"`) &&
            r2.status === 403 &&
            html2.includes(">Asked</button>");
          out = { ok, detail: ok ? "ok" : `refused403 failed: r1=${r1.status} r2=${r2.status}` };
        } else if (p.scenario === "missingDocAndMissingPage404") {
          const badId = await respond(viewAddress(ada, "d", "BAD!", "", null), req("/d/BAD!"), plat);
          const badOwner = await respond(viewAddress(ada, "-bad-", "spec", "", null), req("/-bad-/spec"), plat);
          const noDoc = await respond(viewAddress(ada, "ada", "nope", "", null), req("/ada/nope"), plat);
          const noPg = await respond(viewAddress(ada, "ada", doc.slug, "missing", null), req(`/ada/${doc.slug}/missing`), plat);
          const ok =
            badId.status === 404 &&
            badOwner.status === 404 &&
            noDoc.status === 404 &&
            (await noDoc.text()).includes("no document here") &&
            noPg.status === 404 &&
            (await noPg.text()).includes("no page here");
          out = { ok, detail: ok ? "ok" : "404 checks failed" };
        } else if (p.scenario === "headAnd304AndBuildCheck") {
          const build = await respond(
            viewAddress(ada, "ada", doc.slug, "", null),
            req(`/ada/${doc.slug}`, { headers: { [CHECK_HEADER]: "build" } }),
            plat
          );
          const full = await respond(viewAddress(ada, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`), plat);
          const etag = full.headers.get("etag") ?? "";
          const r304 = await respond(
            viewAddress(ada, "ada", doc.slug, "", null),
            req(`/ada/${doc.slug}`, { headers: { "If-None-Match": `W/${etag}` } }),
            plat
          );
          const head = await respond(viewAddress(ada, "ada", doc.slug, "", null), req(`/ada/${doc.slug}`, { method: "HEAD" }), plat);
          const ok =
            build.status === 204 &&
            !!build.headers.get(BUILD_HEADER) &&
            full.status === 200 &&
            r304.status === 304 &&
            head.status === 200 &&
            (await head.text()) === "" &&
            DECISION_MS === 10_000;
          out = { ok, detail: ok ? "ok" : "head/304/build failed" };
        } else if (p.scenario === "editorAdminFeedbackScratchAndHandOff") {
          const r = await respond(viewAddress(ada, "ada", doc.slug, "", null), req(`/ada/${doc.slug}?edit`), plat);
          const html = await r.text();
          const linkHdr = r.headers.get("link") ?? "";
          const ok =
            r.status === 200 &&
            html.includes('name="erga-base"') &&
            !html.includes('name="erga-share"') &&
            html.includes("feedbackContext") &&
            !html.includes("accept.pages.example.com") &&
            !linkHdr.includes("accept.pages.example.com");
          out = { ok, detail: ok ? "ok" : `editor/scratch mismatch: link=${linkHdr}` };
        } else {
          roleForBo = "commenter";
          const commenterRes = await respond(
            viewAddress({ login: "bo", name: "Bo", avatar: "a1" }, "ada", doc.slug, "", null),
            req(`/ada/${doc.slug}`),
            plat
          );
          const commenterHtml = await commenterRes.text();
          const agentSession: Session = {
            login: "ada",
            name: "Ada",
            agent: {
              id: "g1",
              login: "ada",
              label: "bot",
              scope: "documents",
              docId: null,
              expires: 9_999_999_999_999,
              created: 1,
              lastUsed: null,
            },
          };
          const agentRes = await respond(viewAddress(agentSession, "ada", doc.slug, "", null), req(`/ada/${doc.slug}?edit`), plat);
          const agentHtml = await agentRes.text();
          const ok =
            commenterRes.status === 200 &&
            !commenterHtml.includes('name="erga-base"') &&
            agentRes.status === 200 &&
            !agentHtml.includes('name="erga-base"') &&
            !agentHtml.includes('name="erga-share"');
          out = { ok, detail: ok ? "ok" : "role isolation failed" };
        }

        await Promise.all(bg);
        forgetDecisions();
        observe("view", out);
      },
    },
  ],
  check(_p, trace) {
    const o = trace[0]!.value as ViewObs;
    return o.ok ? pass : violation("view-decisions-and-revocation", "view", o.detail, { actual: o, expected: { ok: true } });
  },
});

// ============================================================================
// Oracle 6: Document Creation, CSRF Confirm & Rollback (`make.ts`)
// ============================================================================

const MakePlanSchema = Schema.Struct({
  scenario: Schema.Literals([
    "makeUploadedVsScratchExpiry",
    "makeRetriesAndRollbackOnCreateFail",
    "makeFixedIdCollisionReturnsNull",
    "newDocCrossSiteConfirms",
    "newDocOnlyDoc403",
    "newDocUnknownTemplate404",
    "newDocSignedOutRedirects",
    "newDocFromUnauthorized404",
    "newDocFromAuthorizedAndTemplate",
    "newDocDevCustomIdAndUnedited",
    "scratchDocFlowAndCrossSite",
    "templateFilesMissing",
  ]),
  uploaded: Schema.Boolean,
  scratch: Schema.Boolean,
  deleteAfterHours: Schema.NullOr(Schema.Literals([24, 72])),
});
type MakePlan = Schema.Schema.Type<typeof MakePlanSchema>;

interface MakeObs {
  readonly ok: boolean;
  readonly detail: string;
}

defineOracle<MakePlan, MakePlan, null>({
  id: "sites.make-doc",
  owns: ["server/documents/make.ts"],
  law: {
    id: "make-doc-safety",
    statement:
      "makeDoc sets expiry strictly per uploaded/scratch/unedited/config rules, rolls back directory rows when docs.create fails, and caps retries; newDoc/scratchDoc enforce sign-in, onlyDoc, CSRF confirmation, template existence, and copy permissions.",
    authority: "server/documents/make.ts",
  },
  arbitrary: Arbitrary.schema(MakePlanSchema),
  histories: {
    fixedSeeds: [0],
    runs: 28,
    constructed: [
      con("uploaded-never-expires-unless-scratch", () => ({
        scenario: "makeUploadedVsScratchExpiry",
        uploaded: true,
        scratch: false,
        deleteAfterHours: 24,
      })),
      con("scratch-always-expires-even-if-uploaded", () => ({
        scenario: "makeUploadedVsScratchExpiry",
        uploaded: true,
        scratch: true,
        deleteAfterHours: 24,
      })),
      con("rollback-on-create-failure", () => ({
        scenario: "makeRetriesAndRollbackOnCreateFail",
        uploaded: false,
        scratch: false,
        deleteAfterHours: null,
      })),
      con("fixed-id-collision-returns-null", () => ({
        scenario: "makeFixedIdCollisionReturnsNull",
        uploaded: false,
        scratch: false,
        deleteAfterHours: null,
      })),
      con("new-doc-csrf-confirm", () => ({ scenario: "newDocCrossSiteConfirms", uploaded: false, scratch: false, deleteAfterHours: null })),
      con("new-doc-onlydoc-403", () => ({ scenario: "newDocOnlyDoc403", uploaded: false, scratch: false, deleteAfterHours: null })),
      con("new-doc-unknown-template-404", () => ({
        scenario: "newDocUnknownTemplate404",
        uploaded: false,
        scratch: false,
        deleteAfterHours: null,
      })),
      con("new-doc-signed-out", () => ({ scenario: "newDocSignedOutRedirects", uploaded: false, scratch: false, deleteAfterHours: null })),
      con("new-doc-from-unauthorized", () => ({
        scenario: "newDocFromUnauthorized404",
        uploaded: false,
        scratch: false,
        deleteAfterHours: null,
      })),
      con("new-doc-from-authorized-and-template", () => ({
        scenario: "newDocFromAuthorizedAndTemplate",
        uploaded: false,
        scratch: false,
        deleteAfterHours: null,
      })),
      con("new-doc-dev-custom-id", () => ({
        scenario: "newDocDevCustomIdAndUnedited",
        uploaded: false,
        scratch: false,
        deleteAfterHours: null,
      })),
      con("scratch-doc-flow", () => ({ scenario: "scratchDocFlowAndCrossSite", uploaded: false, scratch: true, deleteAfterHours: 24 })),
      con("template-files-missing", () => ({ scenario: "templateFilesMissing", uploaded: false, scratch: false, deleteAfterHours: null })),
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const sql = memory();
        const dir = new Directory(sql, { admins: ["ada"], defaults: { delete_docs_after_hours: p.deleteAfterHours } });
        await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo"));
        let createFailsLeft = 0;
        let session: Session | null = { login: "ada", name: "Ada" };
        let devMode = false;
        const removed: string[] = [];
        const realRemove = dir.remove.bind(dir);
        dir.remove = async (id: string) => {
          removed.push(id);
          return realRemove(id);
        };
        const secondTpl = TEMPLATES[1]!;
        const plat = {
          directory: dir,
          templates: async (folder: string) =>
            (
              ({
                [TEMPLATES[0]!.files]: { "index.html": "<h1>Blank</h1>" },
                [secondTpl.files]: { "index.html": `<h1>${secondTpl.name}</h1>` },
              }) as Record<string, Record<string, string>>
            )[folder] ?? null,
          dev: () => devMode,
          sessionOf: async () => session,
          docs: {
            create: async () => {
              if (createFailsLeft > 0) {
                createFailsLeft--;
                return false;
              }
              return true;
            },
            snapshot: async () => ({ files: { "index.html": "<h1>Copy</h1>" }, index: "index.html" }),
          },
        } as unknown as Platform;

        let out: MakeObs = { ok: true, detail: "ok" };

        if (p.scenario === "makeUploadedVsScratchExpiry") {
          const doc = await makeDoc(plat, "ada", { "index.html": "<h1>T</h1>" }, { uploaded: p.uploaded, scratch: p.scratch });
          const shouldExpire = !(p.uploaded && !p.scratch) && p.deleteAfterHours !== null;
          const ok = !!doc && (doc.expires !== null) === shouldExpire && (p.scratch ? doc.slug === doc.id && doc.scratch === true : true);
          out = { ok, detail: ok ? "ok" : `expiry/scratch mismatch: expires=${doc?.expires} should=${shouldExpire}` };
        } else if (p.scenario === "makeRetriesAndRollbackOnCreateFail") {
          createFailsLeft = 5;
          const failed = await makeDoc(plat, "ada", { "index.html": "<h1>X</h1>" }, {});
          const ok1 = failed === null && removed.length === 5;
          createFailsLeft = 2;
          const okDoc = await makeDoc(plat, "ada", { "index.html": "<h1>X</h1>" }, { title: "Custom", slug: "custom" });
          const ok2 = okDoc !== null && okDoc.title === "Custom" && okDoc.slug === "custom" && removed.length === 7;
          out = { ok: ok1 && ok2, detail: ok1 && ok2 ? "ok" : `retry/rollback failed removed=${removed.length}` };
        } else if (p.scenario === "makeFixedIdCollisionReturnsNull") {
          const first = await makeDoc(plat, "ada", { "index.html": "<h1>1</h1>" }, { id: "fixed123", atId: true });
          const dup = await makeDoc(plat, "ada", { "index.html": "<h1>2</h1>" }, { id: "fixed123" });
          const ok = first !== null && first.slug === "fixed123" && dup === null;
          out = { ok, detail: ok ? "ok" : "fixed id collision failed" };
        } else if (p.scenario === "newDocCrossSiteConfirms") {
          const r = await respond(
            newDoc,
            new Request("https://app.example.com/new", { headers: { "Sec-Fetch-Site": "cross-site" } }),
            plat
          );
          const ok = r.status === 200 && (await r.text()).includes('method="post"');
          out = { ok, detail: ok ? "ok" : `expected confirm form, got ${r.status}` };
        } else if (p.scenario === "newDocOnlyDoc403") {
          session = { login: "ada", name: "Ada", onlyDoc: "abcd1234" };
          const r = await respond(
            newDoc,
            new Request("https://app.example.com/new", { headers: { "Sec-Fetch-Site": "same-origin" } }),
            plat
          );
          out = { ok: r.status === 403, detail: `status=${r.status}` };
        } else if (p.scenario === "newDocUnknownTemplate404") {
          const r = await respond(
            newDoc,
            new Request("https://app.example.com/new?template=nonexistent", { headers: { "Sec-Fetch-Site": "same-origin" } }),
            plat
          );
          out = { ok: r.status === 404, detail: `status=${r.status}` };
        } else if (p.scenario === "newDocSignedOutRedirects") {
          session = null;
          const r1 = await respond(newDoc, new Request("https://app.example.com/new?template=page"), plat);
          const r2 = await respond(newDoc, new Request("https://app.example.com/new"), plat);
          const r3 = await respond(scratchDoc, new Request("https://app.example.com/scratch"), plat);
          const ok =
            r1.status === 302 &&
            r1.headers.get("location") === `/auth/sign-in?next=${encodeURIComponent("/new?template=page")}` &&
            r2.status === 302 &&
            r2.headers.get("location") === `/auth/sign-in?next=${encodeURIComponent("/new")}` &&
            r3.status === 302 &&
            r3.headers.get("location") === `/auth/sign-in?next=${encodeURIComponent("/scratch")}`;
          out = { ok, detail: `signedOut r1=${r1.headers.get("location")} r2=${r2.headers.get("location")}` };
        } else if (p.scenario === "newDocFromUnauthorized404") {
          await dir.add({ id: "priv1234", owner: "ada", title: "Secret", created: 1, expires: null });
          session = { login: "bo", name: "Bo" };
          const start = await startingFiles(plat, "priv1234", { login: "bo" });
          const startNoWho = await startingFiles(plat, "priv1234");
          const startBadId = await startingFiles(plat, "BAD!", { login: "ada" });
          const r = await respond(
            newDoc,
            new Request("https://app.example.com/new?from=priv1234", { headers: { "Sec-Fetch-Site": "same-origin" } }),
            plat
          );
          out = {
            ok: start === null && startNoWho === null && startBadId === null && r.status === 404,
            detail: `unauthorized copy status=${r.status}`,
          };
        } else if (p.scenario === "newDocFromAuthorizedAndTemplate") {
          await dir.add({ id: "pub01234", owner: "ada", title: "Orig", created: 1, expires: null });
          await Effect.runPromise(dir.share({ login: "ada" }, "pub01234", "bo", "viewer"));
          session = { login: "bo", name: "Bo" };
          const startCopy = await startingFiles(plat, "pub01234", { login: "bo" });
          const startTpl = await startingFiles(plat, null, { login: "bo" }, secondTpl);
          const rCopy = await respond(
            newDoc,
            new Request("https://app.example.com/new?from=pub01234", { headers: { "Sec-Fetch-Site": "same-origin" } }),
            plat
          );
          const rTpl = await respond(
            newDoc,
            new Request(`https://app.example.com/new?template=${secondTpl.id}`, { headers: { "Sec-Fetch-Site": "same-origin" } }),
            plat
          );
          const rConfirmTpl = await respond(
            newDoc,
            new Request(`https://app.example.com/new?template=${secondTpl.id}`, { headers: { "Sec-Fetch-Site": "cross-site" } }),
            plat
          );
          const ok =
            startCopy?.files["index.html"] === "<h1>Copy</h1>" &&
            startTpl?.files["index.html"] === `<h1>${secondTpl.name}</h1>` &&
            rCopy.status === 302 &&
            rTpl.status === 302 &&
            rConfirmTpl.status === 200 &&
            (await rConfirmTpl.text()).includes(secondTpl.name);
          out = { ok, detail: `authCopy/tpl ok=${ok}` };
        } else if (p.scenario === "newDocDevCustomIdAndUnedited") {
          devMode = true;
          const r = await respond(
            newDoc,
            new Request("https://app.example.com/new?id=devdoc12&unedited=5000", { headers: { "Sec-Fetch-Site": "same-origin" } }),
            plat
          );
          const row = await dir.get("devdoc12");
          out = { ok: r.status === 302 && row !== null && row.expires !== null, detail: `dev custom id status=${r.status}` };
        } else if (p.scenario === "scratchDocFlowAndCrossSite") {
          const cross = await respond(
            scratchDoc,
            new Request("https://app.example.com/scratch", { headers: { "Sec-Fetch-Site": "cross-site" } }),
            plat
          );
          const same = await respond(
            scratchDoc,
            new Request("https://app.example.com/scratch", { headers: { "Sec-Fetch-Site": "same-origin" } }),
            plat
          );
          out = {
            ok: cross.status === 200 && same.status === 302 && (same.headers.get("location") ?? "").includes("?edit"),
            detail: "scratch",
          };
        } else {
          const only = (files: Record<string, string> | null) => ({ templates: async () => files }) as unknown as Platform;
          const missing = await templateFiles(only(null), TEMPLATES[0]!);
          const noIndex = await templateFiles(only({ "other.txt": "x" }), TEMPLATES[0]!);
          out = { ok: missing === null && noIndex === null, detail: "templateFiles" };
        }

        observe("make", out);
      },
    },
  ],
  check(_p, trace) {
    const o = trace[0]!.value as MakeObs;
    return o.ok ? pass : violation("make-doc-safety", "make", o.detail, { actual: o, expected: { ok: true } });
  },
});
