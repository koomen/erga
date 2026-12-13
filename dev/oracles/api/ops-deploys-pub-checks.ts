// Deep behavioral checks for server/operations/{deploys,publishing}.ts wired into ops-admin-comments-laws.ts.
// Survivors: in deploy, the latest release found by its tag for a commit's name too (`latest.tag == wanted` with no
// `byTag`) changes no answer: a tag is vX.Y.Z and a commit's name is hex digits, so neither is ever the other.

import * as Effect from "effect/Effect";
import type { DeployJob, DeployState } from "../../../server/directory/index.ts";
import { DEPLOY_OPERATIONS } from "../../../server/operations/deploys.ts";
import { OperationError, runOperation, type Caller, type Operation } from "../../../server/operations/operation.ts";
import { PUBLISHING_OPERATIONS, publishingOf } from "../../../server/operations/publishing.ts";
import { LIVE_FILES, type SiteStatus } from "../../../server/sites/index.ts";
import { AWAY } from "../../../shared/deployer.ts";
import { RELEASE_FAILED } from "../../../shared/release-run.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

const findOp = (ops: readonly Operation[], name: string): Operation => {
  const found = ops.find((o) => o.name === name);
  if (!found) throw new Error(`missing op ${name}`);
  return found;
};

async function safe(
  fn: () => Promise<unknown>
): Promise<{ ok: true; value: unknown } | { ok: false; status: number | null; message: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof OperationError) return { ok: false, status: err.status, message: err.message };
    return { ok: false, status: null, message: err instanceof Error ? err.message : String(err) };
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const askText = (op: Operation, args: Record<string, unknown>): string => String(op.asks!(args) ?? "");

function proxySite<T extends object>(inner: T, overrides: Partial<T>): T {
  return new Proxy(inner, {
    get(target, prop) {
      if (prop in overrides) return overrides[prop as keyof T];
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * Wraps platform.site(d).publish and stubs Date.now ONLY after publish() resolves so the polling
 * loop in server/operations/publishing.ts finishes quickly and deterministically even if mutated
 * (`&&` -> `||` or `<` -> `<=`).
 */
export async function withFastPublishClock<T>(
  platform: NonNullable<Caller["platform"]>,
  stepMs: number,
  fn: (wrappedPlatform: NonNullable<Caller["platform"]>) => Promise<T>,
  opts: { startOffsetMs?: number } = {}
): Promise<T> {
  const realNow = Date.now;
  const base = realNow();
  let afterPublish = false;
  let calls = 0;
  Date.now = () => {
    if (!afterPublish) return base;
    const n = calls++;
    return n === 0 ? base : base + (opts.startOffsetMs ?? stepMs) + (n - 1) * stepMs;
  };
  const wrappedPlatform = {
    ...platform,
    site: (domain: string) => {
      const inner = platform.site(domain);
      return proxySite(inner, {
        publish: async (docId: string, by: string) => {
          const r = await inner.publish(docId, by);
          afterPublish = true;
          calls = 0;
          return r;
        },
      });
    },
  } as NonNullable<Caller["platform"]>;
  try {
    return await fn(wrappedPlatform);
  } finally {
    Date.now = realNow;
  }
}

export async function runDeploysDeepChecks(): Promise<void> {
  const deploysOp = findOp(DEPLOY_OPERATIONS, "deploys");
  const deployOp = findOp(DEPLOY_OPERATIONS, "deploy");

  // 1. deploy.asks() all 6 branches
  assert(askText(deployOp, { action: "auto", mode: "off" }) === "Turn auto-deploy off for this server", "asks auto off");
  assert(
    askText(deployOp, { action: "auto", mode: "releases" }) === "Set auto-deploy to releases only for this server",
    "asks auto releases"
  );
  assert(askText(deployOp, { action: "auto", mode: "commits" }) === "Set auto-deploy to every commit for this server", "asks auto commits");
  assert(askText(deployOp, { action: "rollback" }).includes("Roll this server back"), "asks rollback");
  assert(askText(deployOp, { action: "deploy", commit: "v1.0.0" }) === "Deploy the commit v1.0.0 to this server", "asks deploy commit");
  assert(askText(deployOp, { action: "deploy" }).includes("the head of its branch"), "asks deploy head");

  const now = Date.now();
  const shaLive = "aa11111111111111111111111111111111111111";
  const shaReady = "bb22222222222222222222222222222222222222";
  const shaAmb1 = "cc33333333331111111111111111111111111111";
  const shaAmb2 = "cc33333333332222222222222222222222222222";
  const shaNone = "dd44444444444444444444444444444444444444";
  const shaFailed = "ee55555555555555555555555555555555555555";
  const shaRefused = "ff66666666666666666666666666666666666666";
  const shaLatest = "9977777777777777777777777777777777777777";

  function makeCaller(
    opts: {
      origin?: string | null;
      hasDeployer?: boolean;
      hasDeployerBinding?: boolean;
      ready?: boolean;
      version?: string | null;
      look?: DeployState["look"];
      looked?: DeployState["looked"];
      tracks?: DeployState["tracks"];
      ask?: DeployState["ask"];
      latestRelease?: DeployState["latestRelease"];
      commits?: DeployState["commits"];
      jobs?: DeployJob[];
      logs?: Record<number, string | null>;
      onAsk?: (a: { kind: string; sha?: string }) => void;
      onAuto?: (m: string) => void;
    } = {}
  ): Caller {
    const state: DeployState = {
      tracks: opts.tracks === undefined ? { repo: "github.com/example/erga", branch: "main" } : opts.tracks,
      look: opts.look === undefined ? { at: now - 5_000, head: shaReady, error: null } : opts.look,
      looked: opts.looked === undefined ? { at: now - 5_000, error: null } : opts.looked,
      auto: "releases",
      latestRelease: opts.latestRelease === undefined ? { tag: "v0.9.0", sha: shaLatest, release: "released" } : opts.latestRelease,
      ask: opts.ask === undefined ? null : opts.ask,
      commits: opts.commits ?? [
        { sha: shaReady, title: "Ready commit", at: now - 10_000, release: "released", tag: "v1.0.0" },
        { sha: shaLive, title: "Live commit", at: now - 20_000, release: "released" },
        { sha: shaAmb1, title: "Amb 1", at: now - 25_000, release: "released" },
        { sha: shaAmb2, title: "Amb 2", at: now - 26_000, release: "released" },
        { sha: shaNone, title: "Building", at: now - 30_000, release: "none" },
        { sha: shaFailed, title: "Failed build", at: now - 7_200_000, release: "none" },
        { sha: shaRefused, title: "Refused", at: now - 40_000, release: "refused" },
      ],
      jobs: opts.jobs ?? [],
    };
    const logs = opts.logs ?? {};
    return {
      dir: {
        users: {
          actsAsAdmin: async () => true,
        },
        deploys: {
          state: () => Effect.succeed(state),
          log: (_w: unknown, id: number) => Effect.succeed(id in logs ? logs[id] : null),
          hasDeployer: async () => opts.hasDeployer ?? true,
          setAuto: (_w: unknown, m: string) => Effect.sync(() => opts.onAuto?.(m)),
          ask: (_w: unknown, a: { kind: string; sha?: string }) => Effect.sync(() => opts.onAsk?.(a)),
        },
      } as unknown as Caller["dir"],
      who: { login: "ada", admin: true },
      ...(opts.origin === null ? {} : { origin: opts.origin ?? ROOT }),
      platform: {
        deploy: {
          version: opts.version === undefined ? shaLive.slice(0, 12) : opts.version,
          deployer:
            opts.hasDeployerBinding === false
              ? null
              : {
                  account: "acct-1",
                  worker: "erga-deployer",
                  ask: async () => ({
                    ok: true as const,
                    ready: opts.ready ?? true,
                    head: shaReady,
                    version: "v1.0.0",
                    renewed: null,
                  }),
                },
        },
      } as unknown as Caller["platform"],
    };
  }

  // 2. deploy.off() true vs false (with and without deployer binding & origin)
  assert((await deployOp.off!(makeCaller({ hasDeployer: true }))) === null, "deploy.off null when hasDeployer");
  const offNoBinding = await deployOp.off!(makeCaller({ hasDeployer: false, hasDeployerBinding: false, origin: null }));
  assert(typeof offNoBinding === "string" && offNoBinding.includes("this server"), "deploy.off no binding uses 'this server'");
  const offNoBindHost = await deployOp.off!(makeCaller({ hasDeployer: false, hasDeployerBinding: false, origin: "https://erga.example" }));
  assert(typeof offNoBindHost === "string" && offNoBindHost.includes("erga.example"), "deploy.off no binding uses origin host");
  const offWithBinding = await deployOp.off!(makeCaller({ hasDeployer: false, hasDeployerBinding: true, origin: "https://erga.example" }));
  assert(offWithBinding === AWAY, "deploy.off with binding returns AWAY");

  // 3. deploys with job id: found (ok -> done, running omits ended, failed has error) vs missing log (null) vs unknown job
  const jobs: DeployJob[] = [
    {
      id: 1,
      kind: "deploy",
      command: "deploy",
      from: "ada",
      commit: shaLive,
      phase: "ok",
      started: now - 5000,
      ended: now - 4000,
      error: null,
    },
    {
      id: 2,
      kind: "deploy",
      command: "deploy",
      from: "ada",
      commit: shaReady,
      phase: "running",
      started: now - 2000,
      ended: 0,
      error: null,
    },
    {
      id: 3,
      kind: "rollback",
      command: "rollback",
      from: "ada",
      commit: null,
      phase: "failed",
      started: now - 9000,
      ended: now - 8000,
      error: "exit 1",
    },
  ];
  const cJobs = makeCaller({ jobs, logs: { 1: "ok log", 2: null, 3: "err log" } });
  const j1 = (await runOperation(deploysOp, { job: 1 }, cJobs)) as { job: Record<string, unknown>; log: string };
  assert(
    j1.job.state === "done" && typeof j1.job.ended === "string" && !("error" in j1.job) && j1.log === "ok log",
    "job ok -> done + ended, no error"
  );
  const j2Null = await safe(() => runOperation(deploysOp, { job: 2 }, cJobs));
  assert(!j2Null.ok && j2Null.status === 404, "job with null log -> 404");
  const j3 = (await runOperation(deploysOp, { job: 3 }, cJobs)) as { job: Record<string, unknown>; log: string };
  assert(j3.job.state === "failed" && j3.job.error === "exit 1" && j3.log === "err log", "job failed keeps error");

  // 4. deploys summary: active deployer (deployerStatus, state.auto, look error/blocked, ask with/without sha, commits live/tag/run/failed, jobs running omits ended)
  const cActive = makeCaller({
    ready: false,
    look: { at: now - 5000, head: shaReady, error: "rate limit" },
    looked: { at: now - 5000, error: "git look failed" },
    ask: { kind: "deploy", sha: shaReady, by: "ada", at: now - 1000 },
    jobs,
  });
  const sumActive = (await runOperation(deploysOp, {}, cActive)) as {
    runs: string | null;
    deployer: Record<string, unknown>;
    deployerStatus?: Record<string, string>;
    autoDeploy: string;
    latestRelease?: { tag: string };
    asked?: { action: string; commit?: string; by: string; at: string };
    commits: { commit: string; release: string; run?: string; tag?: string; live?: boolean }[];
    jobs: Record<string, unknown>[];
    note: string;
  };
  assert(sumActive.runs === shaLive.slice(0, 12), "runs version");
  assert(sumActive.deployer.error === "rate limit" && typeof sumActive.deployer.blocked === "string", "deployer look error & blocked");
  assert(
    Boolean(sumActive.deployerStatus) &&
      sumActive.deployerStatus!.state === "Waiting for token" &&
      typeof sumActive.deployerStatus!.look === "string" &&
      !sumActive.deployerStatus!.look.startsWith("Never") &&
      sumActive.deployerStatus!.look.includes("git look failed"),
    "deployerStatus includes state and looked at/error"
  );
  assert(sumActive.autoDeploy === "releases" && sumActive.latestRelease?.tag === "v0.9.0", "autoDeploy & latestRelease");
  assert(sumActive.asked?.action === "deploy" && sumActive.asked.commit === shaReady && sumActive.asked.by === "ada", "asked with sha");
  const cReady = sumActive.commits.find((c) => c.commit === shaReady)!;
  const cLive = sumActive.commits.find((c) => c.commit === shaLive)!;
  const cNone = sumActive.commits.find((c) => c.commit === shaNone)!;
  const cFail = sumActive.commits.find((c) => c.commit === shaFailed)!;
  assert(cReady.tag === "v1.0.0" && !("live" in cReady) && !("run" in cReady), "ready commit tag only");
  assert(cLive.live === true && !("tag" in cLive), "live commit live: true");
  assert(cNone.release === "none" && typeof cNone.run === "string" && cNone.run.includes(shaNone), "none commit gets checksUrl");
  assert(cFail.release === "failed" && typeof cFail.run === "string", "old none commit -> failed with run URL");
  assert(!("ended" in sumActive.jobs[1]!), "running job omits ended");
  assert(sumActive.note.includes("commits:"), "deploys note");

  // 5. deploys summary: no deployer (at === "none", look: null, tracks: null, latestRelease: null, ask rollback no sha, version: null)
  const cNoneDep = makeCaller({
    hasDeployerBinding: false,
    version: null,
    look: null,
    looked: null,
    tracks: null,
    latestRelease: null,
    ask: { kind: "rollback", sha: null, by: "ada", at: now - 1000 },
    jobs: [],
  });
  const sumNone = (await runOperation(deploysOp, {}, cNoneDep)) as {
    runs: string | null;
    deployer: unknown;
    deployerStatus?: unknown;
    autoDeploy: unknown;
    latestRelease?: unknown;
    asked?: Record<string, unknown>;
    commits: Record<string, unknown>[];
  };
  assert(sumNone.runs === null && typeof sumNone.deployer === "string" && !("deployerStatus" in sumNone), "no deployer summary");
  assert(
    String(sumNone.autoDeploy).includes("Deploys run from a machine") && !("latestRelease" in sumNone),
    "machineAuto & no latestRelease"
  );
  assert(sumNone.asked?.action === "rollback" && !("commit" in sumNone.asked!), "rollback ask omits commit");
  assert(
    sumNone.commits.every((c) => !("run" in c) && !("live" in c)),
    "no tracks -> no run, no runs -> no live"
  );

  // Also test clean look (no error, not blocked -> omits error & blocked keys)
  const sumClean = (await runOperation(deploysOp, {}, makeCaller({ ready: true }))) as { deployer: Record<string, unknown> };
  assert(!("error" in sumClean.deployer) && !("blocked" in sumClean.deployer), "clean look omits error & blocked");

  // 6. deploy.run: exact error messages, blocked 409, auto off/commits, running job 409, rollback, head deploy, uppercase hex prefix, latestRelease tag & sha fallback, ambiguous 404, empty commits with/without look.error, already running 409, releaseFailed 409
  const badAct = await safe(() => runOperation(deployOp, { action: "nope" }, makeCaller()));
  assert(!badAct.ok && badAct.status === 400 && badAct.message === "action: deploy, rollback or auto.", "deploy bad action exact");

  const blk = await safe(() => runOperation(deployOp, { action: "auto", mode: "off" }, makeCaller({ ready: false })));
  assert(!blk.ok && blk.status === 409, "deploy blocked 409");
  const review = await safe(() => Effect.runPromise(deployOp.beforeAsk!({ action: "rollback" }, makeCaller({ ready: false }))));
  assert(
    !review.ok && review.status === 409 && review.message === blk.message,
    "a present deployer without a token refuses before approval"
  );

  const captured = { auto: "", ask: null as { kind: string; sha?: string } | null };
  const autoOff = (await runOperation(deployOp, { action: "auto", mode: "off" }, makeCaller({ onAuto: (m) => (captured.auto = m) }))) as {
    autoDeploy: string;
  };
  assert(autoOff.autoDeploy === "off" && captured.auto === "off", "deploy auto off");
  const autoCommits = (await runOperation(
    deployOp,
    { action: "auto", mode: "commits" },
    makeCaller({ onAuto: (m) => (captured.auto = m) })
  )) as {
    autoDeploy: string;
  };
  assert(autoCommits.autoDeploy === "commits" && (captured.auto as string) === "commits", "deploy auto commits");
  const badAuto = await safe(() => runOperation(deployOp, { action: "auto", mode: "bad" }, makeCaller()));
  assert(
    !badAuto.ok && badAuto.status === 400 && badAuto.message === "auto needs mode: off, releases or commits.",
    "deploy bad auto exact"
  );

  // Running job -> 409
  const run409 = await safe(() => runOperation(deployOp, { action: "rollback" }, makeCaller({ jobs: [jobs[1]!] })));
  assert(!run409.ok && run409.status === 409 && run409.message.includes("Another job runs"), "running job 409");

  // Rollback ask exact payload & message
  const rb = (await runOperation(deployOp, { action: "rollback" }, makeCaller({ onAsk: (a) => (captured.ask = a) }))) as {
    asked: string;
    message: string;
  };
  assert(rb.asked === "rollback" && rb.message.includes("within a minute") && captured.ask?.kind === "rollback", "rollback ask");

  // Deploy head (omitted commit) -> picks commits[0]
  const depHead = (await runOperation(deployOp, { action: "deploy" }, makeCaller({ onAsk: (a) => (captured.ask = a) }))) as {
    asked: string;
    commit: string;
    title: string;
    message: string;
  };
  assert(
    depHead.commit === shaReady &&
      depHead.asked === `deploy ${shaReady.slice(0, 12)}` &&
      depHead.title === "Ready commit" &&
      depHead.message.includes("within a minute"),
    "deploy head"
  );
  assert(
    (captured.ask as { kind: string; sha?: string } | null)?.kind === "deploy" && captured.ask?.sha === shaReady,
    "deploy ask payload"
  );

  // Deploy uppercase SHA prefix -> lowercased & matched!
  const depUpper = (await runOperation(deployOp, { action: "deploy", commit: "BB222222" }, makeCaller())) as { commit: string };
  assert(depUpper.commit === shaReady, "deploy uppercase hex prefix");

  // Deploy by latestRelease tag and by latestRelease sha prefix (not in commits!)
  const depLatestTag = (await runOperation(deployOp, { action: "deploy", commit: "v0.9.0" }, makeCaller())) as {
    commit: string;
    title: string;
  };
  assert(depLatestTag.commit === shaLatest && depLatestTag.title === "v0.9.0", "deploy latestRelease by tag");
  const depLatestSha = (await runOperation(deployOp, { action: "deploy", commit: shaLatest.slice(0, 8) }, makeCaller())) as {
    commit: string;
  };
  assert(depLatestSha.commit === shaLatest, "deploy latestRelease by sha");

  // Ambiguous prefix matching 2 commits -> 404 (even if latestRelease also starts with that prefix!)
  const amb = await safe(() =>
    runOperation(
      deployOp,
      { action: "deploy", commit: "cc333333" },
      makeCaller({ latestRelease: { tag: "v0.8.0", sha: shaAmb1, release: "released" } })
    )
  );
  assert(!amb.ok && amb.status === 404 && amb.message.includes("not one of the last 7 commits of main"), "ambiguous prefix 404");

  // Unknown tag -> 404 (must not fall back to latestRelease with a different tag!)
  const unkTag = await safe(() => runOperation(deployOp, { action: "deploy", commit: "v9.9.9" }, makeCaller()));
  assert(!unkTag.ok && unkTag.status === 404, "unknown tag 404 even with latestRelease");

  // Empty commits with latestRelease set and no commit arg -> 404 (must not deploy latestRelease as head!)
  const emptyWithLatest = await safe(() => runOperation(deployOp, { action: "deploy" }, makeCaller({ commits: [] })));
  assert(!emptyWithLatest.ok && emptyWithLatest.status === 404, "empty commits with latestRelease does not pick latestRelease for head");

  // Unknown commit with tracks: null -> "its branch"
  const noTracksMiss = await safe(() => runOperation(deployOp, { action: "deploy", commit: "1234567" }, makeCaller({ tracks: null })));
  assert(
    !noTracksMiss.ok && noTracksMiss.status === 404 && noTracksMiss.message.includes("of its branch"),
    "tracks null fallback 'its branch'"
  );

  // Empty commits: with and without look.error
  const emptyNoErr = await safe(() => runOperation(deployOp, { action: "deploy" }, makeCaller({ commits: [], latestRelease: null })));
  assert(
    !emptyNoErr.ok && emptyNoErr.status === 404 && emptyNoErr.message === "The deployer has not seen the commits of main yet.",
    "empty commits no error"
  );
  const emptyWithErr = await safe(() =>
    runOperation(
      deployOp,
      { action: "deploy" },
      makeCaller({ commits: [], latestRelease: null, look: { at: now, head: null, error: "timeout" } })
    )
  );
  assert(!emptyWithErr.ok && emptyWithErr.status === 404 && emptyWithErr.message.endsWith(": timeout"), "empty commits with look.error");

  // Already running commit -> 409
  const live409 = await safe(() => runOperation(deployOp, { action: "deploy", commit: shaLive.slice(0, 8) }, makeCaller()));
  assert(!live409.ok && live409.status === 409 && live409.message.includes(`runs ${shaLive.slice(0, 12)} already`), "already live 409");

  // releaseFailed commit -> 409 with RELEASE_FAILED text
  const fail409 = await safe(() => runOperation(deployOp, { action: "deploy", commit: shaFailed.slice(0, 8) }, makeCaller()));
  assert(
    !fail409.ok && fail409.status === 409 && fail409.message === RELEASE_FAILED.replace("this commit", shaFailed.slice(0, 12)),
    "releaseFailed 409"
  );

  // A commit's name is a whole tag (vX.Y.Z) or 7 to 40 hex digits, without the spaces around it.
  for (const commit of ["v1.2", "bb2222"]) {
    const bad = await safe(() => runOperation(deployOp, { action: "deploy", commit }, makeCaller()));
    assert(!bad.ok && bad.status === 400 && bad.message.includes("is not a commit's name"), `"${commit}" is not a commit's name`);
  }
  const depSpaced = (await runOperation(deployOp, { action: "deploy", commit: " bb222222 " }, makeCaller())) as { commit: string };
  assert(depSpaced.commit === shaReady, "the spaces around a commit's name are gone");

  // The version that runs is said first, whatever GitHub has of its release.
  const liveNone = await safe(() =>
    runOperation(deployOp, { action: "deploy", commit: shaNone.slice(0, 8) }, makeCaller({ version: shaNone.slice(0, 12) }))
  );
  assert(
    !liveNone.ok && liveNone.message.includes(`runs ${shaNone.slice(0, 12)} already`),
    "the running version is said before its release"
  );
}

export async function runPublishingDeepChecks(): Promise<void> {
  const setPubOp = findOp(PUBLISHING_OPERATIONS, "set_publishing");
  const pubDocOp = findOp(PUBLISHING_OPERATIONS, "publish_document");

  // 1. asks() for set_publishing & publish_document (all branches + named doc vs omitted/blank)
  assert(askText(setPubOp, { domain: "", document: "ada/one" }).startsWith("Unpublish ada/one:"), "set_publishing asks unpublish named");
  assert(
    askText(setPubOp, { domain: "", document: "   " }).includes("the document open on the page"),
    "set_publishing asks unpublish blank"
  );
  assert(askText(setPubOp, { domain: "site.example", document: "d1" }) === "Link d1 to site.example", "set_publishing asks link");
  assert(
    askText(setPubOp, { domain: "site.example", document: "d1", replace: true }).includes("in place of"),
    "set_publishing asks replace"
  );
  assert(askText(setPubOp, { bars: true, document: "d1" }).includes("Turn on"), "set_publishing asks bars on");
  assert(askText(setPubOp, { bars: false, document: "d1" }).includes("Turn off"), "set_publishing asks bars off");
  assert(askText(setPubOp, { document: "d1" }) === "Change the publishing of d1", "set_publishing asks fallback");
  assert(askText(pubDocOp, { document: "d1" }) === "Publish d1 to its domain as it is now", "publish_document asks named");
  assert(askText(pubDocOp, {}).includes("the document open on the page"), "publish_document asks unnamed");

  const s = server({ domains: ["site.example", "other.example"] });
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const doc1 = (await s.dir.add({ id: "pub11111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
    const doc2 = (await s.dir.add({ id: "pub22222", owner: "ada", title: "Two", slug: "two", created: 2000 })).doc;
    await s.platform.docs.create(doc1, { "index.html": "<h1>One</h1>", "my file.txt": "hi" }, "index.html", { expires: null });
    await s.platform.docs.create(doc2, { "index.html": "<h1>Two</h1>" }, "index.html", { expires: null });

    const publishedKeys: unknown[] = [];
    const deletedCacheUrls: string[] = [];
    const trackedDir = Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
      publish: async (events: unknown[]) => {
        publishedKeys.push(...events);
        return s.dir.publish(events as never);
      },
    });
    const trackedPlatform = {
      ...s.platform,
      edge: {
        ...s.platform.edge,
        cache: {
          match: async (req: Request | string) => s.platform.edge.cache?.match(req as never) ?? undefined,
          put: async (req: Request | string, res: Response) => s.platform.edge.cache?.put(req as never, res),
          delete: async (req: Request | string) => {
            deletedCacheUrls.push(typeof req === "string" ? req : req.url);
            return (await s.platform.edge.cache?.delete(req as never)) ?? false;
          },
        },
      },
    } as unknown as NonNullable<Caller["platform"]>;

    const ada: Caller = { dir: trackedDir, who: { login: "ada", admin: true }, name: "Ada", origin: ROOT, platform: trackedPlatform };
    const adaLocked: Caller = {
      dir: trackedDir,
      who: { login: "ada", admin: false, via: "doc-token" },
      name: "Ada",
      origin: ROOT,
      platform: trackedPlatform,
    };
    const bob: Caller = { dir: trackedDir, who: { login: "bob" }, name: "Bob", origin: ROOT, platform: trackedPlatform };

    // 2. publishingOf unlinked: admin unlocked vs admin locked (token without admin) vs non-admin
    const pAdmin = await Effect.runPromise(publishingOf(ada, doc1));
    const pLocked = await Effect.runPromise(publishingOf(adaLocked, doc1));
    const pBob = await Effect.runPromise(publishingOf(bob, doc1));
    assert(
      pAdmin.domain === null &&
        pAdmin.bars === false &&
        pAdmin.state === "free" &&
        pAdmin.at === null &&
        pAdmin.version === null &&
        pAdmin.serving === false &&
        pAdmin.error === null &&
        pAdmin.by === null,
      "publishingOf unlinked defaults"
    );
    assert(pAdmin.canPublish === true && pAdmin.locked === false, "admin unlocked");
    assert(pLocked.canPublish === false && pLocked.locked === true, "admin acting without admin scope -> locked");
    assert(pBob.canPublish === false && pBob.locked === false, "non-admin -> !canPublish & !locked");
    assert(
      pAdmin.domains.some((d) => d.erga === true && d.document === null) &&
        pAdmin.domains.some((d) => d.domain === "site.example" && d.erga === false),
      "domains list erga flag"
    );

    // 3. set_publishing: unknown domain lists all domains joined by ", "
    const badDom = await safe(() => runOperation(setPubOp, { document: doc1.id, domain: "bad.example" }, ada));
    assert(
      !badDom.ok && badDom.status === 400 && badDom.message.includes(", site.example, other.example"),
      "unknown domain lists all domains"
    );

    // 4. Link doc1 to ERGA domain (bars defaults to true!), publish with fast clock -> verify LIVE_FILES URLs + encodeURI + changed() cache & publish!
    publishedKeys.length = 0;
    deletedCacheUrls.length = 0;
    const ergaHost = new URL(ROOT).host;
    const linkErga = (await runOperation(setPubOp, { document: doc1.id, domain: ergaHost }, ada)) as {
      publishing: { domain: string; bars: boolean; by: string | null };
    };
    assert(
      linkErga.publishing.domain === ergaHost && linkErga.publishing.bars === true && linkErga.publishing.by === null,
      "link ERGA defaults bars=true"
    );
    assert(
      publishedKeys.some((e) => (e as { key: string; to: string }).key === "setting:sites" && (e as { to: string }).to === "admins"),
      "changed publishes setting:sites to admins"
    );
    assert(deletedCacheUrls.length > 0, "changed calls forgetSite when origin present");

    // Toggle bars off without passing domain, then call with neither domain nor bars -> keeps bars=false!
    const barsOff = (await runOperation(setPubOp, { document: doc1.id, bars: false }, ada)) as {
      publishing: { domain: string; bars: boolean };
    };
    assert(barsOff.publishing.domain === ergaHost && barsOff.publishing.bars === false, "omit domain keeps ERGA & sets bars=false");
    const barsKept = (await runOperation(setPubOp, { document: doc1.id }, ada)) as { publishing: { domain: string; bars: boolean } };
    assert(
      barsKept.publishing.domain === ergaHost && barsKept.publishing.bars === false,
      "omit domain & bars preserves existing bars=false"
    );

    // publish_document on ERGA domain -> LIVE_FILES URLs + encodeURI("my file.txt")
    publishedKeys.length = 0;
    deletedCacheUrls.length = 0;
    const pubErga = (await withFastPublishClock(trackedPlatform, 15_000, (wp) =>
      runOperation(pubDocOp, { document: doc1.id }, { ...ada, platform: wp })
    )) as {
      publishing: { state: string; version: number | null; serving: boolean; at: string | null; by: string | null };
      live: { url: string; files: Record<string, string> } | null;
    };
    assert(
      pubErga.publishing.state === "published" &&
        typeof pubErga.publishing.version === "number" &&
        pubErga.publishing.serving === true &&
        pubErga.publishing.at !== null &&
        pubErga.publishing.by === "ada",
      "ERGA published state"
    );
    assert(pubErga.live?.url === `${ROOT}/`, "ERGA live url");
    assert(
      pubErga.live?.files["index.html"]?.includes(`${ROOT}${LIVE_FILES}`) && pubErga.live.files["my file.txt"]?.endsWith("/my%20file.txt"),
      "ERGA LIVE_FILES & encodeURI"
    );
    assert(publishedKeys.length > 0 && deletedCacheUrls.length > 0, "publish_document calls changed([at.domain])");

    // 5. Switch doc1 from ERGA to site.example -> unlinks ERGA & forgets BOTH domains!
    deletedCacheUrls.length = 0;
    const switched = (await runOperation(setPubOp, { document: doc1.id, domain: "site.example" }, ada)) as {
      publishing: { domain: string; bars: boolean; domains: { erga: boolean; document: unknown }[] };
    };
    assert(switched.publishing.domain === "site.example" && switched.publishing.bars === false, "switch to custom domain");
    assert(switched.publishing.domains.find((d) => d.erga)!.document === null, "old ERGA domain unlinked");
    assert(deletedCacheUrls.length >= 2, "forgetSite called for both old & new domain");

    // Publish doc1 on site.example with custom port origin -> preserves port, custom domain paths (no LIVE_FILES)
    const pubCustom = (await withFastPublishClock(trackedPlatform, 15_000, (wp) =>
      runOperation(pubDocOp, { document: doc1.id }, { ...ada, origin: "https://erga.example:8443", platform: wp })
    )) as { live: { url: string; files: Record<string, string> } | null };
    assert(pubCustom.live?.url === "https://site.example:8443/", "custom domain live url with port");
    assert(
      pubCustom.live?.files["index.html"] === "https://site.example:8443/index.html" &&
        !pubCustom.live.files["index.html"].includes(LIVE_FILES),
      "custom domain file URL"
    );

    // 6. Claim conflict on existing doc1 -> includes title & address; claim conflict on deleted doc -> "Another document"
    const conflictKnown = await safe(() => runOperation(setPubOp, { document: doc2.id, domain: "site.example" }, ada));
    assert(
      !conflictKnown.ok && conflictKnown.status === 409 && conflictKnown.message.includes("One (/ada/one)"),
      "conflict names existing doc"
    );
    const ghostDir = Object.assign(Object.create(Object.getPrototypeOf(trackedDir)), trackedDir, {
      get: async (id: string) => (id === doc1.id ? null : trackedDir.get(id)),
    });
    const conflictGone = await safe(() => runOperation(setPubOp, { document: doc2.id, domain: "site.example" }, { ...ada, dir: ghostDir }));
    assert(
      !conflictGone.ok && conflictGone.status === 409 && conflictGone.message.startsWith("Another document is published"),
      "conflict missing doc says Another document"
    );

    // Replace doc1 with doc2 on site.example: doc2 is linked, domain is STILL serving doc1 (serving: true, own version: null!)
    const replaced = (await runOperation(setPubOp, { document: doc2.id, domain: "site.example", replace: true }, ada)) as {
      publishing: { domain: string; serving: boolean; version: number | null; at: string | null };
    };
    assert(
      replaced.publishing.domain === "site.example" &&
        replaced.publishing.serving === true &&
        replaced.publishing.version === null &&
        replaced.publishing.at === null,
      "after replace: serving=true, own version=null"
    );

    // 7. Unpublish with whitespace domain & without caller.origin -> skips forgetSite cleanly, still publishes setting:sites
    publishedKeys.length = 0;
    deletedCacheUrls.length = 0;
    await runOperation(setPubOp, { document: doc2.id, domain: "   " }, { ...ada, origin: undefined });
    assert(deletedCacheUrls.length === 0 && publishedKeys.length > 0, "no origin skips forgetSite, still publishes setting:sites");

    // publish_document with no domain -> exact 409 message
    const noDom = await safe(() => runOperation(pubDocOp, { document: doc2.id }, ada));
    assert(
      !noDom.ok && noDom.status === 409 && noDom.message === "This document has no domain: choose one first (set_publishing).",
      "publish_document no domain exact 409"
    );

    // 8. Polling loop precision checks (kills && -> || timeout AND Date.now() < end -> <=, plus error/null-served/no-origin live)
    await runOperation(setPubOp, { document: doc2.id, domain: "other.example" }, ada);
    const mkStatus = (state: SiteStatus["state"], err: string | null = null): SiteStatus => ({
      doc: doc2.id,
      bars: false,
      state,
      by: "ada",
      error: err,
      linked: { at: 1_700_000_000_000, by: "ada" },
      live: state === "published" ? { doc: doc2.id, version: 1, at: 1_700_000_000_000 } : null,
    });

    // a) Transitions "publishing" -> "published" on 1st poll: real code calls status() ONCE inside the loop (before served())
    let loopPolls = 0;
    let inLoop = false;
    const pollTrackPlat = {
      ...trackedPlatform,
      site: (d: string) => {
        const inner = trackedPlatform.site(d);
        if (d !== "other.example") return inner;
        return proxySite(inner, {
          publish: async () => {
            inLoop = true;
            return { status: mkStatus("publishing") };
          },
          status: async () => {
            if (inLoop) loopPolls++;
            return mkStatus("published", "minor-err");
          },
          served: async () => {
            inLoop = false;
            return { same: false as const, served: { kind: "empty" as const } };
          },
        });
      },
    } as unknown as NonNullable<Caller["platform"]>;
    const polled = (await withFastPublishClock(pollTrackPlat, 10_000, (wp) =>
      runOperation(pubDocOp, { document: doc2.id }, { ...ada, origin: undefined, platform: wp })
    )) as { publishing: { state: string; error: string | null }; live: unknown };
    assert(loopPolls === 1, `expected 1 loop poll, got ${loopPolls} (kills && -> ||)`);
    assert(
      polled.publishing.state === "published" && polled.publishing.error === "minor-err" && polled.live === null,
      "polled error & empty served -> live null"
    );

    // b) Exact deadline boundary Date.now() === end right after publish(): `<` does 0 polls, `<=` does 1 poll!
    loopPolls = 0;
    inLoop = false;
    const stuckPlat = {
      ...trackedPlatform,
      site: (d: string) => {
        const inner = trackedPlatform.site(d);
        if (d !== "other.example") return inner;
        return proxySite(inner, {
          publish: async () => {
            inLoop = true;
            return { status: mkStatus("publishing") };
          },
          status: async () => {
            if (inLoop) loopPolls++;
            return mkStatus("publishing");
          },
          served: async () => {
            inLoop = false;
            return { same: true as const, tag: "v1" };
          },
        });
      },
    } as unknown as NonNullable<Caller["platform"]>;
    const boundaryRes = (await withFastPublishClock(
      stuckPlat,
      10_000,
      (wp) => runOperation(pubDocOp, { document: doc2.id }, { ...ada, origin: undefined, platform: wp }),
      { startOffsetMs: 30_000 }
    )) as { live: unknown };
    assert(loopPolls === 0 && boundaryRes.live === null, `expected 0 polls at exact deadline, got ${loopPolls} (kills < -> <=)`);

    // c) publish_document when site.served(null) returns null -> live === null (kills served && !served.same -> ||)
    const nullServedPlat = {
      ...trackedPlatform,
      site: (d: string) => {
        const inner = trackedPlatform.site(d);
        if (d !== "other.example") return inner;
        return proxySite(inner, {
          publish: async () => ({ status: mkStatus("published") }),
          served: async () => null,
        });
      },
    } as unknown as NonNullable<Caller["platform"]>;
    const nullServedRes = (await withFastPublishClock(nullServedPlat, 15_000, (wp) =>
      runOperation(pubDocOp, { document: doc2.id }, { ...ada, origin: undefined, platform: wp })
    )) as { live: unknown };
    assert(nullServedRes.live === null, "null served returns live null");

    // d) publish_document with origin undefined and real served page -> root === "" (live.url === "/", file starts with "/")
    const noOrigPub = (await withFastPublishClock(trackedPlatform, 15_000, (wp) =>
      runOperation(pubDocOp, { document: doc2.id }, { ...ada, origin: undefined, platform: wp })
    )) as { live: { url: string; files: Record<string, string> } | null };
    assert(noOrigPub.live?.url === "/" && noOrigPub.live.files["index.html"] === "/index.html", "no origin live url & file path");
  } finally {
    await disposeServer(s);
  }
}
