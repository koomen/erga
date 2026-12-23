// Erga Sites Oracle 3: Published Site LLM Tokens, Site Rendering & Publishing Lifecycle.
// Owns: server/sites/llm-token.ts, server/sites/render.ts, server/sites/publishing.ts, server/sites/state.ts, server/sites/snapshot.ts.

import { Arbitrary, Schema } from "effect";
import type { DocRow } from "../../../server/directory/index.ts";
import { signed } from "../../../server/signed.ts";
import { PAGE_TOKEN_MS, pageToken, TOKEN_SLOT, tokenOk } from "../../../server/sites/llm-token.ts";
import { Publishing, type PublishingDeps, type SiteFiles } from "../../../server/sites/publishing.ts";
import { BAND, LIVE_FILES, renderSite, siteHeader, withBand, withControls, withLlm, withToken } from "../../../server/sites/render.ts";
import { type Answer, type LivePage, type Served, tagOf } from "../../../server/sites/snapshot.ts";
import { docRow, memorySite } from "../../../tests/helpers/sites.ts";
import { FaultyStorage } from "../data/faulty-storage.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { checkRenderBoundaries, checkSnapshotBoundaries, checkStateAndPublishingBoundaries } from "./publishing-render-checks.ts";
import { ToyPublishing, toyPageToken, toySeal, toyTokenOk } from "./toy.ts";

const otherKind = signed("other-purpose", Schema.Struct({ doc: Schema.String }), 3600);

const con = <H>(name: string, build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const NOW_T = 1_800_000_000_000;

// ============================================================================
// Oracle 7: Published Site LLM Token (`llm-token.ts`)
// ============================================================================

const LlmTokenPlanSchema = Schema.Struct({
  doc: Schema.Literals(["doc12345", "home0000", ""]),
  checkDoc: Schema.Literals(["doc12345", "other999", ""]),
  secret: Schema.Literals(["site-secret-1", "site-secret-2"]),
  checkSecret: Schema.Literals(["site-secret-1", "site-secret-2"]),
  dtMs: Schema.Literals([0, PAGE_TOKEN_MS - 1, PAGE_TOKEN_MS, PAGE_TOKEN_MS + 10_000]),
  tamper: Schema.Literals(["none", "undefined", "empty", "flipSig", "truncateSig", "otherPurpose"]),
});
type LlmTokenPlan = Schema.Schema.Type<typeof LlmTokenPlanSchema>;

interface LlmTokenObs {
  readonly ok: boolean;
}

defineOracle<LlmTokenPlan, LlmTokenPlan, LlmTokenObs>({
  id: "sites.llm-token",
  owns: ["server/sites/llm-token.ts"],
  law: {
    id: "llm-token-integrity",
    statement:
      "pageToken/tokenOk binds to one document for PAGE_TOKEN_MS under the server's secret and rejects expired, missing, tampered, truncated, cross-document, and cross-purpose tokens.",
    authority: "server/sites/llm-token.ts",
  },
  arbitrary: Arbitrary.schema(LlmTokenPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("valid-just-before-expiry", () => ({
        doc: "doc12345",
        checkDoc: "doc12345",
        secret: "site-secret-1",
        checkSecret: "site-secret-1",
        dtMs: PAGE_TOKEN_MS - 1,
        tamper: "none",
      })),
      con("expired-at-exact-boundary", () => ({
        doc: "doc12345",
        checkDoc: "doc12345",
        secret: "site-secret-1",
        checkSecret: "site-secret-1",
        dtMs: PAGE_TOKEN_MS,
        tamper: "none",
      })),
      con("cross-doc-rejected", () => ({
        doc: "doc12345",
        checkDoc: "other999",
        secret: "site-secret-1",
        checkSecret: "site-secret-1",
        dtMs: 0,
        tamper: "none",
      })),
      con("other-purpose-cannot-pass-as-llm-token", () => ({
        doc: "doc12345",
        checkDoc: "doc12345",
        secret: "site-secret-1",
        checkSecret: "site-secret-1",
        dtMs: 0,
        tamper: "otherPurpose",
      })),
      con("truncated-sig-rejected", () => ({
        doc: "doc12345",
        checkDoc: "doc12345",
        secret: "site-secret-1",
        checkSecret: "site-secret-1",
        dtMs: 0,
        tamper: "truncateSig",
      })),
    ],
  },
  model: (p) => ({ ok: p.tamper === "none" && p.secret === p.checkSecret && p.doc === p.checkDoc && p.dtMs < PAGE_TOKEN_MS }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        let tok: string | undefined = await pageToken(p.secret, p.doc, NOW_T);
        if (p.tamper === "undefined") tok = undefined;
        else if (p.tamper === "empty") tok = "";
        else if (p.tamper === "flipSig") tok = tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A");
        else if (p.tamper === "truncateSig") tok = tok.slice(0, -8);
        else if (p.tamper === "otherPurpose") tok = await otherKind.seal(p.secret, { doc: p.doc }, { now: NOW_T });
        observe("llm", { ok: await tokenOk(p.checkSecret, tok, p.checkDoc, NOW_T + p.dtMs) } satisfies LlmTokenObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      async drive(p, observe) {
        let tok: string | undefined = toyPageToken(p.secret, p.doc, NOW_T);
        if (p.tamper === "undefined") tok = undefined;
        else if (p.tamper === "empty") tok = "";
        else if (p.tamper === "flipSig") tok = tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A");
        else if (p.tamper === "truncateSig") tok = tok.slice(0, -8);
        else if (p.tamper === "otherPurpose") tok = toySeal(p.secret, "other-purpose", { doc: p.doc }, Math.floor(NOW_T / 1000) + 3600);
        observe("llm", { ok: toyTokenOk(p.checkSecret, tok, p.checkDoc, NOW_T + p.dtMs) } satisfies LlmTokenObs);
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(_p, trace, expected) {
    const obs = trace[0]!.value as LlmTokenObs;
    return differs("llm-token-integrity", "llm", obs, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 8: Published Site HTML Rendering & Rewriting (`render.ts`)
// ============================================================================

const RenderPlanSchema = Schema.Struct({
  scenario: Schema.Literals([
    "fullAssetRewritingAndGuards",
    "bodyAtIndexZeroGetsTitle",
    "redirectsNeverRewritten",
    "withTokenDollarSafe",
    "noHeadAndClosingHtmlVariants",
    "baseTagAndSubfolderIndex",
    "nonHtmlAndMissingReject",
    "withLlmAndControlsAndHeader",
  ]),
});
type RenderPlan = Schema.Schema.Type<typeof RenderPlanSchema>;

interface RenderObs {
  readonly ok: boolean;
  readonly detail: string;
}

defineOracle<RenderPlan, RenderPlan, null>({
  id: "sites.render",
  owns: ["server/sites/render.ts"],
  law: {
    id: "site-render-invariants",
    statement:
      "renderSite rewrites relative snapshot assets (attributes, srcset, CSS, <base>) to /_home-files/<gen>/ while preserving empty/external/root/fragment/data/malformed/_redirects URLs, injects viewport/site-llm/title (even when <body> starts at index 0), rejects non-HTML/missing index, and withToken/withBand/withLlm/withControls/siteHeader preserve structure safely (siteHeader: Edit for an editor, else Clone in its place, never New document).",
    authority: "server/sites/render.ts",
  },
  arbitrary: Arbitrary.schema(RenderPlanSchema),
  histories: {
    fixedSeeds: [0],
    runs: 25,
    constructed: [
      con("full-asset-rewriting-and-guards", () => ({ scenario: "fullAssetRewritingAndGuards" })),
      con("body-at-index-zero-gets-title", () => ({ scenario: "bodyAtIndexZeroGetsTitle" })),
      con("redirects-never-rewritten", () => ({ scenario: "redirectsNeverRewritten" })),
      con("with-token-dollar-safe", () => ({ scenario: "withTokenDollarSafe" })),
      con("no-head-and-closing-html", () => ({ scenario: "noHeadAndClosingHtmlVariants" })),
      con("base-tag-and-subfolder-index", () => ({ scenario: "baseTagAndSubfolderIndex" })),
      con("non-html-and-missing-reject", () => ({ scenario: "nonHtmlAndMissingReject" })),
      con("llm-controls-header", () => ({ scenario: "withLlmAndControlsAndHeader" })),
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const baseFiles: Record<string, string | Uint8Array> = {
          "index.html": "",
          "style.css": "body{}",
          "img/a b.png": new Uint8Array([1, 2]),
          "img/hero.png": new Uint8Array([3, 4]),
          "app.js": "console.log(1)",
          "video.mp4": new Uint8Array([5]),
          _redirects: "/old /new 301",
        };
        const run = (html: string | Uint8Array, index = "index.html", extra: Record<string, string | Uint8Array> = {}) =>
          renderSite({
            index,
            files: { ...baseFiles, ...extra, [index]: html },
            gen: "gen1",
            title: "Doc Title",
            doc: "abcd1234",
            address: "/ada/site",
          });

        let out: RenderObs = { ok: true, detail: "ok" };

        if (p.scenario === "fullAssetRewritingAndGuards") {
          const r = await run(
            `<!doctype html><html><head><meta name="viewport" content="width=1"><title>First</title><title>Second</title>` +
              `<link rel="stylesheet" href="style.css?v=1#top"><meta property="og:image" content="img/hero.png">` +
              `<style>@import "style.css"; @import "missing.css"; .a{background:url('img/a%20b.png')} .b{background:url(/abs.png)} .c{background:url(https://cdn.example.com/x.png)} .d{background:url(#frag)} .e{background:url("")} .f{background:url(data:text/plain,a)} .g{background:url(%ZZ)}</style>` +
              `<script src="./app.js"></script></head><body>` +
              `<img src="img/a%20b.png" srcset="img/hero.png 1x, , img/a%20b.png 2x, https://cdn.example.com/y.png 3x">` +
              `<video poster="img/hero.png"><source src="video.mp4"></video>` +
              `<svg><image href="img/hero.png"/><use xlink:href="img/hero.png"/></svg>` +
              `<object data="img/hero.png"></object><div style="background:url(img/hero.png)"></div><div style="color:red"></div>` +
              `<img src=""><img src="#h"><img src="/r.png"><img src="//other.example/x.png"><img src="javascript:void(0)"><img src="%ZZ"><img src="missing.png"></body></html>`
          );
          const all = r.before + r.after;
          const ok =
            all.includes(`href="${LIVE_FILES}gen1/style.css?v=1#top"`) &&
            all.includes(`@import "${LIVE_FILES}gen1/style.css"`) &&
            all.includes(`@import "missing.css"`) &&
            all.includes(`url('${LIVE_FILES}gen1/img/a%20b.png')`) &&
            all.includes(`url(/abs.png)`) &&
            all.includes(`url(https://cdn.example.com/x.png)`) &&
            all.includes(`url(#frag)`) &&
            all.includes(`url(data:text/plain,a)`) &&
            all.includes(`src="${LIVE_FILES}gen1/app.js"`) &&
            all.includes(
              `srcset="${LIVE_FILES}gen1/img/hero.png 1x, , ${LIVE_FILES}gen1/img/a%20b.png 2x, https://cdn.example.com/y.png 3x"`
            ) &&
            all.includes(`poster="${LIVE_FILES}gen1/img/hero.png"`) &&
            all.includes(`data="${LIVE_FILES}gen1/img/hero.png"`) &&
            all.includes(`src="missing.png"`) &&
            all.includes(`src=""`) &&
            all.includes(`src="#h"`) &&
            all.includes(`src="/r.png"`) &&
            all.includes(`src="//other.example/x.png"`) &&
            all.includes(`src="%ZZ"`) &&
            all.includes(`style="color:red"`) &&
            all.includes("<title>First</title><title>Second</title>") &&
            !all.includes(`content="width=1"`) &&
            all.includes(JSON.stringify(TOKEN_SLOT)) &&
            r.after.startsWith("</body>");
          out = { ok, detail: ok ? "ok" : "asset rewriting/guards mismatch" };
        } else if (p.scenario === "bodyAtIndexZeroGetsTitle") {
          const r = await run(`<body><svg><title>Icon</title></svg><p>Hi</p></body>`);
          const all = r.before + r.after;
          const ok = all.includes("<title>Doc Title</title>") && all.includes("<title>Icon</title>");
          out = { ok, detail: ok ? "ok" : "missing <title>Doc Title</title> when <body> starts at 0" };
        } else if (p.scenario === "redirectsNeverRewritten") {
          const r = await run(`<!doctype html><html><head></head><body><img src="_redirects"></body></html>`);
          const all = r.before + r.after;
          const ok = !all.includes(`${LIVE_FILES}gen1/_redirects`) && all.includes('src="_redirects"');
          out = { ok, detail: ok ? "ok" : "_redirects was rewritten into snapshot URL" };
        } else if (p.scenario === "withTokenDollarSafe") {
          const r = await run(`<!doctype html><html><head></head><body>Hi</body></html>`);
          const tok = "abc$&def$$ghi";
          const replaced = withToken(r.before, tok);
          const ok = replaced.includes(JSON.stringify(tok)) && !replaced.includes(JSON.stringify(TOKEN_SLOT));
          out = { ok, detail: ok ? "ok" : "withToken mangled $ sequences" };
        } else if (p.scenario === "noHeadAndClosingHtmlVariants") {
          const r1 = await run(new TextEncoder().encode(`<!DOCTYPE html><p>Plain</p>`));
          const r2 = await run(`<html><body><p>NoBodyClose</p></html>`);
          const r3 = await run(`<html><head></head><body>Hi</body></html>`);
          const ok =
            r1.before.startsWith('<!DOCTYPE html><meta name="viewport"') &&
            r1.after === "" &&
            r1.before.includes("<title>Doc Title</title>") &&
            r2.after === "</html>" &&
            r3.before.includes('<head><meta name="viewport"') &&
            r3.before.includes("<title>Doc Title</title>");
          out = { ok, detail: ok ? "ok" : "no-head / closing-html mismatch" };
        } else if (p.scenario === "baseTagAndSubfolderIndex") {
          const r1 = await run(
            `<!doctype html><head><base href="img/"><base href="http://[bad"></head><body><img src="hero.png"><img src="../style.css"></body>`
          );
          const r2 = await run(`<!doctype html><head></head><body><img src="hero.png"><img src="../style.css"></body>`, "img/page.html");
          const ok =
            r1.before.includes(`src="${LIVE_FILES}gen1/img/hero.png"`) &&
            r1.before.includes(`src="${LIVE_FILES}gen1/style.css"`) &&
            r2.before.includes(`src="${LIVE_FILES}gen1/img/hero.png"`) &&
            r2.before.includes(`src="${LIVE_FILES}gen1/style.css"`);
          out = { ok, detail: ok ? "ok" : "base tag / subfolder resolution failed" };
        } else if (p.scenario === "nonHtmlAndMissingReject") {
          let nonHtml = false;
          let missing = false;
          try {
            await renderSite({
              index: "readme.md",
              files: { "readme.md": "# hi" },
              gen: "g",
              title: "T",
              doc: "abcd1234",
              address: "/ada/x",
            });
          } catch {
            nonHtml = true;
          }
          try {
            await renderSite({ index: "missing.html", files: {}, gen: "g", title: "T", doc: "abcd1234", address: "/ada/x" });
          } catch {
            missing = true;
          }
          out = { ok: nonHtml && missing, detail: `nonHtml=${nonHtml} missing=${missing}` };
        } else {
          const base = `<!doctype html><html><head><title>Sub</title></head><body><p>Sub</p></body></html>`;
          const llm1 = withLlm(base, "abcd1234", "tok1", "/ada/site", "/_erga", "sub.html");
          const llm2 = withLlm(`<!doctype html><p>NoHead</p>`, "abcd1234", "tok1", "/ada/site");
          const hdr1 = siteHeader({ clone: "/new?from=abcd1234", edit: "/ada/site?edit", account: null, here: "/sub", doc: "abcd1234" });
          const hdr2 = siteHeader({ clone: "/new", edit: null, account: null, here: "/" });
          const ctrl1 = withControls(llm1, hdr1);
          const ctrl2 = withControls(`<p>NoBody</p>`, hdr2);
          const banded = withBand((await run(base)).before);
          const ok =
            llm1.includes('"/_erga"') &&
            llm1.includes('"sub.html"') &&
            llm2.startsWith("<!doctype html><script>") &&
            ctrl1.includes(BAND) &&
            ctrl1.includes('<erga-controls data-doc="abcd1234">') &&
            ctrl1.includes("erga-edit-button") &&
            ctrl2.endsWith(hdr2) &&
            !hdr2.includes("erga-edit-button") &&
            !hdr2.includes("data-doc=") &&
            // Clone only in the pencil's place (someone who can't edit); no New document (+) on either.
            !hdr1.includes("erga-clone-button") &&
            hdr2.includes('class="erga-view-button erga-clone-button"') &&
            hdr2.includes('href="/new"') &&
            !hdr1.includes("erga-new-btn") &&
            !hdr2.includes("erga-new-btn") &&
            banded.includes(BAND);
          const bErr = ok ? await checkRenderBoundaries() : null;
          out = { ok: ok && bErr === null, detail: bErr ?? (ok ? "ok" : "withLlm/withControls/siteHeader failed") };
        }

        observe("render", out);
      },
    },
  ],
  check(_p, trace) {
    const o = trace[0]!.value as RenderObs;
    return o.ok ? pass : violation("site-render-invariants", "render", o.detail, { actual: o, expected: { ok: true } });
  },
});

// ============================================================================
// Oracle 9: Publishing Lifecycle, Persistence, Pruning & Races (`publishing.ts`)
// ============================================================================

const PubOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("link"), doc: Schema.Literals(["d1", "d2"]), bars: Schema.Boolean, replace: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("publish"), doc: Schema.Literals(["d1", "d2"]) }),
  Schema.Struct({ op: Schema.Literal("alarm"), fail: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("unlink"), doc: Schema.Literals(["d1", "d2"]) }),
  Schema.Struct({ op: Schema.Literal("forget"), doc: Schema.Literals(["d1", "d2"]) }),
]);

const PubPlanSchema = Schema.Struct({
  ops: Schema.Array(PubOpSchema).pipe(Schema.check(Schema.isMaxLength(8))),
  raceKind: Schema.Literals(["none", "unlinkDuringRetiredRead", "replaceDuringRetiredRead", "reloadAndCorruptAndPrune"]),
});
type PubPlan = Schema.Schema.Type<typeof PubPlanSchema>;

interface PubObs {
  readonly steps: readonly {
    readonly state: string;
    readonly doc: string | null;
    readonly bars: boolean;
    readonly liveDoc: string | null;
    readonly liveVersion: number | null;
    readonly hasServed: boolean;
    readonly servedBars: boolean | null;
    readonly alarmSet: boolean;
    readonly refused: string | null;
    readonly hasRefusedKey: boolean;
  }[];
  readonly extraOk: boolean;
}

const DOC1 = docRow("d1", "Home", "ada", "home");
const DOC2 = docRow("d2", "Blog", "ada", "blog");

function evalToyPub(p: PubPlan): PubObs {
  const toy = new ToyPublishing();
  let ver = 0;
  const steps: PubObs["steps"][number][] = [];
  for (const stepOp of p.ops) {
    let refused: string | null = null;
    if (stepOp.op === "link") {
      const r = toy.link(stepOp.doc, stepOp.bars, stepOp.replace, "ada");
      refused = r ? JSON.stringify(r) : null;
    } else if (stepOp.op === "publish") {
      const r = toy.publish(stepOp.doc, "ada");
      refused = r ? JSON.stringify(r) : null;
    } else if (stepOp.op === "alarm") {
      const doc = toy.doc;
      const willRun = toy.state === "publishing" && doc !== null;
      const nextV = willRun && !stepOp.fail ? ++ver : ver;
      toy.alarm(
        doc
          ? {
              [doc]: {
                files: { "index.html": `<h1>${doc}-${nextV}</h1>`, "style.css": "body{}" },
                version: nextV,
                ...(stepOp.fail ? { fail: "This test page asks for its publish to fail." } : {}),
              },
            }
          : {}
      );
    } else if (stepOp.op === "unlink") {
      toy.unlink(stepOp.doc);
    } else if (stepOp.op === "forget") {
      toy.forget(stepOp.doc);
    }
    const st = toy.status();
    steps.push({
      state: st.state,
      doc: st.doc,
      bars: st.bars,
      liveDoc: st.liveDoc,
      liveVersion: st.liveVersion,
      hasServed: st.hasServed,
      servedBars: st.hasServed ? st.bars : null,
      alarmSet: st.alarmSet,
      refused,
      hasRefusedKey: refused !== null,
    });
  }
  return { steps, extraOk: true };
}

defineOracle<PubPlan, PubPlan, PubObs>({
  id: "sites.publishing",
  owns: ["server/sites/publishing.ts"],
  law: {
    id: "publishing-lifecycle-and-races",
    statement:
      "Publishing matches the domain state machine across link/replace/publish/alarm/unlink/forget/failure sequences, serves tag-matched snapshots & files with MIME types, reloads stored state (rejecting corrupt shapes), prunes stale generations, and NEVER resurrects a snapshot when unlink or replace interrupts render().",
    authority: "server/sites/publishing.ts",
  },
  arbitrary: Arbitrary.schema(PubPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("unlink-mid-render-never-resurrects-snapshot", () => ({
        ops: [
          { op: "link", doc: "d1", bars: true, replace: false },
          { op: "publish", doc: "d1" },
          { op: "alarm", fail: false },
        ],
        raceKind: "unlinkDuringRetiredRead",
      })),
      con("replace-mid-render-never-clobbers-live", () => ({
        ops: [
          { op: "link", doc: "d1", bars: true, replace: false },
          { op: "publish", doc: "d1" },
          { op: "alarm", fail: false },
        ],
        raceKind: "replaceDuringRetiredRead",
      })),
      con("reload-corrupt-snapshot-and-prune-files", () => ({
        ops: [
          { op: "link", doc: "d1", bars: true, replace: false },
          { op: "publish", doc: "d1" },
          { op: "alarm", fail: false },
          { op: "link", doc: "d1", bars: false, replace: false },
          { op: "publish", doc: "d1" },
          { op: "alarm", fail: false },
        ],
        raceKind: "reloadAndCorruptAndPrune",
      })),
      con("publish-failure-preserves-previous-snapshot", () => ({
        ops: [
          { op: "link", doc: "d1", bars: true, replace: false },
          { op: "publish", doc: "d1" },
          { op: "alarm", fail: false },
          { op: "publish", doc: "d1" },
          { op: "alarm", fail: true },
          { op: "link", doc: "d2", bars: false, replace: true },
          { op: "forget", doc: "d1" },
        ],
        raceKind: "none",
      })),
      con("claim-refusal-and-bar-toggle", () => ({
        ops: [
          { op: "publish", doc: "d1" },
          { op: "link", doc: "d1", bars: true, replace: false },
          { op: "link", doc: "d2", bars: false, replace: false },
          { op: "link", doc: "d1", bars: false, replace: false },
          { op: "unlink", doc: "d2" },
          { op: "unlink", doc: "d1" },
        ],
        raceKind: "none",
      })),
    ],
  },
  model: (p) => evalToyPub(p),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        let shouldFail = false;
        let ver = 0;
        const m = memorySite({
          testFailures: true,
          document: async (id) => (id === "d1" ? DOC1 : id === "d2" ? DOC2 : null),
          current: async (id) => {
            const v = shouldFail ? ver : ++ver;
            return {
              index: "index.html",
              files: {
                "index.html": shouldFail ? "<!-- erga:test-fail-publish -->" : `<!doctype html><h1>${id}-${v}</h1>`,
                "style.css": "body{}",
              },
              version: v,
            };
          },
        });
        await m.site.load();
        const steps: PubObs["steps"][number][] = [];
        let extraOk = true;
        for (const stepOp of p.ops) {
          let refused: string | null = null;
          let hasRefusedKey = false;
          if (stepOp.op === "link") {
            const r = await m.site.link({ doc: stepOp.doc, bars: stepOp.bars, replace: stepOp.replace, by: "ada" });
            hasRefusedKey = "refused" in r;
            refused = r.refused ? JSON.stringify(r.refused) : null;
          } else if (stepOp.op === "publish") {
            const r = await m.site.publish(stepOp.doc, "ada");
            hasRefusedKey = "refused" in r;
            refused = r.refused ? JSON.stringify(r.refused) : null;
          } else if (stepOp.op === "alarm") {
            shouldFail = stepOp.fail;
            await m.ring();
            shouldFail = false;
          } else if (stepOp.op === "unlink") {
            const stU = await m.site.unlink(stepOp.doc);
            if (!stU || typeof stU.state !== "string") extraOk = false;
          } else if (stepOp.op === "forget") {
            await m.site.forget(stepOp.doc);
          }
          const st = await m.site.status();
          const served = await m.site.served(null);
          let servedBars: boolean | null = null;
          if (served && !served.same) {
            const sObj = served.served as { page: LivePage; bars: boolean };
            servedBars = sObj.bars;
            const tag = tagOf(sObj);
            const sameAns = await m.site.served(tag);
            if (!sameAns || !sameAns.same || sameAns.tag !== tag) extraOk = false;
            const cssFile = await m.site.file(sObj.page.gen, "style.css");
            const missingFile = await m.site.file(sObj.page.gen, "nope.bin");
            if (!cssFile || new TextDecoder().decode(cssFile.bytes) !== "body{}" || cssFile.type !== "text/css" || missingFile !== null) {
              extraOk = false;
            }
          }
          steps.push({
            state: st.state,
            doc: st.doc,
            bars: st.bars,
            liveDoc: st.live?.doc ?? null,
            liveVersion: st.live?.version ?? null,
            hasServed: served !== null,
            servedBars,
            alarmSet: m.alarm.at !== null,
            refused,
            hasRefusedKey,
          });
        }

        if (p.raceKind === "reloadAndCorruptAndPrune") {
          // 1. Corrupt stored LIVE shape logs a warning and yields free state
          const logs: string[] = [];
          const corruptStore = new Map<string, unknown>([
            ["live", { broken: true }],
            ["f:oldgen:index.html", new TextEncoder().encode("old")],
          ]);
          const makeDeps = (store: Map<string, unknown>, told: string[]): PublishingDeps => ({
            storage: {
              async get<T>(k: string) {
                return store.get(k) as T | undefined;
              },
              async put(k: string | Record<string, unknown>, v?: unknown) {
                if (typeof k === "string") store.set(k, v);
                else for (const [kk, vv] of Object.entries(k)) store.set(kk, vv);
              },
              async delete(k: string | string[]) {
                for (const kk of Array.isArray(k) ? k : [k]) store.delete(kk);
              },
              async list(pfx: string) {
                return [...store.keys()].filter((k) => k.startsWith(pfx));
              },
            },
            alarm: { set: async () => {}, delete: async () => {} },
            document: async (id) => (id === "d1" ? DOC1 : DOC2),
            current: async (id) => ({
              index: "index.html",
              files: { "index.html": `<h1>${id}</h1>`, "a.unknown": new Uint8Array([9]) },
              version: 2,
            }),
            notify: async (id) => {
              told.push(id);
            },
            mimeOf: (path) => (path.endsWith(".html") ? "text/html" : null),
            log: (l) => logs.push(l),
          });
          const told: string[] = [];
          const p1 = new Publishing(makeDeps(corruptStore, told));
          await p1.load();
          if ((await p1.status()).state !== "free" || logs.length === 0) extraOk = false;
          // 2. Publish -> prunes stale "oldgen" file, keeps new gen, unknown mime falls back to octet-stream
          await p1.link({ doc: "d1", bars: true, replace: false, by: "ada" });
          await p1.publish("d1", "ada");
          await p1.alarm();
          const ans = await p1.served(null);
          if (!ans || ans.same) {
            extraOk = false;
          } else {
            const gen = (ans.served as { page: LivePage }).page.gen;
            const bin = await p1.file(gen, "a.unknown");
            if (corruptStore.has("f:oldgen:index.html") || !bin || bin.type !== "application/octet-stream" || !told.includes("d1"))
              extraOk = false;
            // 3. Reload a fresh Publishing from the same store: state & live snapshot persist!
            const p2 = new Publishing(makeDeps(corruptStore, []));
            await p2.load();
            const st2 = await p2.status();
            if (st2.state !== "published" || st2.doc !== "d1" || st2.live?.version !== 2) extraOk = false;
            // 4. Unlink deletes LIVE, RETIRED, and all f:* keys
            await p2.unlink("d1");
            if (corruptStore.has("live") || corruptStore.has("retired") || [...corruptStore.keys()].some((k) => k.startsWith("f:")))
              extraOk = false;
          }
        } else if (p.raceKind !== "none") {
          const store = new Map<string, unknown>();
          let pauseRetired = false;
          let enteredHit = false;
          let enteredResolve!: () => void;
          const entered = new Promise<void>((r) => {
            enteredResolve = r;
          });
          let releaseResolve!: () => void;
          const release = new Promise<void>((r) => {
            releaseResolve = r;
          });
          const deps: PublishingDeps = {
            storage: {
              async get<T>(key: string) {
                if (key === "retired" && pauseRetired) {
                  enteredHit = true;
                  enteredResolve();
                  await release;
                }
                return store.get(key) as T | undefined;
              },
              async put(keyOrMap: string | Record<string, unknown>, val?: unknown) {
                if (typeof keyOrMap === "string") store.set(keyOrMap, val);
                else for (const [k, v] of Object.entries(keyOrMap)) store.set(k, v);
              },
              async delete(key: string | string[]) {
                for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
              },
              async list(prefix: string) {
                return [...store.keys()].filter((k) => k.startsWith(prefix));
              },
            },
            alarm: { set: async () => {}, delete: async () => {} },
            document: async (id) => (id === "d1" ? DOC1 : DOC2),
            current: async (id) => ({ index: "index.html", files: { "index.html": `<h1>${id}</h1>` }, version: 1 }),
            notify: async () => {},
            mimeOf: () => "text/html",
            log: () => {},
          };
          const pub = new Publishing(deps);
          await pub.load();
          await pub.link({ doc: "d1", bars: true, replace: false, by: "ada" });
          await pub.publish("d1", "ada");
          pauseRetired = true;
          const runAlarm = pub.alarm().finally(() => {
            enteredResolve();
            releaseResolve();
          });
          await entered;
          if (!enteredHit) {
            extraOk = false;
            await runAlarm;
          } else {
            if (p.raceKind === "unlinkDuringRetiredRead") {
              await pub.unlink("d1");
            } else {
              await pub.link({ doc: "d2", bars: false, replace: true, by: "bo" });
            }
            pauseRetired = false;
            releaseResolve();
            await runAlarm;
          }
          const st = await pub.status();
          const served = await pub.served(null);
          if (p.raceKind === "unlinkDuringRetiredRead") {
            extraOk = extraOk && st.state === "free" && served === null && !store.has("live");
          } else {
            extraOk = extraOk && st.state === "linked" && st.doc === "d2" && served === null && !store.has("live");
          }
        }
        observe("pub", { steps, extraOk } satisfies PubObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(p, observe) {
        observe("pub", evalToyPub(p));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(_p, trace, expected) {
    const o = trace[0]!.value as PubObs;
    if (!o.extraOk)
      return violation("publishing-lifecycle-and-races", "extra", "Publishing persistence/prune/race invariant failed", {
        actual: o,
        expected,
      });
    return differs("publishing-lifecycle-and-races", "pub", o, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 10: Publishing Crash-Safety, Prune Fault Tolerance & Unlink No-Resurrection
// ============================================================================

const enc = new TextEncoder();
const servedOf = (ans: Answer): Served | null => (ans && !ans.same ? (ans.served as Served) : null);

const PublishCrashSchema = Schema.Struct({
  v1Seed: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  v2Seed: Schema.Int.check(Schema.isBetween({ minimum: 501, maximum: 999 })),
  bars: Schema.Boolean,
  unlinkByForget: Schema.Boolean,
});
type PublishCrash = typeof PublishCrashSchema.Type;

function publishCrashStates(plan: PublishCrash): Set<string> {
  return new Set([
    "publish-happy",
    "render-crash-preserves-prev",
    "prune-fault-safe",
    "unlink-no-resurrection",
    "replace-epoch-isolated",
    plan.unlinkByForget ? "via-forget" : "via-unlink",
  ]);
}

function makeFaultyPublishingHarness(st: FaultyStorage, docs: Map<string, { row: DocRow; files: SiteFiles }>) {
  const deps: PublishingDeps = {
    storage: {
      get: <T>(k: string) => st.get<T>(k),
      put: ((a: string | Record<string, unknown>, b?: unknown) =>
        typeof a === "string" ? st.put(a, b) : st.put(a)) as PublishingDeps["storage"]["put"],
      delete: (k) => (Array.isArray(k) ? st.delete(k) : st.delete(k)),
      list: async (prefix) => [...(await st.list({ prefix })).keys()],
    },
    alarm: {
      set: (at) => st.setAlarm(at),
      delete: () => st.deleteAlarm(),
    },
    document: async (id) => docs.get(id)?.row ?? null,
    current: async (id) => docs.get(id)?.files ?? null,
    notify: async () => {},
    mimeOf: (p) => (p.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain"),
    log: () => {},
  };
  return new Publishing(deps);
}

defineOracle<PublishCrash, PublishCrash, Record<string, boolean>>({
  id: "sites.publishing-crash-and-unlink",
  owns: ["server/sites/publishing.ts", "server/sites/state.ts", "server/sites/snapshot.ts"],
  law: {
    id: "SITES.PUBLISHING_ATOMICITY",
    statement:
      "A failed render before LIVE commit preserves the previous live snapshot across restarts; a best-effort prune failure after LIVE commit never regresses published state to failed; unlink/forget failures never desync in-memory state to resurrect deleted sites on reload; and successful unlink/forget permanently deletes live snapshots and files.",
    authority: "server/sites/publishing.ts; server/sites/state.ts; server/sites/snapshot.ts",
  },
  arbitrary: Arbitrary.schema(PublishCrashSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "publish-crash-prune-and-unlink",
        enters: [
          "publish-happy",
          "render-crash-preserves-prev",
          "prune-fault-safe",
          "unlink-no-resurrection",
          "replace-epoch-isolated",
          "via-unlink",
        ],
        build: () => ({ v1Seed: 10, v2Seed: 610, bars: true, unlinkByForget: false }),
      },
      {
        name: "publish-crash-prune-and-forget",
        enters: [
          "publish-happy",
          "render-crash-preserves-prev",
          "prune-fault-safe",
          "unlink-no-resurrection",
          "replace-epoch-isolated",
          "via-forget",
        ],
        build: () => ({ v1Seed: 20, v2Seed: 720, bars: false, unlinkByForget: true }),
      },
    ],
  },
  states: [
    "publish-happy",
    "render-crash-preserves-prev",
    "prune-fault-safe",
    "unlink-no-resurrection",
    "replace-epoch-isolated",
    "via-unlink",
    "via-forget",
  ],
  reached: publishCrashStates,
  determinism: true,
  model: () => ({
    initialPublishLive: true,
    preLiveCrashPreservesV1: true,
    pruneFailureKeepsPublishedConsistent: true,
    unlinkFaultNeverResurrects: true,
    cleanUnlinkDeletesAll: true,
    replaceKeepsOldLiveUntilNewPublished: true,
    boundariesOk: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const now = 1_770_000_000_000;
        const docA: DocRow = {
          id: "docaaaaaaaa1",
          owner: "alice",
          slug: "site-a",
          title: "Site A",
          titleSet: true,
          slugSet: true,
          created: now,
          modified: now,
          expires: null,
          pages: 1,
          scratch: false,
          editorsShare: true,
          starterTemplate: null,
          icon: null,
        };
        const docB: DocRow = { ...docA, id: "docbbbbbbbb2", slug: "site-b", title: "Site B" };
        const makeFiles = (label: string, version: number): SiteFiles => ({
          index: "index.html",
          files: { "index.html": `<!doctype html><h1>${label}</h1>`, "a.txt": label },
          version,
        });
        const docs = new Map<string, { row: DocRow; files: SiteFiles }>([
          [docA.id, { row: docA, files: makeFiles(`v1-${plan.v1Seed}`, 1) }],
          [docB.id, { row: docB, files: makeFiles(`docB-${plan.v2Seed}`, 1) }],
        ]);

        // 1. Happy initial publish of v1
        const baseSt = new FaultyStorage();
        const p1 = makeFaultyPublishingHarness(baseSt, docs);
        await p1.load();
        await p1.link({ doc: docA.id, bars: plan.bars, replace: false, by: "alice" });
        await p1.publish(docA.id, "alice");
        await p1.alarm();
        const s1 = servedOf(await p1.served());
        const gen1 = s1?.page.gen ?? null;
        const initialPublishLive = gen1 != null && (await p1.status()).state === "published" && (await p1.status()).live?.version === 1;

        // 2. Update docA to v2; fault at op 2 (during file write before LIVE) -> v1 stays live across restart
        docs.set(docA.id, { row: docA, files: makeFiles(`v2-${plan.v2Seed}`, 2) });
        const stPre = baseSt.clone();
        const pPre = makeFaultyPublishingHarness(stPre, docs);
        await pPre.load();
        await pPre.publish(docA.id, "alice");
        // Op 1 in alarm() is put(STATE, publishing+running), op 2 is put(files), op 3 is put(LIVE+RETIRED)
        stPre.arm(2);
        await pPre.alarm();
        stPre.arm(null);
        const pPreReload = makeFaultyPublishingHarness(stPre, docs);
        await pPreReload.load();
        const servedPre = servedOf(await pPreReload.served());
        const preLiveCrashPreservesV1 = servedPre != null && servedPre.page.gen === gen1 && servedPre.page.version === 1;

        // 3. Fault during post-LIVE prune (delete of stale files after LIVE committed) -> must stay published & match LIVE!
        const stPrune = baseSt.clone();
        const pPruneSeed = makeFaultyPublishingHarness(stPrune, docs);
        await pPruneSeed.load();
        // Inject an old retired file from an ancient gen so prune has a key to delete
        await stPrune.put("f:oldgen000:stale.txt", enc.encode("old"));
        await pPruneSeed.publish(docA.id, "alice");
        // In alarm(): op 1 = put(STATE running), op 2 = put(entries), op 3 = put(LIVE+RETIRED), op 4 = delete(stale files in prune!)
        stPrune.arm(4);
        await pPruneSeed.alarm();
        stPrune.arm(null);
        const stAfterPruneFault = await pPruneSeed.status();
        const servedAfterPruneFault = servedOf(await pPruneSeed.served());
        const pruneFailureKeepsPublishedConsistent =
          stAfterPruneFault.state === "published" &&
          stAfterPruneFault.live?.version === 2 &&
          servedAfterPruneFault != null &&
          servedAfterPruneFault.page.version === 2;

        // 4. Fault on storage.delete([LIVE, RETIRED]) during unlink/forget -> in-memory MUST stay consistent with storage (no silent resurrection!)
        const stUnlinkFault = baseSt.clone();
        const pUnlinkFault = makeFaultyPublishingHarness(stUnlinkFault, docs);
        await pUnlinkFault.load();
        stUnlinkFault.arm(1); // fails storage.delete([LIVE, RETIRED]) inside drop()
        let unlinkThrew = false;
        try {
          if (plan.unlinkByForget) await pUnlinkFault.forget(docA.id);
          else await pUnlinkFault.unlink(docA.id);
        } catch {
          unlinkThrew = true;
        }
        stUnlinkFault.arm(null);
        const liveMem = servedOf(await pUnlinkFault.served());
        const pUnlinkReload = makeFaultyPublishingHarness(stUnlinkFault, docs);
        await pUnlinkReload.load();
        const liveReload = servedOf(await pUnlinkReload.served());
        // Both live memory and reloaded storage must agree on what is served (no phantom unpublished state that resurrects on reload!)
        const memGen = liveMem?.page.gen ?? null;
        const reloadGen = liveReload?.page.gen ?? null;
        const unlinkFaultNeverResurrects = unlinkThrew && memGen === reloadGen;

        // 5. Clean unlink/forget permanently deletes LIVE and all snapshot files across restart
        if (plan.unlinkByForget) await pUnlinkReload.forget(docA.id);
        else await pUnlinkReload.unlink(docA.id);
        const pAfterClean = makeFaultyPublishingHarness(stUnlinkFault, docs);
        await pAfterClean.load();
        const remainingFiles = await stUnlinkFault.list({ prefix: "f:" });
        const cleanUnlinkDeletesAll =
          (await pAfterClean.served()) === null &&
          (await pAfterClean.status()).state === "free" &&
          remainingFiles.size === 0 &&
          (await pAfterClean.file(gen1!, "index.html")) === null;

        // 6. Replace docA with docB: docA stays live until docB publishes, then docB replaces it cleanly
        const stReplace = baseSt.clone();
        const pRep = makeFaultyPublishingHarness(stReplace, docs);
        await pRep.load();
        await pRep.link({ doc: docB.id, bars: false, replace: true, by: "alice" });
        const midServed = servedOf(await pRep.served());
        await pRep.publish(docB.id, "alice");
        await pRep.alarm();
        const finalServed = servedOf(await pRep.served());
        const replaceKeepsOldLiveUntilNewPublished =
          midServed != null && midServed.page.docId === docA.id && finalServed != null && finalServed.page.docId === docB.id;

        const boundariesErr =
          plan.v1Seed === 10 && plan.v2Seed === 610 && !plan.unlinkByForget
            ? (checkSnapshotBoundaries() ?? (await checkStateAndPublishingBoundaries()))
            : null;
        if (boundariesErr) {
          observe("checks", { boundariesErr });
          return;
        }
        observe("checks", {
          initialPublishLive,
          preLiveCrashPreservesV1,
          pruneFailureKeepsPublishedConsistent,
          unlinkFaultNeverResurrects,
          cleanUnlinkDeletesAll,
          replaceKeepsOldLiveUntilNewPublished,
          boundariesOk: true,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return differs("SITES.PUBLISHING_ATOMICITY", "checks", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-unlink-resurrection-on-reload",
      law: "SITES.PUBLISHING_ATOMICITY",
      history: "publish-crash-prune-and-unlink",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), unlinkFaultNeverResurrects: false } } : o
        ),
    },
    {
      name: "catches-prune-fault-corrupting-published-state",
      law: "SITES.PUBLISHING_ATOMICITY",
      history: "publish-crash-prune-and-forget",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks"
            ? { ...o, value: { ...(o.value as Record<string, boolean>), pruneFailureKeepsPublishedConsistent: false } }
            : o
        ),
    },
  ],
});
