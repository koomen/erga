// The deployer on Cloudflare (deploy/hosts/cloudflare/deployer/worker.ts): one run is one deploy. Against a real D1 binding, in the
// Workers runtime on this machine (Miniflare), the mock Cloudflare for the API, a pretend GitHub, the instance's own
// /api/health as the test says it, and a clock of the test's own. Nothing real is touched, and no test waits.

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { assetHash, servedAssets } from "../../../deploy/hosts/cloudflare/deployer/cloudflare";
import { readControl } from "../../../deploy/deployer/control";
import { type D1, statementsOf } from "../../../deploy/hosts/cloudflare/deployer/d1-binding";
import { readJobs, readLog, type Sql, writeSpec } from "../../../deploy/deployer/instance";
import { decodeSpec, type Spec } from "../../../deploy/deployer/spec";
import { HEALTH_EACH_MS, startWait, stepWait, type Health } from "../../../deploy/hosts/cloudflare/deployer/health-wait";
import {
  CALLS,
  deployer,
  HEALTH_MS,
  LOCK_MS,
  PROPAGATE_MS,
  type State,
  specOf,
  UPLOAD_MS,
  WAIT_EACH_MS,
  WAIT_MS,
} from "../../../deploy/hosts/cloudflare/deployer/worker";
import { deployerModule } from "../../../deploy/hosts/cloudflare/deployer";
import { FLEET_ACCOUNT } from "../../mocks/mock-cloudflare";
import { seal } from "../../../deploy/hosts/cloudflare/deployer/token";
import { instanceOn, KEY, SPEC } from "../../helpers/binding.ts";
import { bindingsOf, prepareRelease, release, ROOT, SHA1, SHA2, SHA3 } from "../../helpers/deploys.ts";
import { lightBundle } from "../../helpers/github.ts";

const run = Effect.runPromise;
const short = (sha: string) => sha.slice(0, 12);
const MIGRATIONS = join(ROOT, "server/migrations");
const files = readdirSync(MIGRATIONS)
  .filter((n) => n.endsWith(".sql"))
  .sort();
const AT = `main on github.com/example/erga is at ${short(SHA2)}`;

/** The Workers runtime, with databases that the tests take one by one. */
const NAMES = Array.from({ length: 40 }, (_, i) => `DB${i}`);
let runtime: Miniflare;
let next = 0;

beforeAll(async () => {
  await prepareRelease();
  runtime = new Miniflare(
    convertV4MiniflareOptions({ modules: true, script: "export default {}", compatibilityDate: "2026-09-01", d1Databases: NAMES })
  );
  await runtime.ready;
}, 120_000);
afterAll(() => runtime?.dispose());

/** The instance, with a new database of the runtime as the deployer's binding. `once`: one run of the deployer, and the line that it said. */
async function instance(o: { auto?: boolean; full?: boolean } = {}) {
  const d1 = (await runtime.getD1Database(NAMES[next++])) as unknown as D1;
  const made = await instanceOn(d1, undefined, { light: !o.full });
  if (o.auto !== false) await run(made.sql("INSERT INTO deploy_control (id, auto) VALUES (1, 1)", []));
  const once = async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      await deployer(made.io).scheduled(null, made.env);
    } finally {
      console.log = log;
    }
    return lines.join("\n");
  };
  const runs = () => bindingsOf(made.mock.state, "erga-next").ERGA_VERSION.text as string;
  const stored = () => JSON.parse(made.store.cell.get("state") ?? "{}") as State;
  return { ...made, d1, once, runs, stored };
}

const logOf = async (sql: Sql, id: number) => new TextDecoder().decode(await run(readLog(sql, id, 0)));
/** An admin's ask, as the app writes it on the instance's row. */
const asks = (sql: Sql, ask: string, by = "ada") =>
  run(sql("UPDATE deploy_control SET ask = ?, ask_by = ?, ask_at = 1 WHERE id = 1", [ask, by]));
/** A call of Cloudflare's, with each id as *. */
const kind = (call: string) =>
  call
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "*")
    .replace(/upload\/[0-9a-f]{32}/, "upload/*")
    .replace(/\?.*$/, "");

describe("a run of the deployer", () => {
  test("auto-deploy: the head's release goes on the instance in one run, with its job's copy on the instance", async () => {
    const { mock, sql, hub, state, once, runs, stored, calls } = await instance({ full: true });
    expect(runs()).toBe(short(SHA1));
    const line = await once();
    expect(line).toMatch(new RegExp(`^${AT}\\. Its deploy is done\\. \\((\\d+) calls\\)$`));
    expect(runs()).toBe(short(SHA2));
    // Its calls: far under Cloudflare's 50 for one run.
    expect(Number(/\((\d+) calls\)/.exec(line)![1])).toBeLessThan(20);
    const [job, ...more] = await run(readJobs(sql));
    expect(more).toEqual([]);
    expect(job).toMatchObject({ kind: "deploy", command: `deploy ${SHA2}`, source: "auto-deploy", sha: SHA2, state: { at: "done" } });
    // Each line of the job ends with its step's time.
    expect((await logOf(sql, job.id)).split("\n").map((l) => l.replace(/: done.*$/, ": done").replace(/ \[\d+(\.\d)? s\]$/, ""))).toEqual([
      `${AT}: auto-deploy deploys its release.`,
      "Fetch the release from GitHub: done",
      "Set up the database's tables: done",
      "Upload the editor's files: done",
      "Upload the Worker, with its settings: done",
      "Wait for its health: done",
      "Update the deployer: done",
      "",
    ]);
    expect(await logOf(sql, job.id)).toContain(
      `Wait for its health: done, release ${short(SHA2)}, healthy (db ok 1 ms, documents ok 2 ms)`
    );
    // The health is the instance's own answer at its public address: the look asked one time (the release before
    // answered), and after the upload the new release answered two times in a row.
    expect(state.asked).toEqual(["public", "public", "public"]);
    expect(await run(readControl(sql))).toMatchObject({
      auto: true,
      head: SHA2,
      commits: [
        { sha: SHA2, release: "released" },
        { sha: SHA1, release: "none" },
      ],
    });
    // At Cloudflare: the instance's Worker only, and no call for a database.
    const acc = `/accounts/${FLEET_ACCOUNT}`;
    expect([...new Set(calls().map(kind))].sort()).toEqual(
      [
        `GET ${acc}/workers/scripts/erga-next/deployments`,
        `POST ${acc}/workers/scripts/erga-next/assets-upload-session`,
        `PUT ${acc}/workers/scripts/erga-next`,
        // (After the deploy: its own code, from the release.)
        `PUT ${acc}/workers/scripts/erga-next-deployer`,
      ].sort()
    );
    // The files' hashes are the ones that a deploy from a machine sends (cloudflare.ts, assetHash).
    for (const [path, bytes] of Object.entries(servedAssets(release)))
      expect(mock.state.assets.manifest[path].hash).toBe(await assetHash(path, bytes));
    // The store: the commit that it tried, no job, and no lock.
    expect(stored()).toMatchObject({ tried: { sha: SHA2, ok: true }, head: SHA2 });
    expect(stored().job).toBeUndefined();
    expect(stored().lock).toBeUndefined();

    // The next run: nothing to deploy, and nothing fetched.
    const from = hub.state.calls.length;
    const before = calls().length;
    expect(await once()).toBe(`${AT}. The instance has ${short(SHA2)}: nothing to deploy. (1 calls)`);
    expect(hub.state.calls.slice(from)).toEqual(["refs"]);
    expect(calls().length).toBe(before);
    expect(await run(readJobs(sql))).toHaveLength(1);
  }, 30_000);

  test("GitHub's rate limit (429) or a fault (5xx) on a page: the run asks again seconds later and deploys; one that stays fails the run", async () => {
    const made = await instance();
    const refs = "https://github.com/example/erga.git/info/refs?service=git-upload-pack";
    let refused = 2;
    const fetch: typeof made.io.fetch = (url, init) =>
      url == refs && refused-- > 0 ? Promise.resolve(new Response("slow down", { status: refused ? 429 : 503 })) : made.io.fetch(url, init);
    const said: string[] = [];
    const log = console.log;
    console.log = (line: string) => void said.push(line);
    try {
      await deployer({ ...made.io, fetch }).scheduled(null, made.env);
    } finally {
      console.log = log;
    }
    expect(said.join("\n")).toMatch(new RegExp(`^${AT}\\. Its deploy is done\\. \\(\\d+ calls\\)$`));
    expect(made.runs()).toBe(short(SHA2));

    const next = await instance();
    const always: typeof next.io.fetch = (url, init) =>
      url == refs ? Promise.resolve(new Response("slow down", { status: 429 })) : next.io.fetch(url, init);
    said.length = 0;
    // Staging's limit outlived 10 s (11:17Z, 2026-12-10): the refs are asked again over 35 s, in the minute before the next run.
    const slept: number[] = [];
    console.log = (line: string) => void said.push(line);
    try {
      await deployer({ ...next.io, fetch: always, sleep: (ms) => (slept.push(ms), next.io.sleep(ms)) }).scheduled(null, next.env);
    } finally {
      console.log = log;
    }
    expect(said.join("\n")).toBe("github.com answered 429. The deployer looks again in a minute. (4 calls)");
    expect(slept).toEqual([5000, 10_000, 20_000]);
  }, 30_000);
  test("GitHub's feed of commits that stays refused (429): the run deploys the head all the same, as with a feed behind it", async () => {
    // (staging-members, 13:01Z on 2026-12-10: the refs answered, the feed did not, and the deploy waited a minute.)
    const made = await instance();
    const feed = "https://github.com/example/erga/commits/main.atom";
    const fetch: typeof made.io.fetch = (url, init) =>
      url == feed ? Promise.resolve(new Response("slow down", { status: 429 })) : made.io.fetch(url, init);
    const said: string[] = [];
    const log = console.log;
    console.log = (line: string) => void said.push(line);
    try {
      await deployer({ ...made.io, fetch }).scheduled(null, made.env);
    } finally {
      console.log = log;
    }
    expect(said.join("\n")).toMatch(new RegExp(`^${AT}\\. Its deploy is done\\. \\(\\d+ calls\\)$`));
    expect(made.runs()).toBe(short(SHA2));
  }, 30_000);
  test("a head that GitHub still builds: the run asks its registry again and deploys as soon as the release is there; with none in WAIT_MS it waits for the next run", async () => {
    const { hub, io, env, state, runs } = await instance();
    const built = hub.state.releases.get(SHA2)!;
    hub.state.releases.delete(SHA2);
    const start = state.now;
    let sleeps = 0;
    // The release comes after two of the run's asks: the same run deploys it, not the next one a minute on.
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      const sleep = async (ms: number) => {
        await io.sleep(ms);
        if (++sleeps == 2) hub.state.releases.set(SHA2, built);
      };
      await deployer({ ...io, sleep }).scheduled(null, env);
    } finally {
      console.log = log;
    }
    expect(lines.join("\n")).toMatch(new RegExp(`^${AT}\\. Its deploy is done\\. \\(\\d+ calls\\)$`));
    expect(runs()).toBe(short(SHA2));
    expect(sleeps).toBeGreaterThanOrEqual(2);

    // No release in WAIT_MS: the run says so, with its calls far under the budget, and the next run looks again.
    const next = await instance();
    next.hub.state.releases.delete(SHA2);
    const from = next.state.now;
    expect(await next.once()).toMatch(new RegExp(`^${AT}\\. GitHub has no release of it yet: the deployer waits\\. \\((\\d+) calls\\)$`));
    expect(next.state.now - from).toBeGreaterThanOrEqual(WAIT_MS);
    expect(next.state.now - from).toBeLessThan(WAIT_MS + 2 * WAIT_EACH_MS);
    expect(state.now - start).toBeGreaterThanOrEqual(2 * WAIT_EACH_MS);
  }, 30_000);
  test("a release with a shared file too large for the static files deploys only when the instance serves the file already; else nothing changes, and the job says what to do", async () => {
    const { hub, sql, once, runs } = await instance();
    const sha256 = "a".repeat(64);
    const path = `/_erga/shared/${sha256}/compiler.wasm`;
    const bundle = JSON.parse(new TextDecoder().decode(lightBundle(SHA2)));
    bundle.index.large = [{ path, sha256, size: 28_400_000, source: "templates/shared/typst/compiler.wasm" }];
    hub.state.releases.set(SHA2, new TextEncoder().encode(JSON.stringify(bundle)));
    await once();
    expect(runs()).toBe(short(SHA1));
    const [job] = await run(readJobs(sql));
    expect(job.state.at).toBe("failed");
    expect(await logOf(sql, job.id)).toContain(
      "This release has templates/shared/typst/compiler.wasm (28.4 MB), which next.example.com does not serve yet: a machine puts it in the instance's bucket. Nothing changed. Deploy it one time from a machine: bun erga deploy next.example.com"
    );
    // A machine deployed it (the file is in the bucket, and the instance serves it): the next commit's release goes on.
    const next = await instance();
    next.hub.state.releases.set(SHA2, new TextEncoder().encode(JSON.stringify(bundle)));
    next.state.serves.push(path);
    await next.once();
    expect(next.runs()).toBe(short(SHA2));
  }, 30_000);

  test("an unhealthy release goes back to the version before with one call, in the same run; it is not tried again", async () => {
    const { mock, sql, state, once, runs, calls } = await instance();
    mock.state.unhealthy = [short(SHA2)];
    const from = state.now;
    const line = await once();
    expect(line).toMatch(
      new RegExp(
        `^${AT}\\. Its deploy failed: Release ${short(SHA2)} is deployed to erga-next, but it is not healthy after 30 seconds: documents: a document didn't open\\. It is rolled back to [0-9a-f-]{36}, which ran before\\. \\(\\d+ calls\\)$`
      )
    );
    expect(runs()).toBe(short(SHA1));
    // It asked for the health for 30 seconds of the clock's time, and no longer.
    expect(state.now - from).toBe(HEALTH_MS);
    expect(calls().map(kind).at(-1)).toBe(`POST /accounts/${FLEET_ACCOUNT}/workers/scripts/erga-next/deployments`);
    const [job] = await run(readJobs(sql));
    expect(job.state).toMatchObject({ at: "failed" });
    // The health step's line has its time: the 30 seconds that the health took.
    expect(await logOf(sql, job.id)).toMatch(/It goes back to \S+, which ran before\. \[30 s\]\n/);
    // The head stays: the deployer waits for a new commit, or for an ask.
    expect(await once()).toBe(`${AT}. Its deploy failed: the deployer waits for a new commit, or for an admin's ask. (1 calls)`);
    expect(await run(readJobs(sql))).toHaveLength(1);
  }, 30_000);

  test("the same commit again with a bad setting: the version before answers first, healthy, and the deploy still goes back", async () => {
    const { mock, sql, state, once, runs } = await instance();
    expect(await once()).toContain("Its deploy is done.");
    // The same release, deployed again by an ask: now it is unhealthy, but the first ask after the upload is still
    // answered by the version before (the same release's name, healthy).
    mock.state.unhealthy = [short(SHA2)];
    state.stale = 1;
    await asks(sql, `deploy ${SHA2}`);
    expect(await once()).toMatch(
      /The deploy that ada asked for failed: Release 222222222222 is deployed to erga-next, but it is not healthy after 35 seconds: documents: a document didn't open\. It is rolled back to [0-9a-f-]{36}, which ran before\./
    );
    expect(runs()).toBe(short(SHA2));
    mock.state.unhealthy = [];
  }, 30_000);

  test("the same commit again, healthy: the deployer waits for its own upload's answer, not the version before's", async () => {
    const { sql, state, once, runs } = await instance();
    expect(await once()).toContain("Its deploy is done.");
    // The version before answers the first three asks, healthy, under the same release's name: only its upload's
    // name says that it is not the new one. Then the new upload answers two times.
    state.stale = 3;
    await asks(sql, `deploy ${SHA2}`);
    const from = state.now;
    expect(await once()).toContain("The deploy that ada asked for is done.");
    expect(state.now - from).toBe(25_000);
    expect(runs()).toBe(short(SHA2));
  }, 30_000);

  test("slow edge propagation: when the old release keeps answering for 100 s, the deployer waits and passes without rolling back", async () => {
    const { sql, state, once, runs } = await instance();
    state.staleMs = 100_000;
    const from = state.now;
    const line = await once();
    expect(line).toMatch(new RegExp(`^${AT}\\. Its deploy is done\\. \\((\\d+) calls\\)$`));
    expect(Number(/\((\d+) calls\)/.exec(line)![1])).toBeLessThan(CALLS);
    expect(runs()).toBe(short(SHA2));
    expect(state.now - from).toBeGreaterThanOrEqual(105_000);
    const [job] = await run(readJobs(sql));
    expect(job.state).toEqual({ at: "done" });
  }, 30_000);

  test("slow propagation of an unhealthy release still rolls back 30 s after the bad release answers, and is not retried", async () => {
    const { mock, sql, state, once, runs } = await instance();
    state.staleMs = 45_000;
    mock.state.unhealthy = [short(SHA2)];
    const from = state.now;
    const line = await once();
    expect(line).toMatch(
      /Its deploy failed: Release 222222222222 is deployed to erga-next, but it is not healthy after 85 seconds: documents: a document didn't open\. It is rolled back to [0-9a-f-]{36}, which ran before\./
    );
    expect(line).not.toContain("It will try once more.");
    expect(state.now - from).toBe(85_000);
    expect(runs()).toBe(short(SHA1));
    expect(await once()).toBe(`${AT}. Its deploy failed: the deployer waits for a new commit, or for an admin's ask. (1 calls)`);
    expect(await run(readJobs(sql))).toHaveLength(1);
  }, 30_000);

  test("propagation timeout past PROPAGATE_MS rolls back and retries auto-deploy once, then passes or stops", async () => {
    // Recovery on the automatic second try.
    const recovers = await instance();
    recovers.state.staleMs = PROPAGATE_MS + 60_000;
    const first = await recovers.once();
    expect(first).toMatch(
      /not healthy after 180 seconds: release 111111111111 answers, not 222222222222\. It is rolled back to [0-9a-f-]{36}, which ran before\. It will try once more\./
    );
    expect(Number(/\((\d+) calls\)/.exec(first)![1])).toBeLessThan(CALLS);
    expect(recovers.runs()).toBe(short(SHA1));
    recovers.state.staleMs = 45_000;
    expect(await recovers.once()).toContain("Its deploy is done.");
    expect(recovers.runs()).toBe(short(SHA2));
    expect((await run(readJobs(recovers.sql))).map((j) => j.state.at)).toEqual(["done", "failed"]);

    // Still stuck on the second try: rolls back and waits for a new commit or an admin's ask.
    const stuck = await instance();
    stuck.state.staleMs = PROPAGATE_MS + 60_000;
    expect(await stuck.once()).toContain("It will try once more.");
    const second = await stuck.once();
    expect(second).toContain("not healthy after 180 seconds: release 111111111111 answers, not 222222222222.");
    expect(second).not.toContain("It will try once more.");
    expect(stuck.runs()).toBe(short(SHA1));
    expect(await stuck.once()).toBe(`${AT}. Its deploy failed: the deployer waits for a new commit, or for an admin's ask. (1 calls)`);
    expect(await run(readJobs(stuck.sql))).toHaveLength(2);
  }, 30_000);

  test("upload timeout or transient 5xx retries on the next tick up to TRIES, while a 400 refusal does not", async () => {
    const recovers = await instance();
    let puts = 0;
    const orig = recovers.io.fetch;
    recovers.io.fetch = (url, init) => {
      if (init?.method == "PUT" && url.endsWith("/workers/scripts/erga-next") && ++puts == 1)
        return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      return orig(url, init);
    };
    const first = await recovers.once();
    expect(first).toContain("Upload the Worker: The operation was aborted due to timeout It will try again on the next run.");
    expect(recovers.runs()).toBe(short(SHA1));
    expect(await recovers.once()).toContain("Its deploy is done.");
    expect(recovers.runs()).toBe(short(SHA2));
    expect((await run(readJobs(recovers.sql))).map((j) => j.state.at)).toEqual(["done", "failed"]);

    const stuck = await instance();
    const origStuck = stuck.io.fetch;
    stuck.io.fetch = (url, init) => {
      if (init?.method == "PUT" && url.endsWith("/workers/scripts/erga-next"))
        return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      return origStuck(url, init);
    };
    expect(await stuck.once()).toContain("It will try again on the next run.");
    expect(await stuck.once()).toContain("It will try again on the next run.");
    const third = await stuck.once();
    expect(third).toContain("Upload the Worker: The operation was aborted due to timeout");
    expect(third).not.toContain("It will try again");
    expect(await stuck.once()).toBe(`${AT}. Its deploy failed: the deployer waits for a new commit, or for an admin's ask. (1 calls)`);
    expect(await run(readJobs(stuck.sql))).toHaveLength(3);

    const refused = await instance();
    const origRefused = refused.io.fetch;
    refused.io.fetch = (url, init) => {
      if (init?.method == "PUT" && url.endsWith("/workers/scripts/erga-next"))
        return Promise.resolve(Response.json({ success: false, errors: [{ code: 10021, message: "syntax error" }] }, { status: 400 }));
      return origRefused(url, init);
    };
    const bad = await refused.once();
    expect(bad).toContain("Upload the Worker: Cloudflare refused PUT /scripts/erga-next (it answered 400");
    expect(bad).not.toContain("It will try again");
    expect(await refused.once()).toBe(`${AT}. Its deploy failed: the deployer waits for a new commit, or for an admin's ask. (1 calls)`);
    expect(await run(readJobs(refused.sql))).toHaveLength(1);
  }, 30_000);

  test("a rollback also waits through slow edge propagation before declaring the rollback failed", async () => {
    const { sql, state, once, runs } = await instance();
    expect(await once()).toContain("Its deploy is done.");
    expect(runs()).toBe(short(SHA2));
    state.staleMs = 60_000;
    await asks(sql, "rollback");
    expect(await once()).toContain("The rollback that ada asked for is done.");
    expect(runs()).toBe(short(SHA1));
  }, 30_000);

  test("a release that fails as it starts gives no report: it goes back too. Behind Cloudflare Access, the instance's Worker answers", async () => {
    const broken = await instance();
    broken.mock.state.silent = [short(SHA2)];
    expect(await broken.once()).toContain(
      "is not healthy after 30 seconds: it answered 500, and not the server's own report. It is rolled back to "
    );
    expect(broken.runs()).toBe(short(SHA1));

    const gated = await instance();
    gated.state.access = true;
    expect(await gated.once()).toContain("Its deploy is done.");
    expect(gated.runs()).toBe(short(SHA2));
    // The public address gave Access's page: the same request then goes to the Worker itself, for the rest of the run.
    expect(gated.state.asked).toEqual(["public", "direct", "direct", "direct"]);
  }, 30_000);

  test("asks: a rollback goes to the version before; a commit must be one that the look saw; an ask runs one time", async () => {
    const { sql, hub, once, runs } = await instance();
    await once();
    expect(runs()).toBe(short(SHA2));

    await asks(sql, "rollback");
    expect(await once()).toMatch(new RegExp(`^${AT}\\. The rollback that ada asked for is done\\.`));
    expect(runs()).toBe(short(SHA1));
    const [job] = await run(readJobs(sql));
    expect(job).toMatchObject({ kind: "rollback", command: "rollback", source: "app, by ada", sha: null, state: { at: "done" } });
    const log = await logOf(sql, job.id);
    expect(log).toContain(`(release ${short(SHA1)}). The database stays as it is.`);
    expect(log).toContain(`Release ${short(SHA1)} runs again, healthy`);
    // The ask is gone, and auto-deploy leaves the rollback: the head was tried.
    expect(await once()).toContain(`The instance has ${short(SHA2)}: nothing to deploy.`);
    expect(runs()).toBe(short(SHA1));

    // Only a commit that the deployer's look saw: any other is refused with no call, though GitHub has a release of
    // it (a commit of another branch, or an old one: the instance's own operation offers neither).
    hub.state.releases.set(SHA3, lightBundle(SHA3));
    await asks(sql, `deploy ${SHA3}`);
    const from = hub.state.calls.length;
    expect(await once()).toContain(
      `The deploy that ada asked for failed: ${short(SHA3)} is not one of the last commits of main on github.com/example/erga, or its newest release: the deployer deploys only those.`
    );
    expect(hub.state.calls.slice(from)).toEqual(["refs"]);
    expect(runs()).toBe(short(SHA1));
    // The newest release tag's commit: the look saw the tag, so an ask deploys it.
    hub.state.tags = [{ name: "v0.3.0", sha: SHA3 }];
    await asks(sql, `deploy ${SHA3}`);
    expect(await once()).toContain("The deploy that ada asked for is done.");
    expect(runs()).toBe(short(SHA3));
    // The commit that the rollback left: an ask deploys it again.
    await asks(sql, `deploy ${SHA2}`);
    expect(await once()).toContain("The deploy that ada asked for is done.");
    expect(runs()).toBe(short(SHA2));
    expect((await run(readJobs(sql))).map((j) => `${j.kind} ${j.source} ${j.state.at}`)).toEqual([
      "deploy app, by ada done",
      "deploy app, by ada done",
      "deploy app, by ada failed",
      "rollback app, by ada done",
      "deploy auto-deploy done",
    ]);
    // An ask that is no ask is not run.
    await run(sql("UPDATE deploy_control SET ask = 'deploy main; rm', ask_by = 'ada', ask_at = 1 WHERE id = 1", []));
    expect(await once()).toContain("The ask on the instance is not one that the deployer reads.");
  }, 30_000);

  test("it deploys to its own instance only, and waits while a job of a machine runs", async () => {
    const other = await instance();
    await run(writeSpec(other.sql, { ...SPEC, target: { ...SPEC.target, worker: "erga" } as Spec["target"] }));
    const refused = "The instance's spec names another instance than the one that this deployer is for.";
    expect(await other.once()).toBe(`${refused} (0 calls)`);
    expect(await run(other.sql("SELECT error FROM deploy_control", []))).toEqual([refused]);
    expect(other.calls()).toEqual([]);
    expect(other.runs()).toBe(short(SHA1));

    const busy = await instance();
    await run(
      busy.sql(
        "INSERT INTO deploy_jobs (kind, command, source, started, alive, state) VALUES ('deploy', 'bun erga deploy', 'terminal', ?, ?, 'running')",
        [busy.state.now, busy.state.now]
      )
    );
    expect(await busy.once()).toContain("A job runs on the instance: the deployer waits.");
    expect(busy.runs()).toBe(short(SHA1));
    expect(busy.calls()).toEqual([]);
  }, 30_000);

  test("a database that gives no answer: the run stops and says so, and the next run goes on", async () => {
    const { env, once, runs, calls } = await instance();
    const db = env.DB;
    env.DB = {
      ...db,
      prepare: () => {
        throw new Error("D1 is down");
      },
    } as unknown as D1;
    // Nothing is read, so nothing is deployed: a deploy needs the database for its migrations and its job.
    expect(await once()).toBe("The deployer stopped: D1 is down (0 calls)");
    expect([runs(), calls()]).toEqual([short(SHA1), []]);
    env.DB = db;
    expect(await once()).toContain("Its deploy is done.");
  }, 30_000);

  test("after its deploy, the deployer gives itself the release's own deployer code, with its secret; a token for the instance's Worker only, or a release with none, leaves its code", async () => {
    const UPDATED = "Update the deployer: done, erga-next-deployer has this release's code";
    {
      const { mock, sql, io, store, once } = await instance();
      const key = mock.state.secrets["erga-next-deployer"].KEY;
      const token = store.cell.get("token");
      const sent: FormData[] = [];
      const net = io.fetch;
      io.fetch = (url, init) => {
        if (init?.method == "PUT" && url.endsWith("/workers/scripts/erga-next-deployer")) sent.push(init.body as FormData);
        return net(url, init);
      };
      expect(await once()).toContain("Its deploy is done.");
      expect((await logOf(sql, (await run(readJobs(sql)))[0].id)).split("\n").at(-2)).toBe(UPDATED);
      // The upload: the release's module, and setup's values again. The secret and the store are the ones from before.
      expect(sent).toHaveLength(1);
      expect(await (sent[0].get("worker.js") as File).text()).toBe(new TextDecoder().decode(release.deployer));
      const meta = JSON.parse(String(sent[0].get("metadata"))) as { keep_bindings: string[]; bindings: { name: string; text?: string }[] };
      expect(meta.keep_bindings).toEqual(["secret_text"]);
      expect(meta.bindings.map((b) => b.name)).toEqual(["DB", "DATABASE", "ACCOUNT", "WORKER", "STATE", "INSTANCE"]);
      expect(meta.bindings.find((b) => b.name == "WORKER")?.text).toBe("erga-next");
      expect([mock.state.secrets["erga-next-deployer"], store.cell.get("token")]).toEqual([{ KEY: key }, token]);
      // The store keeps how it went, for the instance's Deploy page.
      expect(JSON.parse(store.cell.get("renewed")!)).toEqual({ at: expect.any(Number), version: short(SHA2), why: null });
    }
    {
      // A token for the instance's Worker only: the deploy is done, and the log says why the deployer's code stays.
      const { mock, sql, store, once, calls } = await instance();
      store.cell.set("token", JSON.stringify(await seal(KEY, "mock-only-erga-next")));
      const before = JSON.stringify(mock.state.scripts["erga-next-deployer"]);
      expect(await once()).toContain("Its deploy is done.");
      const [job] = await run(readJobs(sql));
      expect(job.state).toEqual({ at: "done" });
      expect((await logOf(sql, job.id)).split("\n").at(-2)).toBe(
        "The deployer keeps its code. Cloudflare refused PUT /scripts/erga-next-deployer (it answered 403: Authentication error [code 10000]). A token for erga-next-deployer too changes that."
      );
      expect(JSON.stringify(mock.state.scripts["erga-next-deployer"])).toBe(before);
      expect(JSON.parse(store.cell.get("renewed")!)).toMatchObject({
        version: short(SHA2),
        why: expect.stringContaining("it answered 403"),
      });
      expect(calls().length).toBeLessThan(CALLS);
    }
    {
      // A release from before a release carried the deployer's code.
      const { sql, hub, store, once, calls } = await instance();
      const bundle = JSON.parse(new TextDecoder().decode(lightBundle(SHA2))) as { files: Record<string, string> };
      delete bundle.files["deployer/worker.js"];
      hub.state.releases.set(SHA2, new TextEncoder().encode(JSON.stringify(bundle)));
      expect(await once()).toContain("Its deploy is done.");
      expect((await logOf(sql, (await run(readJobs(sql)))[0].id)).split("\n").at(-2)).toBe(
        "The deployer keeps its code. Release 222222222222 carries no deployer code."
      );
      expect(calls().some((c) => c.includes("erga-next-deployer"))).toBe(false);
      expect(JSON.parse(store.cell.get("renewed")!)).toMatchObject({
        version: short(SHA2),
        why: "Release 222222222222 carries no deployer code.",
      });
    }
  }, 30_000);

  test("with no token the deployer looks at GitHub and deploys nothing; an admin's ask ends with why", async () => {
    const { store, sql, once, runs, calls } = await instance();
    store.cell.delete("token");
    const NO = "The deployer has no token: an admin pastes one on the instance's Deploy page (/admin/deploy).";
    expect(await once()).toBe(`${AT}. ${NO} (5 calls)`);
    // The look is on the instance, for its Deploy page; nothing went to Cloudflare, and there is no job.
    expect(await run(readControl(sql))).toMatchObject({ auto: true, head: SHA2 });
    expect([runs(), calls(), await run(readJobs(sql))]).toEqual([short(SHA1), [], []]);
    // An admin's ask is a job: it ends at its first call of Cloudflare, with the reason in its row.
    await asks(sql, `deploy ${SHA2}`);
    expect(await once()).toContain(`The deploy that ada asked for failed: ${NO}`);
    const [job] = await run(readJobs(sql));
    expect(job.state).toMatchObject({ at: "failed", why: expect.stringContaining(NO) });
    expect([runs(), calls()]).toEqual([short(SHA1), []]);
  }, 30_000);

  test("a run that stopped after the upload: the next run puts the version before back, and ends the job", async () => {
    const { mock, sql, io, env, state, once, runs, stored } = await instance();
    mock.state.unhealthy = [short(SHA2)];
    // Cloudflare ends the run while it waits between two health checks: nothing after that runs.
    const log = console.log;
    console.log = () => {};
    void deployer({ ...io, sleep: () => new Promise<void>(() => {}) }).scheduled(null, env);
    for (let i = 0; i < 500 && runs() != short(SHA2); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    for (let i = 0; i < 500 && stored().job?.before === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    console.log = log;
    expect(runs()).toBe(short(SHA2));
    expect(stored().job).toMatchObject({ sha: SHA2, before: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect((await run(readJobs(sql)))[0].state).toEqual({ at: "running" });
    // While its lock holds, a run does nothing. After it: the release is not healthy, so the instance goes back.
    expect(await once()).toBe("Another run of the deployer holds its lock: this one does nothing.");
    state.now += LOCK_MS;
    expect(await once()).toContain("Its deploy failed: the deployer waits for a new commit, or for an admin's ask.");
    expect(runs()).toBe(short(SHA1));
    const [job, ...more] = await run(readJobs(sql));
    expect(more).toEqual([]);
    expect(job.state).toMatchObject({
      at: "failed",
      why: expect.stringMatching(
        /^The deployer's run stopped before the job's end\. The release is not healthy \(documents: a document didn't open\)\. It is rolled back to [0-9a-f-]{36}, which ran before\.$/
      ),
    });
    expect(stored().job).toBeUndefined();
  }, 30_000);

  test("the lock: a second run does nothing while the first one holds it, and takes it when the first one stopped long ago", async () => {
    const { store, state, once } = await instance({ auto: false });
    const stub = store.get(store.idFromName("state"));
    const take = async (now: number) =>
      (await stub.fetch("https://state/", { method: "POST", body: JSON.stringify({ take: now }) })).json();
    expect(await take(state.now)).toMatchObject({ lock: state.now });
    expect(await once()).toBe("Another run of the deployer holds its lock: this one does nothing.");
    state.now += LOCK_MS;
    expect(await once()).toContain("Auto-deploy is off.");
  }, 30_000);
  test("releases mode: skips untagged head, deploys newest release tag, and does not re-deploy a release that a job already tried", async () => {
    const { sql, hub, once, runs, stored } = await instance({ auto: false });
    await run(sql("INSERT INTO deploy_control (id, auto, auto_mode) VALUES (1, 1, 'releases')", []));
    hub.state.commits.unshift({ sha: SHA3, title: "Untagged head", at: Date.parse("2026-11-19T10:05:00Z") });
    hub.state.releases.set(SHA3, lightBundle(SHA3));
    hub.state.tags = [{ name: "v0.2.0", sha: SHA2, annotated: true }];

    const line = await once();
    expect(line).toMatch(new RegExp(`^main on github\\.com/example/erga is at ${short(SHA3)}\\. Its deploy is done\\. \\(\\d+ calls\\)$`));
    expect(runs()).toBe(short(SHA2));
    const [job] = await run(readJobs(sql));
    expect(job).toMatchObject({ command: `deploy v0.2.0 (${short(SHA2)})`, sha: SHA2, source: "auto-deploy", state: { at: "done" } });
    expect(await run(readControl(sql))).toMatchObject({
      autoMode: "releases",
      latestRelease: { tag: "v0.2.0", sha: SHA2, release: "released" },
    });
    expect(stored()).toMatchObject({ tried: { sha: SHA2, ok: true } });

    // Even if another run has fresh store state (e.g. after a rollback), deploy_jobs already has SHA2 so it does not re-deploy.
    const next = await instance({ auto: false });
    await run(next.sql("INSERT INTO deploy_control (id, auto, auto_mode) VALUES (1, 1, 'releases')", []));
    await run(
      next.sql(
        "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state, log) VALUES ('deploy', 'deploy v0.2.0', 'auto-deploy', ?, 1, 1, 'done', '')",
        [SHA2]
      )
    );
    next.hub.state.commits.unshift({ sha: SHA3, title: "Untagged head", at: Date.parse("2026-11-19T10:05:00Z") });
    next.hub.state.tags = [{ name: "v0.2.0", sha: SHA2 }];
    expect(await next.once()).toContain(`The instance has ${short(SHA2)}: nothing to deploy.`);
    expect(next.runs()).toBe(short(SHA1));
  }, 30_000);
  test("releases mode takes the repository's newest tag as its refs list it: an old tag asks GitHub's API nothing, and with the newest tag gone the release before deploys", async () => {
    const { sql, hub, once, runs } = await instance({ auto: false });
    await run(sql("INSERT INTO deploy_control (id, auto, auto_mode) VALUES (1, 1, 'releases')", []));
    const OLD = "a".repeat(40);
    const latest = async () => (await run(readControl(sql)))?.latestRelease;
    // A new deployer: the newest tag is of a commit from before the feed's commits (63 commits before the head, as on
    // a real one), and the registry has no release of it. The look is whole, and it waits.
    hub.state.tags = [{ name: "v0.1.0", sha: OLD }];
    expect(await once()).toContain(`${AT}. GitHub has no release of v0.1.0 yet: the deployer waits.`);
    expect(await latest()).toEqual({ tag: "v0.1.0", sha: OLD, release: "none" });
    expect(await run(readControl(sql))).toMatchObject({ head: SHA2, commits: [{ sha: SHA2 }, { sha: SHA1 }] });
    expect((await run(sql("SELECT error FROM deploy_control WHERE id = 1", [])))[0]).toBe("null");

    // Two releases: the newest one deploys.
    hub.state.releases.set(SHA1, lightBundle(SHA1));
    hub.state.tags.push({ name: "v0.2.0", sha: SHA1 }, { name: "v0.3.0", sha: SHA2 });
    expect(await once()).toContain("Its deploy is done.");
    expect(runs()).toBe(short(SHA2));
    // A person takes v0.3.0 back (the tag goes away): v0.2.0 is the newest release, and it deploys, though it is the
    // older commit. One time.
    hub.state.tags.pop();
    expect(await once()).toContain("Its deploy is done.");
    expect(runs()).toBe(short(SHA1));
    expect(await latest()).toEqual({ tag: "v0.2.0", sha: SHA1, release: "released" });
    expect(await once()).toContain(`The instance has ${short(SHA1)}: nothing to deploy.`);
    // The tag is there again: its release deploys again.
    hub.state.tags.push({ name: "v0.3.0", sha: SHA2 });
    expect(await once()).toContain("Its deploy is done.");
    expect(runs()).toBe(short(SHA2));
    expect((await run(readJobs(sql))).map((j) => `${j.command} ${j.state.at}`)).toEqual([
      `deploy v0.3.0 (${short(SHA2)}) done`,
      `deploy v0.2.0 (${short(SHA1)}) done`,
      `deploy v0.3.0 (${short(SHA2)}) done`,
    ]);
    expect(hub.state.calls.filter((c) => c.startsWith("api "))).toEqual([]);
  }, 30_000);
});

describe("the deployer's spec", () => {
  const ENV = { ACCOUNT: FLEET_ACCOUNT, WORKER: "erga-next" };
  test("it takes what spec.ts takes for its instance, and refuses a name that could leave an address", () => {
    expect(specOf(SPEC, ENV)).toEqual({ repo: SPEC.repo, branch: SPEC.branch, settings: SPEC.settings, target: SPEC.target as never });
    const bad: [string, unknown][] = [
      ["a repository with a path", { ...SPEC, repo: "github.com/example/erga/../x" }],
      ["a branch with ..", { ...SPEC, branch: "a..b" }],
      ["a branch that starts with -", { ...SPEC, branch: "-x" }],
      [
        "a host with a slash",
        { ...SPEC, target: { ...SPEC.target, app: { kind: "domain", zoneName: "example.com", hostname: "a.example.com/x" } } },
      ],
      ["a setting of the deploy's own", { ...SPEC, settings: { ERGA_VERSION: "x" } }],
      ["a database with a slash", { ...SPEC, target: { ...SPEC.target, database: "a/b" } }],
    ];
    for (const [what, value] of bad) {
      expect(() => specOf(value, ENV), what).toThrow("The spec on the instance is not one that this deployer reads.");
      expect(Result.isFailure(Effect.runSync(Effect.result(decodeSpec(value)))), what).toBe(true);
    }
    expect(() => specOf({ ...SPEC, target: { ...SPEC.target, account: "0".repeat(32) } }, ENV)).toThrow("names another instance");
    expect(() => specOf(null, ENV)).toThrow("names another instance");
  });
});

describe("the deployer's size", () => {
  test("one small module with no Effect and no Node; its source and its calls have a budget", async () => {
    const code = await deployerModule("0".repeat(12));
    expect(code).not.toMatch(/from\s*"node:|require\(/);
    expect(code).not.toContain("effect");
    expect(code).toContain("scheduled");
    expect(code).toContain("DeployerState");
    // The budget: a module that a person can read in one sitting. (With Effect in it, the module had 600,000 characters.)
    expect(code.length).toBeLessThan(30_500);
    const source = readFileSync(join(ROOT, "deploy/hosts/cloudflare/deployer/worker.ts"), "utf8").split("\n");
    expect(source.length).toBeLessThan(730);
    // Cloudflare's free plan stops a run at 50 calls.
    expect(CALLS).toBeLessThan(50);
    // The lock outlives a worst-case run (the wait for a release, upload, propagation, unhealthy) so a second tick never rolls back a running deploy.
    const refsWait = 35_000; // the waits before asking GitHub's refs again
    expect(LOCK_MS).toBeGreaterThan(refsWait + WAIT_MS + UPLOAD_MS + PROPAGATE_MS + HEALTH_MS);
  });
});

describe("the health wait state machine", () => {
  const ok: Health = { at: "ok", why: "db ok" };
  const stale: Health = { at: "stale", why: "old answers" };
  const bad: Health = { at: "bad", why: "documents: failed" };
  const feed = (answers: (Health | { h: Health; more: boolean })[]) => {
    let s = startWait();
    const times: number[] = [];
    for (const item of answers) {
      if (s.at != "wait") break;
      const h = "h" in item ? item.h : item;
      const more = "h" in item ? item.more : true;
      times.push(s.waited + s.sleep);
      s = stepWait(s, h, more);
    }
    return { state: s, times };
  };

  test("backs off while stale up to PROPAGATE_MS in 10 polls, confirms an answer at 180 s, and handles flaps and call limits", () => {
    // Happy path: two healthy answers at 5 s and 10 s.
    expect(feed([ok, ok])).toEqual({ state: { at: "done", health: ok, waited: 10_000 }, times: [5000, 10_000] });

    // Stale for the full 180 s: backs off to 10 polls total.
    const timedOut = feed(Array(20).fill(stale));
    expect(timedOut.times).toEqual([5000, 10_000, 15_000, 20_000, 30_000, 60_000, 90_000, 120_000, 150_000, 180_000]);
    expect(timedOut.state).toEqual({ at: "done", health: stale, waited: PROPAGATE_MS });

    // First healthy answer arrives right at 180 s: gets its +5 s confirmation poll and passes at 185 s.
    const lateOk = feed([...Array(9).fill(stale), ok, ok]);
    expect(lateOk.state).toEqual({ at: "done", health: ok, waited: PROPAGATE_MS + HEALTH_EACH_MS });
    // If the confirmation poll at 185 s reverts to stale, it fails stale immediately.
    const lateFlap = feed([...Array(9).fill(stale), ok, stale]);
    expect(lateFlap.state).toEqual({ at: "done", health: stale, waited: PROPAGATE_MS + HEALTH_EACH_MS });

    // PoP flaps ok -> stale -> ok -> ok during propagation: resets good and passes once settled.
    const flapped = feed([stale, stale, ok, stale, ok, ok]);
    expect(flapped.state).toEqual({ at: "done", health: ok, waited: 30_000 });

    // Broken release flapping ok -> bad never stalls: stops once total bad wait hits HEALTH_MS (30 s).
    const badFlap = feed(Array.from({ length: 20 }, (_, i) => (i % 2 == 0 ? ok : bad)));
    expect(badFlap.state).toEqual({ at: "done", health: bad, waited: 60_000 });
    expect(badFlap.times).toHaveLength(12);

    // Out of call budget after a single healthy answer: never passes on one answer.
    const budgetOk = feed([{ h: ok, more: false }]);
    expect(budgetOk.state).toEqual({
      at: "done",
      health: { at: "bad", why: "it answered healthy one time only, at the end of the wait", version: undefined },
      waited: 5000,
    });
    // Out of call budget while stale: preserves stale so auto-deploy can still retry once.
    const budgetStale = feed([{ h: stale, more: false }]);
    expect(budgetStale.state).toEqual({ at: "done", health: stale, waited: 5000 });
  });
});

describe("a migration's statements", () => {
  test("a ; ends a statement, but not in a text, a quoted name, a comment or a trigger's body", () => {
    expect(
      statementsOf(`-- A comment; with a semicolon.
CREATE TABLE a (
  x TEXT DEFAULT 'one; two', -- the default; of x
  "y;z" TEXT DEFAULT 'it''s; here'
);
/* a block; comment */
INSERT INTO a (x) VALUES ('-- no comment');;
CREATE TRIGGER t AFTER INSERT ON a BEGIN
  UPDATE a SET x = 'b; c';
  DELETE FROM a WHERE x = 'd';
END;
SELECT 1`)
    ).toEqual([
      `CREATE TABLE a (\n  x TEXT DEFAULT 'one; two', \n  "y;z" TEXT DEFAULT 'it''s; here'\n)`,
      "INSERT INTO a (x) VALUES ('-- no comment')",
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN\n  UPDATE a SET x = 'b; c';\n  DELETE FROM a WHERE x = 'd';\nEND",
      "SELECT 1",
    ]);
    expect(statementsOf("  \n-- only a comment\n")).toEqual([]);
  });

  test("each migration of this repository, statement by statement, makes the same database as the file does", () => {
    const SCHEMA = "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name";
    const whole = new Database(":memory:");
    const cut = new Database(":memory:");
    for (const name of files) {
      const file = readFileSync(join(MIGRATIONS, name), "utf8");
      whole.exec(file);
      for (const statement of statementsOf(file)) cut.run(statement);
    }
    expect(files[0]).toBe("0001_erga.sql");
    expect(cut.query(SCHEMA).all()).toEqual(whole.query(SCHEMA).all());
  });

  test("the deployer applies a migration that the database does not have, through its binding, and records it", async () => {
    const { d1, sql, hub, once } = await instance();
    const raw = hub.state.releases.get(SHA2) as Uint8Array;
    const bundle = JSON.parse(new TextDecoder().decode(raw));
    bundle.index.migrations.push("0002_test_pending.sql");
    bundle.files["migrations/0002_test_pending.sql"] = btoa("CREATE TABLE pending_test (id TEXT PRIMARY KEY);");
    hub.state.releases.set(SHA2, new TextEncoder().encode(JSON.stringify(bundle)));
    expect(await once()).toContain("Its deploy is done.");
    const [job] = await run(readJobs(sql));
    expect(await logOf(sql, job.id)).toContain(
      "Set up the database's tables: done, applied 0002_test_pending.sql; restore point: version "
    );
    expect((await d1.prepare("SELECT name FROM sqlite_master WHERE name = 'pending_test'").all()).results).toHaveLength(1);
    expect((await d1.prepare("SELECT name FROM d1_migrations WHERE name = '0002_test_pending.sql'").all()).results).toHaveLength(1);
  }, 30_000);

  // Pete's (2026-12-11): as a release rolled out, a page of the new release named chunk-76kp15ar.js, and the old version,
  // still answering, had none. The deploy puts the editor's files in the database before the Worker that names them,
  // and the version that answers serves them from there (worker/release-files.ts).
  test("before the Worker that names them, the deployer puts the editor's files in the database, through its binding", async () => {
    const { d1, once } = await instance();
    expect(await once()).toContain("Its deploy is done.");
    const kept = (await d1.prepare("SELECT path, body FROM release_files").all()).results as { path: string; body: string }[];
    expect(kept.length).toBeGreaterThan(0);
    for (const { path } of kept) expect(path).toMatch(/^\/_erga\/(?!shared\/)/);
  }, 30_000);
});
