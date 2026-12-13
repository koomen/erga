// Deep behavioral & security checks for server/documents/view.ts (cache, epochs, edge eviction, raw files, roles, ETag/HEAD/activity).
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerResponse } from "effect/http";
import { DOC_HEADERS } from "../../../contracts/http/index.ts";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { Directory } from "../../../server/directory/index.ts";
import { DECISION_MS, forgetAddress, forgetDecisions, locating, viewAddress, viewPublic } from "../../../server/documents/view.ts";
import { type Route, runOn, toWeb } from "../../../server/http.ts";
import { OWN_ACCOUNT } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { signed } from "../../../server/signed.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import type { FixedHistory } from "../index.ts";
import { runViewRenderChecks } from "./view-render-checks.ts";

export type ViewCheckCase =
  | "view-cache-forget-and-epochs"
  | "view-raw-files-and-address-edges"
  | "view-render-roles-meta-etag-and-activity";

export const VIEW_CHECK_CASES: readonly FixedHistory<ViewCheckCase>[] = [
  { name: "view-cache-forget-and-epochs", history: "view-cache-forget-and-epochs" },
  { name: "view-raw-files-and-address-edges", history: "view-raw-files-and-address-edges" },
  { name: "view-render-roles-meta-etag-and-activity", history: "view-render-roles-meta-etag-and-activity" },
];

export function check(cond: unknown, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

/** Runs an Effect route via runOn(), throwing immediately on null/undefined so return-nullish mutants never hang HttpEffect. */
export async function runRoute<E = never>(route: Route<E>, req: Request, platform: Platform): Promise<Response> {
  const res = await runOn(route, req, platform);
  if (!res) throw new Error("route returned null/undefined HttpServerResponse");
  return toWeb(res);
}

/** Runs viewPublic, which gives null where nobody reads signed out. */
export async function runPublicView(
  first: string,
  second: string,
  wanted: string,
  located: ReturnType<typeof locating>,
  req: Request,
  platform: Platform
): Promise<Response | null> {
  const res = await runOn(viewPublic(first, second, wanted, located), req, platform);
  return res ? toWeb(res as HttpServerResponse.HttpServerResponse) : null;
}

function makeEdgeCache() {
  const map = new Map<string, Response>();
  const deleted: string[] = [];
  const putKeys: string[] = [];
  let returnCorruptNext = false;
  const cache = {
    async match(key: string) {
      if (returnCorruptNext) {
        returnCorruptNext = false;
        return new Response("{not-json");
      }
      const hit = map.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(key: string, res: Response) {
      putKeys.push(key);
      map.set(key, res.clone());
    },
    async delete(key: string) {
      deleted.push(key);
      return map.delete(key);
    },
  };
  return {
    cache,
    map,
    deleted,
    putKeys,
    setCorruptNext() {
      returnCorruptNext = true;
    },
  };
}

export function makeViewHarness(
  opts: {
    deployApp?: string | null;
    signInMode?: "oauth" | "gate";
    repoValue?: string | null;
    withEdgeCache?: boolean;
    feedback?: boolean;
    feedbackContext?: boolean;
    publicSharing?: boolean;
    deleteHours?: number | null;
  } = {}
) {
  const sql = memory();
  const dir = new Directory(sql, {
    admins: ["ada"],
    credentialSecret: "local:secret",
    defaults: {
      public_sharing: opts.publicSharing ?? true,
      feedback: opts.feedback ?? true,
      feedback_context: opts.feedbackContext ?? true,
      delete_docs_after_hours: opts.deleteHours === undefined ? 24 : opts.deleteHours,
    },
  });
  const edgeStore = makeEdgeCache();
  const bgPromises: Promise<unknown>[] = [];
  const activityAdds: Array<[string | null, Record<string, number>]> = [];
  let viewCalls = 0;
  let locateCalls = 0;
  let repoCalls = 0;
  let rawFetchHandler: ((doc: { id: string; owner: string }, req: Request) => Promise<Response>) | null = null;
  let viewHandler: ((id: string, who: unknown, o: { page?: string; anyone?: boolean }) => Promise<any>) | null = null;
  let repoVal: string | null = opts.repoValue ?? null;

  const origLocate = dir.locate.bind(dir);
  const origActivityAdd = dir.activity.add.bind(dir.activity);
  const directory = Object.assign(Object.create(dir), {
    locate: async (owner: string, slug: string) => {
      locateCalls++;
      return origLocate(owner, slug);
    },
    deploys: {
      ...dir.deploys,
      repo: async () => {
        repoCalls++;
        return repoVal;
      },
    },
    activity: {
      ...dir.activity,
      add: async (login: string | null, counts: Record<string, number>) => {
        activityAdds.push([login, counts]);
        return origActivityAdd(login, counts);
      },
    },
  });

  const platform = {
    secret: "view-oracle-secret-key-32-bytes!!",
    signIn: { mode: opts.signInMode ?? "oauth" },
    agents: "oauth",
    deploy: { app: opts.deployApp === undefined ? "app.example" : opts.deployApp, domains: [], version: null },
    dev: () => false,
    pagesDomain: () => "pages.example",
    directory,
    docs: {
      view: async (id: string, who: unknown, o: { page?: string; anyone?: boolean }) => {
        viewCalls++;
        if (viewHandler) return viewHandler(id, who, o);
        return {
          role: "owner",
          ver: "v1",
          file: "index.html",
          canonical: "",
          quiet: true,
        };
      },
      fetch: async (doc: { id: string; owner: string }, req: Request) => {
        if (rawFetchHandler) return rawFetchHandler(doc, req);
        return new Response("body", { status: 200, headers: { "Content-Type": "text/plain" } });
      },
    },
    edge: {
      cache: opts.withEdgeCache === false ? undefined : edgeStore.cache,
      background: (p: Promise<unknown>) => {
        bgPromises.push(p);
      },
    },
  } as unknown as Platform;

  return {
    sql,
    dir,
    platform,
    edgeStore,
    bgPromises,
    activityAdds,
    get viewCalls() {
      return viewCalls;
    },
    resetViewCalls() {
      viewCalls = 0;
    },
    get locateCalls() {
      return locateCalls;
    },
    resetLocateCalls() {
      locateCalls = 0;
    },
    get repoCalls() {
      return repoCalls;
    },
    /**
     * A browser where nobody is signed in that opened ada's document `id` by its share link, while a link opens signed
     * out: the cookie that POST /s/ gives (server/documents/link-reader.ts), for a request.
     */
    async readerOf(id: string): Promise<RequestInit> {
      await Effect.runPromise(dir.config.set({ login: "ada", admin: true }, "signed_out_links", true));
      await Effect.runPromise(dir.share({ login: "ada" }, id, "/s", "viewer"));
      const link = await dir.links.find((await dir.links.token(id))!);
      const held = signed("link-reader", Schema.Struct({ doc: Schema.String, hash: Schema.String }), 60);
      return { headers: { cookie: `__Host-erga_link_${id}=${await held.seal(platform.secret, link!)}` } };
    },
    setViewHandler(fn: typeof viewHandler) {
      viewHandler = fn;
    },
    setRawFetchHandler(fn: typeof rawFetchHandler) {
      rawFetchHandler = fn;
    },
    setRepoValue(v: string | null) {
      repoVal = v;
    },
  };
}

let cacheRunSeq = 0;

export async function runViewCheckCase(kind: ViewCheckCase): Promise<boolean> {
  if (kind === "view-cache-forget-and-epochs") {
    await forgetDecisions();
    const h = makeViewHarness({ deployApp: "app.example" });
    const realNow = Date.now;
    const tag = (++cacheRunSeq).toString(36).padStart(4, "0").slice(-4);
    let fakeNow = realNow() + cacheRunSeq * 10_000_000;
    Date.now = () => fakeNow;
    await forgetDecisions();
    try {
      await Effect.runPromise(h.dir.users.add({ login: "ada", admin: true }, "bo"));
      await Effect.runPromise(h.dir.users.add({ login: "ada", admin: true }, "carol"));
      const sSpec = `spec-${tag}`;
      const sSpec2 = `spec2-${tag}`;
      const sOld = `old-${tag}`;
      const sNew = `new-${tag}`;
      const sFresh = `fresh-${tag}`;
      const sNorm = `norm-${tag}`;
      const doc1 = (
        await h.dir.add({ id: `vc01${tag}`, owner: "ada", title: "Spec", slug: sSpec, slugSet: true, created: 1, expires: null })
      ).doc;
      const doc2 = (
        await h.dir.add({ id: `vc02${tag}`, owner: "ada", title: "Spec2", slug: sSpec2, slugSet: true, created: 1, expires: null })
      ).doc;
      const freshDoc = (
        await h.dir.add({ id: `vf01${tag}`, owner: "ada", title: "Fresh", slug: sFresh, slugSet: true, created: 1, expires: null })
      ).doc;
      await h.dir.add({ id: `vn01${tag}`, owner: "ada", title: "Norm", slug: sNorm, slugSet: true, created: 1, expires: null });
      await Effect.runPromise(h.dir.share({ login: "ada" }, doc1.id, "bo", "viewer"));
      const adaSess: Session = { login: "ada", name: "Ada", admin: true };
      const adaWhoEnc = encodeURIComponent(JSON.stringify({ login: "ada", admin: true }));

      // 1. Memory TTL exact boundary (< DECISION_MS hit, === DECISION_MS miss) + locating() cache skip & expiry
      const reqSpec = new Request(`https://app.example/ada/${sSpec}`);
      const t0 = fakeNow;
      const r1 = await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      await Promise.all(h.bgPromises.splice(0));
      check(r1.status === 200 && h.viewCalls === 1 && h.edgeStore.putKeys.length === 1, "first quiet view cached in memory and edge");

      // locating() skips DB for "d", invalid owner, and while keptAt < DECISION_MS
      h.resetLocateCalls();
      check(locating(h.platform, new URL(`https://app.example/d/${doc1.id}`), "d", doc1.id) === null, "locating skips first=='d'");
      check(locating(h.platform, new URL(`https://app.example/BAD!/${sSpec}`), "BAD!", sSpec) === null, "locating skips invalid owner");
      fakeNow = t0 + DECISION_MS - 1;
      check(
        locating(h.platform, new URL(`https://app.example/ada/${sSpec}`), "ada", sSpec) === null && h.locateCalls === 0,
        "locating skips DB when keptAt < DECISION_MS"
      );

      // Memory hit at DECISION_MS - 1
      const rMemHit = await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      check(rMemHit.status === 200 && h.viewCalls === 1, "memory cache hit at DECISION_MS - 1");

      // Exact DECISION_MS -> both memory AND edge AND locating() expire!
      fakeNow = t0 + DECISION_MS;
      const locRow = await locating(h.platform, new URL(`https://app.example/ada/${sSpec}`), "ada", sSpec);
      check(locRow?.doc.id === doc1.id && h.locateCalls === 1, "locating queries DB at exact DECISION_MS and returns row");
      // Corrupt edge entry handled cleanly without throwing
      h.edgeStore.setCorruptNext();
      const rExp = await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      await Promise.all(h.bgPromises.splice(0));
      check(rExp.status === 200 && h.viewCalls === 2, "expired memory + corrupt edge re-queries docs.view");

      // 2. edgeKeysFor & edgeOriginOf & forgetDecisions(id, platform, opts) & forgetAddress(address, platform, opts)
      await runRoute(viewAddress(adaSess, "ada", sSpec, "sub", null), new Request(`https://app.example/ada/${sSpec}/sub`), h.platform);
      await runRoute(viewAddress(adaSess, "ada", sSpec2, "", null), new Request(`https://app.example/ada/${sSpec2}`), h.platform);
      await Promise.all(h.bgPromises.splice(0));
      h.edgeStore.deleted.length = 0;

      // forgetDecisions with trailing-slash origin, address, who (including onlyDoc!), and extra logins deletes every deterministic key!
      const capSpec = `Spec-${tag}`;
      await forgetDecisions(doc1.id, h.platform, {
        origin: "https://custom.example///",
        address: `/Ada/${capSpec}`,
        who: { login: "bo", onlyDoc: "only9999" },
        logins: ["carol", ""],
      });
      const delSet = new Set(h.edgeStore.deleted);
      const baseKey = `https://custom.example/_erga-cache/view/Ada/${capSpec}?who=`;
      check(
        delSet.has(`${baseKey}${encodeURIComponent("")}`) &&
          delSet.has(`${baseKey}${encodeURIComponent(JSON.stringify({ login: "ada" }))}`) &&
          delSet.has(`${baseKey}${encodeURIComponent(JSON.stringify({ login: "ada", admin: true }))}`) &&
          delSet.has(`${baseKey}${encodeURIComponent(JSON.stringify({ login: "bo", onlyDoc: "only9999" }))}`) &&
          delSet.has(`${baseKey}${encodeURIComponent(JSON.stringify({ login: "bo" }))}`) &&
          delSet.has(`${baseKey}${encodeURIComponent(JSON.stringify({ login: "bo", admin: true }))}`) &&
          delSet.has(`${baseKey}${encodeURIComponent(JSON.stringify({ login: "carol" }))}`) &&
          delSet.has(`${baseKey}${encodeURIComponent(JSON.stringify({ login: "carol", admin: true }))}`) &&
          !delSet.has(`${baseKey}${encodeURIComponent(JSON.stringify({ login: "" }))}`),
        "forgetDecisions deletes all deterministic edge keys with trimmed origin and onlyDoc who"
      );
      // /ada/spec2 must STILL be cached (prefix boundary!) while /ada/spec & /ada/spec/sub were evicted
      const viewsBeforeSpec2 = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sSpec2, "", null), new Request(`https://app.example/ada/${sSpec2}`), h.platform);
      check(h.viewCalls === viewsBeforeSpec2, "forgetDecisions(/Ada/Spec) leaves /ada/spec2 cached");

      // forgetDecisions with OTHER doc id + address evicts /ada/spec2 via norm & clears keptAt while leaving /ada/spec cached!
      await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      await forgetDecisions("other999", h.platform, { address: `/ada/${sSpec2}` });
      h.resetLocateCalls();
      const locAfterOther = await locating(h.platform, new URL(`https://app.example/ada/${sSpec2}`), "ada", sSpec2);
      const locSpecStillKept = locating(h.platform, new URL(`https://app.example/ada/${sSpec}`), "ada", sSpec);
      check(
        locAfterOther?.doc.id === doc2.id && h.locateCalls === 1 && locSpecStillKept === null,
        "forgetDecisions(otherId, {address}) clears keptAt for /ada/spec2 only and preserves /ada/spec"
      );

      // forgetDecisions(uncachedId, plat) WITHOUT opts.address does NOT emit bogus edge deletes even when deploy.app is set!
      h.edgeStore.deleted.length = 0;
      await forgetDecisions(`un99${tag}`, h.platform);
      check(h.edgeStore.deleted.length === 0, "forgetDecisions(uncachedId) without opts.address deletes no edge keys");

      // Stale edge entry for a brand-new NEVER-forgotten slug (/ada/fresh-tag) MUST be rejected by allChanged!
      // Because addressChanged.get(/ada/fresh-tag) is undefined, dropping `?? 0` makes Math.max(...) === NaN and wrongly serves stale cache!
      fakeNow += 50;
      const freshKey = `https://app.example/_erga-cache/view/ada/${sFresh}?who=${adaWhoEnc}`;
      h.edgeStore.map.set(
        freshKey,
        Response.json({
          at: fakeNow,
          d: { id: freshDoc.id, owner: "ada", slug: sFresh, title: "Fresh", role: "owner", ver: "v1", file: "index.html", canonical: "" },
        })
      );
      fakeNow += 10;
      await forgetDecisions();
      const vBeforeFresh = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sFresh, "", null), new Request(`https://app.example/ada/${sFresh}`), h.platform);
      check(
        h.viewCalls === vBeforeFresh + 1,
        "allChanged rejects stale edge entry even when addressChanged has no entry (kills ?? 0 -> undefined NaN)"
      );

      // forgetDecisions(otherId, undefined, { address: /ada/norm-tag }) WITHOUT platform updates addressChanged & addressEpoch cleanly!
      fakeNow += 50;
      const normKey = `https://app.example/_erga-cache/view/ada/${sNorm}?who=${adaWhoEnc}`;
      h.edgeStore.map.set(
        normKey,
        Response.json({
          at: fakeNow,
          d: { id: `diff${tag}`, owner: "ada", slug: sNorm, title: "Old", role: "owner", ver: "v1", file: "index.html", canonical: "" },
        })
      );
      fakeNow += 10;
      await forgetDecisions(`ot01${tag}`, undefined, { address: `/ada/${sNorm}` });
      const vBeforeNormEdge = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sNorm, "", null), new Request(`https://app.example/ada/${sNorm}`), h.platform);
      await runRoute(viewAddress(adaSess, "ada", sNorm, "", null), new Request(`https://app.example/ada/${sNorm}`), h.platform);
      check(
        h.viewCalls === vBeforeNormEdge + 1,
        "forgetDecisions({address}) bumps addressChanged (rejecting mismatched-id edge) and valid addressEpoch (allowing subsequent cache)"
      );

      // forgetAddress(/ada/spec) evicts BOTH decisions and keptAt for /ada/spec while preserving /ada/spec2!
      await forgetDecisions();
      fakeNow += 50;
      await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      await runRoute(viewAddress(adaSess, "ada", sSpec2, "", null), new Request(`https://app.example/ada/${sSpec2}`), h.platform);
      await forgetAddress(`/ada/${sSpec}`, h.platform);
      h.resetLocateCalls();
      const locSpecMiss = await locating(h.platform, new URL(`https://app.example/ada/${sSpec}`), "ada", sSpec);
      const locSpec2Hit = locating(h.platform, new URL(`https://app.example/ada/${sSpec2}`), "ada", sSpec2);
      const locAfterCheck = h.locateCalls;
      const vAfterAddrForget = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sSpec2, "", null), new Request(`https://app.example/ada/${sSpec2}`), h.platform);
      const vAfterSpec2 = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      check(
        locSpecMiss?.doc.id === doc1.id &&
          locSpec2Hit === null &&
          locAfterCheck === 1 &&
          vAfterSpec2 === vAfterAddrForget &&
          h.viewCalls === vAfterAddrForget + 1,
        "forgetAddress(/ada/spec) evicts /ada/spec from decisions & keptAt while preserving /ada/spec2"
      );

      // forgetAddress on /d/<id> must NOT emit login:"d"; deploy.app fallback used when opts.origin absent
      h.edgeStore.deleted.length = 0;
      await forgetAddress(`/d/${doc1.id}`, h.platform);
      check(
        h.edgeStore.deleted.some((k) => k.startsWith(`https://app.example/_erga-cache/view/d/${doc1.id}?who=`)) &&
          h.edgeStore.deleted.every((k) => !k.includes(encodeURIComponent(JSON.stringify({ login: "d" })))),
        "forgetAddress uses deploy.app fallback and never treats 'd' as owner login"
      );

      // forgetAddress with deployApp=null and NO origin must NOT emit https://null/... edge keys!
      const hNullAppEdge = makeViewHarness({ deployApp: null, withEdgeCache: true });
      await forgetAddress(`/ada/unmatched-${tag}`, hNullAppEdge.platform);
      check(hNullAppEdge.edgeStore.deleted.length === 0, "deploy.app=null produces no https://null edge keys");

      // forgetDecisions() / forgetDecisions(id) / forgetAddress() all return a Promise awaiting edge cache.delete()
      const releaseDels: Array<() => void> = [];
      let delCount = 0;
      const slowCachePlat = {
        ...h.platform,
        edge: {
          ...h.platform.edge,
          cache: {
            ...h.edgeStore.cache,
            delete: () =>
              new Promise<boolean>((r) => {
                releaseDels.push(() => {
                  delCount++;
                  r(true);
                });
              }),
          },
        },
      } as unknown as Platform;
      let pDone = false;
      const pAddr = forgetAddress(`/ada/${sSpec}`, slowCachePlat).then(() => {
        pDone = true;
      });
      await Promise.resolve();
      check(!pDone && delCount === 0 && releaseDels.length > 0, "forgetAddress returns Promise awaiting cache.delete");
      while (releaseDels.length > 0) releaseDels.shift()!();
      await pAddr;
      check(pDone && delCount > 0, "forgetAddress Promise resolves after cache.delete");
      pDone = false;
      delCount = 0;
      const pDoc = forgetDecisions(doc1.id, slowCachePlat, { address: `/ada/${sSpec}` }).then(() => {
        pDone = true;
      });
      await Promise.resolve();
      check(!pDone && releaseDels.length > 0, "forgetDecisions(id) returns Promise awaiting cache.delete");
      while (releaseDels.length > 0) releaseDels.shift()!();
      await pDoc;
      check(pDone && delCount > 0, "forgetDecisions(id) Promise resolves after cache.delete");

      // Edge TTL exact boundary: DECISION_MS - 1 hits edge, DECISION_MS misses edge!
      await forgetDecisions();
      const edgeKey = `https://app.example/_erga-cache/view/ada/${sSpec}?who=${adaWhoEnc}`;
      fakeNow += 500;
      const edgeAt = fakeNow;
      h.edgeStore.map.set(
        edgeKey,
        Response.json({
          at: edgeAt,
          d: { id: doc1.id, owner: "ada", slug: sSpec, title: "Spec", role: "owner", ver: "v1", file: "index.html", canonical: "" },
        })
      );
      fakeNow = edgeAt + DECISION_MS - 1;
      const vEdgeBeforeHit = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      check(h.viewCalls === vEdgeBeforeHit, "edge cache hits at DECISION_MS - 1");
      await forgetDecisions();
      fakeNow = edgeAt + DECISION_MS + 100;
      const edgeAt2 = fakeNow;
      h.edgeStore.map.set(
        edgeKey,
        Response.json({
          at: edgeAt2,
          d: { id: doc1.id, owner: "ada", slug: sSpec, title: "Spec", role: "owner", ver: "v1", file: "index.html", canonical: "" },
        })
      );
      fakeNow = edgeAt2 + DECISION_MS;
      const vEdgeBeforeMiss = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      check(h.viewCalls === vEdgeBeforeMiss + 1, "edge cache expires at exact DECISION_MS");

      // Rename alias reqAddr (/ada/old-tag) -> rowAddr (/ada/new-tag): isolated rowAddr & reqAddr edge invalidation (WITHOUT deleting from edgeStore!)
      const aliasId = `va01${tag}`;
      await h.dir.add({ id: aliasId, owner: "ada", title: "Renamed", slug: sOld, slugSet: true, created: 1, expires: null });
      await h.dir.rename(aliasId, { slug: sNew }, null);
      await forgetDecisions();
      fakeNow += 200;
      const aliasEdgeKey = `https://app.example/_erga-cache/view/ada/${sOld}?who=${adaWhoEnc}`;
      const putAliasEdge = (at: number) =>
        h.edgeStore.map.set(
          aliasEdgeKey,
          Response.json({
            at,
            d: {
              id: aliasId,
              owner: "ada",
              slug: sNew,
              title: "Renamed",
              role: "owner",
              ver: "v1",
              file: "index.html",
              canonical: "",
            },
          })
        );
      // Case A: ONLY rowAddr (/ada/new-tag) forgotten; entry stays in edgeStore -> keptDecision rejects via addressChanged.get(rowAddr)
      putAliasEdge(fakeNow);
      fakeNow += 10;
      await forgetAddress(`/ada/${sNew}`);
      const vBeforeRowAddr = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sOld, "", null), new Request(`https://app.example/ada/${sOld}`), h.platform);
      check(h.viewCalls === vBeforeRowAddr + 1, "edge entry invalidated when ONLY rowAddr (/ada/new) addressChanged >= at");

      // Case B: Advance past rowAddr forget, ONLY reqAddr (/ada/old-tag) forgotten WITHOUT deleting from edgeStore -> keptDecision rejects via addressChanged.get(reqAddr)
      await forgetDecisions();
      fakeNow += 200;
      putAliasEdge(fakeNow);
      fakeNow += 10;
      await forgetAddress(`/ada/${sOld}`);
      const vBeforeReqAddr = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sOld, "", null), new Request(`https://app.example/ada/${sOld}`), h.platform);
      check(h.viewCalls === vBeforeReqAddr + 1, "edge entry invalidated when ONLY reqAddr (/ada/old) addressChanged >= at");

      // Non-zero pre-existing epochs (docEpoch > 0, addressEpoch(reqAddr) > 0, addressEpoch(rowAddr) > 0) MUST STILL CACHE subsequent clean requests (both viewAddress and viewPublic)!
      // (Signed out only the default homepage's decision is kept: asked as /-home/home, its address is /_home.)
      await Effect.runPromise(h.dir.share({ login: "ada" }, aliasId, "*", "viewer"));
      const homeId = `vh01${tag}`;
      await h.dir.add({ id: homeId, owner: HOME_OWNER, title: "Home", slug: "home", slugSet: true, created: 1, expires: null });
      await forgetDecisions(aliasId, h.platform);
      await forgetAddress(`/ada/${sOld}`, h.platform);
      await forgetAddress(`/ada/${sNew}`, h.platform);
      await forgetDecisions(homeId, h.platform);
      await forgetAddress(`/${HOME_OWNER}/home`, h.platform);
      await forgetAddress("/_home", h.platform);
      fakeNow += 50;
      const vBeforeCleanAddr = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", sOld, "", null), new Request(`https://app.example/ada/${sOld}`), h.platform);
      await runRoute(viewAddress(adaSess, "ada", sOld, "", null), new Request(`https://app.example/ada/${sOld}`), h.platform);
      check(h.viewCalls === vBeforeCleanAddr + 1, "viewAddress caches cleanly when doc/reqAddr/rowAddr epochs are already > 0");
      const vBeforeCleanPub = h.viewCalls;
      const rHomeClean = await runPublicView(HOME_OWNER, "home", "", null, new Request("https://app.example/_home"), h.platform);
      await runPublicView(HOME_OWNER, "home", "", null, new Request("https://app.example/_home"), h.platform);
      check(
        rHomeClean?.status === 200 && h.viewCalls === vBeforeCleanPub + 1,
        "viewPublic caches cleanly when doc/reqAddr/rowAddr epochs are already > 0"
      );
      check(
        (await runPublicView("ada", sOld, "", null, new Request(`https://app.example/ada/${sOld}`), h.platform)) === null &&
          (await runPublicView("ada", sNew, "", null, new Request(`https://app.example/ada/${sNew}`), h.platform)) === null &&
          h.viewCalls === vBeforeCleanPub + 1,
        "signed out, a share with everyone opens nothing, at neither address, and asks no document"
      );

      // Independent in-flight races (guarded against early return so mutants never hang!):
      // (a) global forgetDecisions(), (b) per-doc forgetDecisions(id), (c) forgetDecisions(other, {address}), (d) reqAddr forgetAddress, (e) rowAddr forgetAddress
      const runInFlightRace = async (label: string, urlStr: string, slugArg: string, trigger: () => Promise<void>) => {
        await forgetDecisions();
        fakeNow += 50;
        let release!: () => void;
        const hold = new Promise<void>((r) => (release = r));
        let enter!: () => void;
        const entered = new Promise<void>((r) => (enter = r));
        let block = true;
        let returnedEarly = false;
        h.setViewHandler(async () => {
          if (block) {
            block = false;
            enter();
            await hold;
          }
          return { role: "owner", ver: "v1", file: "index.html", canonical: "", quiet: true };
        });
        const inflight = runRoute(viewAddress(adaSess, "ada", slugArg, "", null), new Request(urlStr), h.platform).finally(() => {
          if (block) {
            returnedEarly = true;
            enter();
          }
        });
        await entered;
        check(!returnedEarly, `${label}: request must enter docs.view before returning`);
        await trigger();
        release();
        await inflight;
        await Promise.all(h.bgPromises.splice(0));
        const before = h.viewCalls;
        await runRoute(viewAddress(adaSess, "ada", slugArg, "", null), new Request(urlStr), h.platform);
        check(h.viewCalls === before + 1, label);
      };
      await runInFlightRace("in-flight global forgetDecisions alone blocks cache", `https://app.example/ada/${sSpec}`, sSpec, () =>
        forgetDecisions(undefined, h.platform)
      );
      await runInFlightRace("in-flight per-doc forgetDecisions(id) alone blocks cache", `https://app.example/ada/${sSpec}`, sSpec, () =>
        forgetDecisions(doc1.id, h.platform)
      );
      await runInFlightRace(
        "in-flight forgetDecisions(otherId, {address}) alone blocks cache",
        `https://app.example/ada/${sNorm}`,
        sNorm,
        () => forgetDecisions(`ot02${tag}`, h.platform, { address: `/ada/${sNorm}` })
      );
      await runInFlightRace("in-flight forgetAddress(reqAddr=/ada/old) alone blocks cache", `https://app.example/ada/${sOld}`, sOld, () =>
        forgetAddress(`/ada/${sOld}`, h.platform)
      );
      await runInFlightRace("in-flight forgetAddress(rowAddr=/ada/new) alone blocks cache", `https://app.example/ada/${sOld}`, sOld, () =>
        forgetAddress(`/ada/${sNew}`, h.platform)
      );
      h.setViewHandler(null);

      // Global forgetDecisions() returns Promise awaiting cache.delete and deletes cached edge keys!
      await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      h.edgeStore.deleted.length = 0;
      pDone = false;
      const pAll = forgetDecisions(undefined, slowCachePlat).then(() => {
        pDone = true;
      });
      await Promise.resolve();
      check(!pDone && releaseDels.length > 0, "global forgetDecisions returns Promise awaiting cache.delete");
      while (releaseDels.length > 0) releaseDels.shift()!();
      await pAll;
      check(pDone, "global forgetDecisions resolves after cache.delete");

      // Verify with no edge cache at all (cache === undefined) and global forgetDecisions deleting cached edgeKey
      const hNoOrig = makeViewHarness({ deployApp: null, withEdgeCache: false });
      await forgetAddress(`/ada/${sSpec2}`, hNoOrig.platform);
      await runRoute(viewAddress(adaSess, "ada", sSpec, "", null), reqSpec, h.platform);
      h.edgeStore.deleted.length = 0;
      await forgetDecisions(undefined, h.platform);
      check(h.edgeStore.deleted.includes(edgeKey), "global forgetDecisions deletes cached edge keys");
      void doc2;
    } finally {
      Date.now = realNow;
      await forgetDecisions();
    }
    return true;
  }

  if (kind === "view-raw-files-and-address-edges") {
    await forgetDecisions();
    const h = makeViewHarness();
    try {
      await Effect.runPromise(h.dir.users.add({ login: "ada", admin: true }, "bo"));
      const doc = (
        await h.dir.add({ id: "vraw1111", owner: "ada", title: "RawDoc", slug: "raw-doc", slugSet: true, created: 1, expires: null })
      ).doc;
      const homeDoc = (
        await h.dir.add({ id: "vhome111", owner: HOME_OWNER, title: "Home", slug: "home", slugSet: true, created: 1, expires: null })
      ).doc;
      // Shared with everyone: that opens nothing signed out. `reader` is a browser that opened the document's share link.
      await Effect.runPromise(h.dir.share({ login: "ada" }, doc.id, "*", "viewer"));
      const reader = await h.readerOf(doc.id);
      const adaSess: Session = { login: "ada", name: "Ada", admin: true };
      const boSess: Session = { login: "bo", name: "Bo" };

      // 1. serveRawFile: signed-in omits DOC_HEADERS.checked, signed-out sets "files"; 404 exact headers; PDF inline vs SVG sandbox exact headers
      const seenChecked: Array<string | null> = [];
      let rawMode: "pdf" | "svg" | "404" = "pdf";
      h.setViewHandler(async (_id, _who, o) => {
        if (o.page && /\.(pdf|svg|png)$/.test(o.page)) return { role: "owner", ver: "v1", file: null, quiet: false };
        return { role: "owner", ver: "v1", file: "index.html", canonical: "", quiet: false };
      });
      h.setRawFetchHandler(async (_d, req) => {
        seenChecked.push(req.headers.get(DOC_HEADERS.checked));
        if (rawMode === "404") return new Response("gone", { status: 404 });
        if (rawMode === "pdf") return new Response("%PDF", { status: 200, headers: { "Content-Type": "application/pdf" } });
        return new Response("<svg/>", { status: 200, headers: { "Content-Type": "image/svg+xml" } });
      });

      const rPdf = await runRoute(
        viewAddress(adaSess, "ada", "raw-doc", "report.pdf", null),
        new Request("https://app.example/ada/raw-doc/report.pdf"),
        h.platform
      );
      check(
        rPdf.status === 200 &&
          seenChecked[0] === null &&
          rPdf.headers.get("content-disposition") === "inline" &&
          rPdf.headers.get("content-security-policy") === "default-src 'none'; frame-ancestors 'self'" &&
          rPdf.headers.get("x-content-type-options") === "nosniff" &&
          rPdf.headers.get("referrer-policy") === "no-referrer" &&
          rPdf.headers.get("cache-control") === "private, no-cache" &&
          rPdf.headers.get("vary") === "Cookie, Authorization, Range" &&
          rPdf.headers.get(OWN_ACCOUNT) === "1",
        "signed-in raw PDF serves inline with exact security headers and no checked header"
      );

      rawMode = "svg";
      const vBeforeNobodySvg = h.viewCalls;
      check(
        (await runPublicView("ada", "raw-doc", "pic.svg", null, new Request("https://app.example/ada/raw-doc/pic.svg"), h.platform)) ===
          null &&
          seenChecked.length === 1 &&
          h.viewCalls === vBeforeNobodySvg,
        "signed out with no share link opened: no raw file of a document shared with everyone, and the document is not asked"
      );
      const rPubSvg = await runPublicView(
        "ada",
        "raw-doc",
        "pic.svg",
        null,
        new Request("https://app.example/ada/raw-doc/pic.svg", reader),
        h.platform
      );
      check(
        rPubSvg !== null &&
          rPubSvg.status === 200 &&
          seenChecked[1] === "files" &&
          rPubSvg.headers.get("content-security-policy") === "sandbox" &&
          !rPubSvg.headers.has("content-disposition"),
        "signed-out raw SVG sets checked=files and sandbox CSP"
      );

      rawMode = "404";
      const rRaw404 = await runRoute(
        viewAddress(adaSess, "ada", "raw-doc", "missing.png", null),
        new Request("https://app.example/ada/raw-doc/missing.png"),
        h.platform
      );
      check(
        rRaw404.status === 404 &&
          (await rRaw404.text()) === "Not found" &&
          rRaw404.headers.get("content-type") === "text/plain; charset=utf-8" &&
          rRaw404.headers.get("cache-control") === "private, no-store" &&
          rRaw404.headers.get("x-content-type-options") === "nosniff",
        "raw file 404 returns exact text and no-store/nosniff headers"
      );

      // 2. viewAddress validation (never invokes docs.view OR directory.locate on bad /d/<id> or bad owner!)
      const vBeforeInvalid = h.viewCalls;
      h.resetLocateCalls();
      const rBadD = await runRoute(viewAddress(adaSess, "d", "BAD!", "", null), new Request("https://app.example/d/BAD!"), h.platform);
      const rBadOwner = await runRoute(
        viewAddress(adaSess, "BAD!", "raw-doc", "", null),
        new Request("https://app.example/BAD!/raw-doc"),
        h.platform
      );
      const locateAfterBadOwner = h.locateCalls;
      const rMissingRow = await runRoute(
        viewAddress(adaSess, "ada", "no-such-slug", "", null),
        new Request("https://app.example/ada/no-such-slug"),
        h.platform
      );
      check(
        rBadD.status === 404 &&
          (await rBadD.text()).includes("Not found") &&
          rBadOwner.status === 404 &&
          locateAfterBadOwner === 0 &&
          rMissingRow.status === 404 &&
          h.viewCalls === vBeforeInvalid,
        "bad /d/<id>, bad owner, and missing row return 404 without calling locate (for bad owner) or docs.view"
      );

      // Pre-started located avoids duplicate directory.locate()
      h.resetLocateCalls();
      const preLoc = Promise.resolve({ doc, via: "slug" as const });
      await runRoute(viewAddress(adaSess, "ada", "raw-doc", "", preLoc), new Request("https://app.example/ada/raw-doc"), h.platform);
      check(h.locateCalls === 0, "viewAddress reuses pre-started located promise");

      // quiet=false is NOT cached!
      const vQuietOff = h.viewCalls;
      await runRoute(viewAddress(adaSess, "ada", "raw-doc", "", preLoc), new Request("https://app.example/ada/raw-doc"), h.platform);
      check(h.viewCalls === vQuietOff + 1, "quiet:false view is never cached");

      // docs.view returns null -> 404
      h.setViewHandler(async () => null);
      const rNullAns = await runRoute(
        viewAddress(adaSess, "ada", "raw-doc", "", preLoc),
        new Request("https://app.example/ada/raw-doc"),
        h.platform
      );
      check(rNullAns.status === 404, "null docs.view returns 404");

      // Refused: asked=false vs asked=true, plus missing doc route -> 404
      h.setViewHandler(async () => ({ role: null, ver: "v1", file: "index.html", quiet: false }));
      const rNoDocRef = await runRoute(
        viewAddress(boSess, "d", "zzzz9999", "", null),
        new Request("https://app.example/d/zzzz9999"),
        h.platform
      );
      check(rNoDocRef.status === 404, "refused on missing /d/<id> returns 404");
      const rRefNotAsked = await runRoute(
        viewAddress(boSess, "ada", "raw-doc", "", preLoc),
        new Request("https://app.example/ada/raw-doc"),
        h.platform
      );
      const txtNotAsked = await rRefNotAsked.text();
      check(
        rRefNotAsked.status === 403 &&
          txtNotAsked.includes("Not shared with you") &&
          txtNotAsked.includes("Ask ada for access") &&
          !txtNotAsked.includes(" disabled>") &&
          !txtNotAsked.includes(">ada sees your request on their documents list.<") &&
          txtNotAsked.includes('href="/documents"'),
        "refused (asked=false) shows enabled Ask button, empty ask-note body, and /documents link"
      );
      await Effect.runPromise(h.dir.requests.ask(doc.id, "bo"));
      const rRefAsked = await runRoute(
        viewAddress(boSess, "ada", "raw-doc", "", preLoc),
        new Request("https://app.example/ada/raw-doc"),
        h.platform
      );
      const txtAsked = await rRefAsked.text();
      check(
        rRefAsked.status === 403 &&
          txtAsked.includes(" disabled>") &&
          txtAsked.includes(">Asked</button>") &&
          txtAsked.includes(">ada sees your request on their documents list.<"),
        "refused (asked=true) disables Ask button and shows status note"
      );

      // /d/<id> uses answer.name (even if different from DB!) AND /<owner>/<slug> prefers row over answer.name, and caches row.pages in edge!
      h.setViewHandler(async () => ({
        role: "owner",
        ver: "v1",
        file: "sub/a b.html",
        canonical: "sub/a b",
        name: { owner: "ada", slug: "answer-slug", title: "FromAnswer" },
        quiet: false,
      }));
      const rRedir = await runRoute(
        viewAddress(adaSess, "d", doc.id, "sub/a b", null),
        new Request(`https://app.example/d/${doc.id}/sub/a%20b?k=1`),
        h.platform
      );
      const rRowWins = await runRoute(
        viewAddress(adaSess, "ada", "raw-doc", "sub/a b", preLoc),
        new Request("https://app.example/ada/raw-doc/sub/a%20b"),
        h.platform
      );
      check(
        rRedir.status === 302 &&
          rRedir.headers.get("location") === "/ada/answer-slug/sub/a%20b?k=1" &&
          rRedir.headers.get("cache-control") === "no-store" &&
          rRowWins.status === 200,
        "/d/<id> uses answer.name for canonical redirect while /<owner>/<slug> prefers row over answer.name"
      );
      // Verify row.pages is preserved in cached decision JSON (kills row?.pages ?? null -> null)
      const docWithPages = (
        await h.dir.add({ id: "vpgs1111", owner: "ada", title: "Multi", slug: "multi", slugSet: true, pages: 4, created: 1, expires: null })
      ).doc;
      h.setViewHandler(async () => ({ role: "owner", ver: "v1", file: "index.html", canonical: "", quiet: true }));
      await runRoute(viewAddress(adaSess, "ada", "multi", "", null), new Request("https://app.example/ada/multi"), h.platform);
      await Promise.all(h.bgPromises.splice(0));
      const multiKey = `https://app.example/_erga-cache/view/ada/multi?who=${encodeURIComponent(JSON.stringify({ login: "ada", admin: true }))}`;
      const multiEdge = (await h.edgeStore.map.get(multiKey)!.clone().json()) as { d: { pages: number | null } };
      check(docWithPages.pages === 4 && multiEdge.d.pages === 4, "cached decision preserves row.pages count");
      h.setViewHandler(async () => ({ role: "owner", ver: "v1", file: null, canonical: "", quiet: false }));
      const rNoPage = await runRoute(
        viewAddress(adaSess, "ada", "raw-doc", "missing-page", preLoc),
        new Request("https://app.example/ada/raw-doc/missing-page"),
        h.platform
      );
      const txtNoPage = await rNoPage.text();
      check(
        rNoPage.status === 404 && txtNoPage.includes("Not found") && txtNoPage.includes("This document has no page here"),
        "missing page returns noPage 404"
      );
      const rNoName = await runRoute(
        viewAddress(adaSess, "d", "zzzz9999", "", null),
        new Request("https://app.example/d/zzzz9999"),
        h.platform
      );
      check(rNoName.status === 404, "missing name on /d/<unknown> returns 404");

      // /d/<id> with NO answer.name falls back to directory.get(id)!
      h.setViewHandler(async () => ({ role: "owner", ver: "v1", file: "index.html", canonical: "", quiet: false }));
      const rDirGetFallback = await runRoute(
        viewAddress(adaSess, "d", doc.id, "", null),
        new Request(`https://app.example/d/${doc.id}`),
        h.platform
      );
      check(
        rDirGetFallback.status === 302 && rDirGetFallback.headers.get("location") === "/ada/raw-doc",
        "/d/<id> without answer.name falls back to directory.get(id)"
      );

      // 3. viewPublic edges: "d" & bad owner skip locate(), located reused, HOME_OWNER needs no link, quiet=false uncached, a link's reader never kept, redirect has no-store, FILE with non-null file renders HTML
      h.resetLocateCalls();
      check(
        (await runPublicView("d", doc.id, "", null, new Request(`https://app.example/d/${doc.id}`), h.platform)) === null &&
          (await runPublicView("BAD!", "raw-doc", "", null, new Request("https://app.example/BAD!/raw-doc"), h.platform)) === null &&
          h.locateCalls === 0,
        "viewPublic refuses /d/<id> and bad owner without calling locate()"
      );
      h.setViewHandler(async () => ({ role: "viewer", ver: "v1", file: "index.html", canonical: "", quiet: false }));
      h.resetLocateCalls();
      const vPubQuietBefore = h.viewCalls;
      const rPubReuse = await runPublicView(
        "ada",
        "raw-doc",
        "",
        preLoc,
        new Request("https://app.example/ada/raw-doc/", reader),
        h.platform
      );
      const rPubReuse2 = await runPublicView(
        "ada",
        "raw-doc",
        "",
        preLoc,
        new Request("https://app.example/ada/raw-doc/", reader),
        h.platform
      );
      check(
        rPubReuse !== null && rPubReuse.status === 200 && rPubReuse2 !== null && h.locateCalls === 0 && h.viewCalls === vPubQuietBefore + 2,
        "viewPublic reuses located and accepts trailing slash for a share link's reader"
      );
      // The decision that could be kept signed out is the homepage's: never while the document says quiet:false.
      const vHomeLoud = h.viewCalls;
      const rHomeLoud = await runPublicView(HOME_OWNER, "home", "", null, new Request("https://app.example/_home"), h.platform);
      const rHomeLoud2 = await runPublicView(HOME_OWNER, "home", "", null, new Request("https://app.example/_home"), h.platform);
      check(
        rHomeLoud?.status === 200 && rHomeLoud2?.status === 200 && h.viewCalls === vHomeLoud + 2,
        "viewPublic never caches quiet:false"
      );
      // A share link's reader is asked each time, also of a quiet document, and nobody else gets its decision.
      h.setViewHandler(async () => ({ role: "viewer", ver: "v1", file: "index.html", canonical: "", quiet: true }));
      const vReaderQuiet = h.viewCalls;
      const putsReaderQuiet = h.edgeStore.putKeys.length;
      const rReaderQuiet = await runPublicView(
        "ada",
        "raw-doc",
        "",
        preLoc,
        new Request("https://app.example/ada/raw-doc", reader),
        h.platform
      );
      const rReaderQuiet2 = await runPublicView(
        "ada",
        "raw-doc",
        "",
        preLoc,
        new Request("https://app.example/ada/raw-doc", reader),
        h.platform
      );
      await Promise.all(h.bgPromises.splice(0));
      check(
        rReaderQuiet?.status === 200 &&
          rReaderQuiet2?.status === 200 &&
          h.viewCalls === vReaderQuiet + 2 &&
          h.edgeStore.putKeys.length === putsReaderQuiet,
        "a share link's reader's decision is never kept, here or at the edge"
      );
      check(
        (await runPublicView("ada", "raw-doc", "", preLoc, new Request("https://app.example/ada/raw-doc"), h.platform)) === null &&
          h.viewCalls === vReaderQuiet + 2,
        "after a share link's reader, a browser with no cookie gets nothing and the document is not asked"
      );
      // Public page with wanted matching FILE regex (e.g. pic.svg) where answer.file is non-null MUST render viewer HTML, NOT serveRawFile!
      h.setViewHandler(async () => ({ role: "viewer", ver: "v1", file: "index.html", canonical: "", quiet: false }));
      const rPubHtmlFile = await runPublicView(
        "ada",
        "raw-doc",
        "pic.svg",
        preLoc,
        new Request("https://app.example/ada/raw-doc", reader),
        h.platform
      );
      check(
        rPubHtmlFile !== null && rPubHtmlFile.status === 200 && (await rPubHtmlFile.text()).includes("erga-viewer"),
        "viewPublic with FILE-matching wanted but non-null answer.file renders viewer instead of raw file"
      );
      h.setViewHandler(async () => ({ role: "viewer", ver: "v1", file: "sub/page.html", canonical: "sub/page", quiet: false }));
      const rPubRedir = await runPublicView(
        "ada",
        "raw-doc",
        "sub",
        preLoc,
        new Request("https://app.example/ada/raw-doc/sub?x=1", reader),
        h.platform
      );
      check(
        rPubRedir !== null &&
          rPubRedir.status === 302 &&
          rPubRedir.headers.get("location") === "/ada/raw-doc/sub/page?x=1" &&
          rPubRedir.headers.get("cache-control") === "no-store",
        "viewPublic redirects non-canonical path to canonical subpage with no-store"
      );
      h.setViewHandler(async () => ({ role: "viewer", ver: "v1", file: "index.html", canonical: "", quiet: false }));
      const rHomePub = await runPublicView(HOME_OWNER, "home", "", null, new Request("https://app.example/_home"), h.platform);
      check(rHomePub !== null && rHomePub.status === 200, "HOME_OWNER doc opens signed out with no share and no link");
      // (With the reader's cookie, and the document asked: the null is the answer's, not the missing link's.)
      h.setViewHandler(async () => ({ role: "viewer", ver: null, file: "index.html", canonical: "", quiet: false }));
      const vVerNull = h.viewCalls;
      check(
        (await runPublicView("ada", "raw-doc", "", preLoc, new Request("https://app.example/ada/raw-doc", reader), h.platform)) === null &&
          h.viewCalls === vVerNull + 1,
        "viewPublic returns null when ver is null"
      );
      h.setViewHandler(async () => null);
      check(
        (await runPublicView("ada", "raw-doc", "", preLoc, new Request("https://app.example/ada/raw-doc", reader), h.platform)) === null &&
          h.viewCalls === vVerNull + 2,
        "viewPublic returns null when answer is null"
      );
      void homeDoc;
    } finally {
      await forgetDecisions();
    }
    return true;
  }

  return runViewRenderChecks();
}
