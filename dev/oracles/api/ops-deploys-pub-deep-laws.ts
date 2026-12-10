// Deep behavioral & fault-injection oracles for server/operations/{deploys,publishing}.ts.
import { DEPLOY_OPERATIONS } from "../../../server/operations/deploys.ts";
import { OperationError, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { PUBLISHING_OPERATIONS, publishingOf } from "../../../server/operations/publishing.ts";
import { ERGA } from "../../../server/sites/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, type Verdict } from "../index.ts";

const findOp = (list: readonly Operation[], name: string): Operation => {
  const op = list.find((o) => o.name === name);
  if (!op) throw new Error(`missing op ${name}`);
  return op;
};

async function expectErr(fn: () => Promise<unknown>, status: number, needle?: string): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return e instanceof OperationError && e.status === status && (!needle || e.message.includes(needle));
  }
}

// ================================================================ 2. Deploys Operations (server/operations/deploys.ts)

type DeploysDeepCase = "read-state-and-job" | "deploy-actions-and-guards";

defineOracle<DeploysDeepCase>({
  id: "api.ops.deploys-deep",
  owns: ["server/operations/deploys.ts"],
  law: {
    id: "API-DEPLOYS-DEEP-01",
    statement:
      "DEPLOY_OPERATIONS format deploy state/commits/jobs/deployerStatus accurately, check off()/asks(), enforce blocked/running/already-live/release-status guards, and resolve commits by SHA prefix, tag, and latestRelease.",
    authority: "server/operations/deploys.ts",
  },
  histories: {
    enumerated: [
      { name: "read-state-and-job", history: "read-state-and-job" },
      { name: "deploy-actions-and-guards", history: "deploy-actions-and-guards" },
    ],
  },
  states: ["read-state-and-job", "deploy-actions-and-guards"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);
        const now = Date.now();
        const shaLive = "1111111111111111111111111111111111111111";
        const shaReady = "2222222222222222222222222222222222222222";
        const shaPending = "3333333333333333333333333333333333333333";
        const shaFailed = "4444444444444444444444444444444444444444";
        const shaRefused = "5555555555555555555555555555555555555555";
        const shaTagOnly = "6666666666666666666666666666666666666666";

        const makeDeployCaller = (
          opts: {
            origin?: string;
            hasDeployer?: boolean;
            ready?: boolean;
            version?: string | null;
            runningJob?: boolean;
            emptyCommits?: boolean;
            lookError?: string | null;
            onAsk?: (a: { kind: string; sha?: string }) => void;
            onSetAuto?: (m: string) => void;
          } = {}
        ): Caller => {
          const state = {
            tracks: { repo: "github.com/example/erga", branch: "main" },
            look: opts.hasDeployer === false ? null : { at: now - 1000, head: shaReady, error: opts.lookError ?? null },
            looked: { at: now - 1000, error: opts.lookError ?? null },
            auto: "releases",
            latestRelease: { tag: "v1.2.3", sha: shaTagOnly, release: "released" },
            ask: { kind: "deploy", sha: shaReady, by: "ada", at: now - 500 },
            commits: opts.emptyCommits
              ? []
              : [
                  { sha: shaReady, title: "Ready", at: now - 5000, release: "released", tag: "v1.2.4" },
                  { sha: shaLive, title: "Live", at: now - 10000, release: "released" },
                  { sha: shaPending, title: "Building", at: now - 60_000, release: "none" },
                  { sha: shaFailed, title: "OldBuild", at: now - 7_200_000, release: "none" },
                  { sha: shaRefused, title: "BadRel", at: now - 5000, release: "refused" },
                ],
            jobs: [
              {
                id: "j1",
                kind: "deploy",
                command: "deploy",
                from: "ada",
                commit: shaLive,
                phase: opts.runningJob ? "running" : "ok",
                started: now - 2000,
                ended: now - 1000,
                error: opts.runningJob ? null : "warn",
              },
            ],
          };
          return {
            dir: {
              deploys: {
                state: async () => state,
                log: async (_w: unknown, id: string) => (id === "j1" ? "line1\nline2" : null),
                hasDeployer: async () => opts.hasDeployer ?? true,
                setAuto: async (_w: unknown, m: string) => opts.onSetAuto?.(m),
                ask: async (_w: unknown, a: { kind: string; sha?: string }) => opts.onAsk?.(a),
              },
            } as unknown as Caller["dir"],
            who: { login: "ada", admin: true },
            ...(opts.origin === "" ? {} : { origin: opts.origin ?? "https://erga.example" }),
            platform: {
              deploy: {
                version: opts.version === undefined ? shaLive.slice(0, 12) : opts.version,
                deployer:
                  opts.hasDeployer === false
                    ? null
                    : {
                        ask: async () => ({
                          ok: true,
                          ready: opts.ready ?? true,
                          head: shaReady,
                          version: "v1",
                          renewed: null,
                        }),
                      },
              },
            } as unknown as Platform,
          };
        };

        if (kind === "read-state-and-job") {
          const readOp = findOp(DEPLOY_OPERATIONS, "deploys");
          const jobOk = (await readOp.run({ job: "j1" }, makeDeployCaller())) as {
            job: { state: string; error?: string; ended?: string };
            log: string;
          };
          const jobRun = (await readOp.run({ job: "j1" }, makeDeployCaller({ runningJob: true }))) as {
            job: { state: string; ended?: string };
          };
          const jobMiss = await expectErr(() => readOp.run({ job: "j999" }, makeDeployCaller()), 404);
          const full = (await readOp.run({}, makeDeployCaller({ lookError: "minor" }))) as {
            runs: string | null;
            deployer: { error?: string };
            deployerStatus?: Record<string, string>;
            autoDeploy: unknown;
            latestRelease?: unknown;
            asked?: { commit?: string };
            commits: { commit: string; release: string; run?: string; tag?: string; live?: boolean }[];
          };
          const noDep = (await readOp.run({}, makeDeployCaller({ hasDeployer: false, version: null, origin: "" }))) as {
            runs: string | null;
            deployer: string;
            deployerStatus?: unknown;
          };
          const ok =
            jobOk.job.state === "done" &&
            jobOk.job.error === "warn" &&
            jobOk.job.ended !== undefined &&
            jobOk.log === "line1\nline2" &&
            jobRun.job.state === "running" &&
            jobRun.job.ended === undefined &&
            jobMiss &&
            full.runs === shaLive.slice(0, 12) &&
            full.deployer.error === "minor" &&
            full.deployerStatus !== undefined &&
            full.autoDeploy === "releases" &&
            full.latestRelease !== undefined &&
            full.asked?.commit === shaReady &&
            full.commits.some((c) => c.commit === shaLive && c.live === true) &&
            full.commits.some((c) => c.commit === shaReady && c.tag === "v1.2.4") &&
            full.commits.some((c) => c.commit === shaPending && typeof c.run === "string") &&
            full.commits.some((c) => c.commit === shaFailed && c.release === "failed") &&
            noDep.runs === null &&
            typeof noDep.deployer === "string" &&
            noDep.deployerStatus === undefined;
          observe("result", { ok });
          return;
        }

        // deploy-actions-and-guards
        const depOp = findOp(DEPLOY_OPERATIONS, "deploy");
        const offWhenYes = await depOp.off?.(makeDeployCaller({ hasDeployer: true }));
        const offWhenNo = await depOp.off?.(makeDeployCaller({ hasDeployer: false }));
        const askAutoOff = depOp.asks?.({ action: "auto", mode: "off" }) ?? "";
        const askAutoRel = depOp.asks?.({ action: "auto", mode: "releases" }) ?? "";
        const askAutoCom = depOp.asks?.({ action: "auto", mode: "commits" }) ?? "";
        const askRoll = depOp.asks?.({ action: "rollback" }) ?? "";
        const askDepHead = depOp.asks?.({ action: "deploy" }) ?? "";
        const askDepSha = depOp.asks?.({ action: "deploy", commit: "2222222" }) ?? "";

        const badAct = await expectErr(() => depOp.run({ action: "nope" }, makeDeployCaller()), 400);
        const blocked409 = await expectErr(() => depOp.run({ action: "rollback" }, makeDeployCaller({ ready: false })), 409);
        const badAuto = await expectErr(() => depOp.run({ action: "auto", mode: "bad" }, makeDeployCaller()), 400);
        let autoSet: string | null = null;
        await depOp.run({ action: "auto", mode: "commits" }, makeDeployCaller({ onSetAuto: (m) => (autoSet = m) }));
        const running409 = await expectErr(() => depOp.run({ action: "rollback" }, makeDeployCaller({ runningJob: true })), 409);
        let asked: { kind: string; sha?: string } | null = null;
        const rollOk = (await depOp.run({ action: "rollback" }, makeDeployCaller({ onAsk: (a) => (asked = a) }))) as { asked: string };
        const badCommit = await expectErr(() => depOp.run({ action: "deploy", commit: "not-a-sha!" }, makeDeployCaller()), 400);
        const emptyCommitsErr = await expectErr(
          () => depOp.run({ action: "deploy" }, makeDeployCaller({ emptyCommits: true, lookError: "gh down" })),
          404,
          "gh down"
        );
        const missingSha = await expectErr(() => depOp.run({ action: "deploy", commit: "abcdef1" }, makeDeployCaller()), 404);
        const alreadyLive = await expectErr(
          () => depOp.run({ action: "deploy", commit: shaLive.slice(0, 7) }, makeDeployCaller()),
          409,
          "already"
        );
        const failedRel = await expectErr(() => depOp.run({ action: "deploy", commit: shaFailed.slice(0, 7) }, makeDeployCaller()), 409);
        const noneRel = await expectErr(
          () => depOp.run({ action: "deploy", commit: shaPending.slice(0, 7) }, makeDeployCaller()),
          409,
          "no release"
        );
        const refusedRel = await expectErr(
          () => depOp.run({ action: "deploy", commit: shaRefused.slice(0, 7) }, makeDeployCaller()),
          409,
          "refuses"
        );
        const depByTag = (await depOp.run({ action: "deploy", commit: "v1.2.3" }, makeDeployCaller({ onAsk: (a) => (asked = a) }))) as {
          commit: string;
        };
        const depByHead = (await depOp.run({ action: "deploy" }, makeDeployCaller())) as { commit: string };

        const checks = {
          offWhenYes: offWhenYes === null,
          offWhenNo: typeof offWhenNo === "string",
          askAutoOff: askAutoOff.includes("off"),
          askAutoRel: askAutoRel.includes("releases"),
          askAutoCom: askAutoCom.includes("every commit"),
          askRoll: askRoll.includes("Roll this server back"),
          askDepHead: askDepHead.includes("head of its branch"),
          askDepSha: askDepSha.includes("2222222"),
          badAct,
          blocked409,
          badAuto,
          autoSet: autoSet === "commits",
          running409,
          rollOk: rollOk.asked === "rollback",
          badCommit,
          emptyCommitsErr,
          missingSha,
          alreadyLive,
          failedRel,
          noneRel,
          refusedRel,
          depByTag: depByTag.commit === shaTagOnly,
          askedSha: (asked as { kind: string; sha?: string } | null)?.sha === shaTagOnly,
          depByHead: depByHead.commit === shaReady,
        };
        const ok = Object.values(checks).every(Boolean);
        observe("result", {
          ok,
          ...(ok
            ? {}
            : {
                failed: Object.entries(checks)
                  .filter(([, v]) => !v)
                  .map(([k]) => k),
              }),
        });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-DEPLOYS-DEEP-01", "result", res, exp, "DEPLOY_OPERATIONS check failed") ?? pass;
  },
  determinism: true,
});

// ================================================================ 3. Publishing Operations (server/operations/publishing.ts)

type PubDeepCase = "publishing-of-and-set" | "publish-polling-and-custom-domain";

defineOracle<PubDeepCase>({
  id: "api.ops.publishing-deep",
  owns: ["server/operations/publishing.ts"],
  law: {
    id: "API-PUB-DEEP-01",
    statement:
      "publishingOf, set_publishing, and publish_document enforce domain resolution, bars-on-ERGA-only, claimed-409/replace, unlink on switch, polling until live, and ERGA vs custom-domain live file URLs.",
    authority: "server/operations/publishing.ts",
  },
  histories: {
    enumerated: [
      { name: "publishing-of-and-set", history: "publishing-of-and-set" },
      { name: "publish-polling-and-custom-domain", history: "publish-polling-and-custom-domain" },
    ],
  },
  states: ["publishing-of-and-set", "publish-polling-and-custom-domain"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);
        const doc = { id: "doc1", owner: "ada", slug: "notes", title: "Notes" };
        const other = { id: "doc2", owner: "bob", slug: "other", title: "Other" };
        const siteStates: Record<
          string,
          {
            state: string;
            doc: string | null;
            bars: boolean;
            live: { doc: string; at: number; version: number } | null;
            error: string | null;
            by: string | null;
          }
        > = {
          [ERGA]: { state: "published", doc: "doc1", bars: true, live: { doc: "doc1", at: 1000, version: 3 }, error: null, by: "ada" },
          "docs.example": {
            state: "published",
            doc: "doc2",
            bars: false,
            live: { doc: "doc2", at: 2000, version: 1 },
            error: "e1",
            by: "bob",
          },
        };
        const unlinked: string[] = [];
        let pollTicks = 0;
        let publishedEvents = 0;

        const makePubCaller = (opts: { admin?: boolean; unlocked?: boolean; customLive?: boolean } = {}): Caller => {
          const dir = {
            get: async (id: string) => (id === "doc1" ? doc : id === "doc2" ? other : null),
            openAs: async (_w: unknown, _o: string, s: string) => (s === "notes" || s === "doc1" ? { doc, role: "owner" } : null),
            may: async () => true,
            publish: async () => {
              publishedEvents++;
            },
            users: {
              isAdmin: async () => opts.admin ?? true,
              actsAsAdmin: async () => opts.unlocked ?? true,
            },
          };
          const platform = {
            deploy: { domains: ["docs.example"] },
            edge: { cache: null, siteRecheckMs: 60_000, background: () => {} },
            directory: dir,
            site: (domain: string) => ({
              status: async () => {
                if (pollTicks > 0) {
                  pollTicks--;
                  return { ...siteStates[domain]!, state: pollTicks === 0 ? "published" : "publishing" };
                }
                return siteStates[domain]!;
              },
              link: async (req: { doc: string; bars: boolean; replace: boolean; by: string }) => {
                const cur = siteStates[domain]!;
                if (cur.doc && cur.doc !== req.doc && !req.replace) return { refused: { claimed: cur.doc } };
                cur.doc = req.doc;
                cur.bars = req.bars;
                cur.by = req.by;
                return { status: cur };
              },
              unlink: async () => {
                unlinked.push(domain);
                siteStates[domain] = { state: "free", doc: null, bars: false, live: null, error: null, by: null };
              },
              publish: async () => {
                pollTicks = 2;
                return { status: { ...siteStates[domain]!, state: "publishing" } };
              },
              served: async () => ({
                same: false,
                served: {
                  page: {
                    gen: "g9",
                    docId: "doc1",
                    address: "/ada/notes",
                    before: "",
                    after: "",
                    files: ["index.html", "a b.css"],
                    site: { redirects: [] },
                    at: 1000,
                    version: 4,
                  },
                  bars: domain === ERGA,
                },
              }),
            }),
          } as unknown as Platform;
          return {
            dir: dir as unknown as Caller["dir"],
            who: { login: "ada", admin: true },
            origin: "https://erga.example",
            platform,
          };
        };

        if (kind === "publishing-of-and-set") {
          const lockedInfo = await publishingOf(makePubCaller({ admin: true, unlocked: false }), doc as never);
          const unlockedInfo = await publishingOf(makePubCaller({ admin: true, unlocked: true }), other as never);
          const nonAdminInfo = await publishingOf(makePubCaller({ admin: false, unlocked: false }), doc as never);
          const setOp = findOp(PUBLISHING_OPERATIONS, "set_publishing");
          const askUnpub = setOp.asks?.({ document: "/ada/notes", domain: "" }) ?? "";
          const askLink = setOp.asks?.({ document: "/ada/notes", domain: "docs.example", replace: true }) ?? "";
          const askLinkPlain = setOp.asks?.({ document: "/ada/notes", domain: "docs.example" }) ?? "";
          const askBarsOn = setOp.asks?.({ document: "/ada/notes", bars: true }) ?? "";
          const askBarsOff = setOp.asks?.({ document: "/ada/notes", bars: false }) ?? "";
          const askGeneric = setOp.asks?.({}) ?? "";
          const badDom = await expectErr(() => setOp.run({ document: "/ada/notes", domain: "nope.example" }, makePubCaller()), 400);
          const barsCustomErr = await expectErr(
            () => setOp.run({ document: "/ada/notes", domain: "docs.example", bars: true, replace: true }, makePubCaller()),
            400
          );
          const claimed409 = await expectErr(
            () => setOp.run({ document: "/ada/notes", domain: "docs.example" }, makePubCaller()),
            409,
            "replace: true"
          );
          // Toggle bars on existing ERGA domain without specifying domain
          const barsOffRes = (await setOp.run({ document: "/ada/notes", bars: false }, makePubCaller())) as {
            publishing: { bars: boolean; domain: string | null };
          };
          // Switch doc1 from ERGA -> docs.example with replace:true -> unlinks ERGA!
          await setOp.run({ document: "/ada/notes", domain: "docs.example", replace: true }, makePubCaller());
          // Unpublish doc1 with domain:""
          const unpubRes = (await setOp.run({ document: "/ada/notes", domain: "" }, makePubCaller())) as {
            publishing: { domain: string | null; state: string };
          };
          const ok =
            lockedInfo.locked === true &&
            lockedInfo.canPublish === false &&
            lockedInfo.domain === "erga.example" &&
            lockedInfo.state === "published" &&
            lockedInfo.bars === true &&
            lockedInfo.version === 3 &&
            lockedInfo.serving === true &&
            lockedInfo.by === "ada" &&
            lockedInfo.error === null &&
            unlockedInfo.locked === false &&
            unlockedInfo.canPublish === true &&
            unlockedInfo.domain === "docs.example" &&
            unlockedInfo.error === "e1" &&
            unlockedInfo.by === "bob" &&
            nonAdminInfo.locked === false &&
            nonAdminInfo.canPublish === false &&
            lockedInfo.domains.some((d) => d.erga && d.document?.id === "doc1") &&
            askUnpub.includes("Unpublish") &&
            askLink.includes("in place of") &&
            !askLinkPlain.includes("in place of") &&
            askBarsOn.includes("Turn on") &&
            askBarsOff.includes("Turn off") &&
            askGeneric.includes("document open on the page") &&
            badDom &&
            barsCustomErr &&
            claimed409 &&
            barsOffRes.publishing.bars === false &&
            barsOffRes.publishing.domain === "erga.example" &&
            unlinked.includes(ERGA) &&
            unlinked.includes("docs.example") &&
            unpubRes.publishing.domain === null &&
            unpubRes.publishing.state === "free" &&
            publishedEvents >= 3;
          observe("result", { ok });
          return;
        }

        // publish-polling-and-custom-domain
        const pubOp = findOp(PUBLISHING_OPERATIONS, "publish_document");
        const askPub = pubOp.asks?.({ document: "/ada/notes" }) ?? "";
        const ergaLive = (await pubOp.run({ document: "/ada/notes" }, makePubCaller())) as {
          live: { url: string; files: Record<string, string> };
        };
        // Move doc1 to docs.example and publish there -> hostname swaps & no LIVE_FILES prefix
        siteStates[ERGA]!.doc = null;
        siteStates["docs.example"]!.doc = "doc1";
        const customLive = (await pubOp.run({ document: "/ada/notes" }, makePubCaller())) as {
          live: { url: string; files: Record<string, string> };
        };
        // Unlink both -> publish fails 409
        siteStates["docs.example"]!.doc = null;
        const noDom409 = await expectErr(() => pubOp.run({ document: "/ada/notes" }, makePubCaller()), 409, "no domain");
        const ok =
          askPub.includes("Publish") &&
          ergaLive.live.url === "https://erga.example/" &&
          ergaLive.live.files["a b.css"]!.includes("/_home-files/g9/a%20b.css") &&
          customLive.live.url === "https://docs.example/" &&
          customLive.live.files["a b.css"] === "https://docs.example/a%20b.css" &&
          noDom409;
        observe("result", { ok });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-PUB-DEEP-01", "result", res, exp, "PUBLISHING_OPERATIONS check failed") ?? pass;
  },
  determinism: true,
});
