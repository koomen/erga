// Oracle law of the deployer's look, what it reads and what it writes (deploy/deployer/look.ts, `look`): against a
// pretend GitHub (refs, the commits' feed, the registry), one look writes on the instance the branch's head, its last
// commits with their releases and tags, and the newest release tag; it asks the registry about a commit only when the
// last look did not know it (the head, and in releases mode the newest tag's commit, again while they have none);
// an error keeps what the last look wrote, with the error; an admin's ask runs one time, only for a commit the look
// saw, and waits while a job runs; and auto-deploy deploys only what its mode names, once it has a release.
// Imported by `deploy-instance-look.oracle.test.ts`.

import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Arbitrary, Clock, Duration, Effect, Schema } from "effect";
import { DeployError, type Fetch } from "../../../deploy/deployer/http.ts";
import { NoTable, type Sql, writeSpec } from "../../../deploy/deployer/instance.ts";
import { look } from "../../../deploy/deployer/look.ts";
import { RELEASE_TYPE } from "../../../deploy/deployer/source.ts";
import type { Spec } from "../../../deploy/deployer/spec.ts";
import { defineOracle, differs, pass } from "../index.ts";

const MIGRATION_SQL = readFileSync(new URL("../../../server/migrations/0001_erga.sql", import.meta.url), "utf8");
const S = ["0", "1", "2", "3", "4", "5"].map((d) => d.repeat(40));
const [S0, S1, S2, S3, , S5] = S as [string, string, string, string, string, string];
const short = (sha: string) => sha.slice(0, 12);
const AT = `main on github.com/example/erga is at ${short(S0)}`;

const SPEC: Spec = {
  repo: "github.com/example/erga",
  branch: "main",
  target: {
    kind: "cloudflare",
    account: "0123456789abcdef0123456789abcdef",
    worker: "erga-next",
    database: "erga-next",
    app: { kind: "domain", zoneName: "example.com", hostname: "next.example.com" },
    pages: { kind: "zone", zoneName: "example-pages.com", domain: "example-pages.com" },
  },
  settings: {},
  secrets: [],
};

const Rel = Schema.Literals(["none", "released", "refused"]);
type Rel = typeof Rel.Type;

const Plan = Schema.Struct({
  instance: Schema.Literals(["spec", "no-spec", "no-tables"]),
  mine: Schema.Boolean,
  refs: Schema.Literals(["ok", "no-branch"]),
  /** The last look's row: none; one that saw this head (s0, s1, s2); one from before it (s1, s2, s3). */
  row: Schema.Literals(["none", "same", "older"]),
  was: Schema.Struct({ s0: Rel, s1: Rel, s2: Rel, s3: Rel }),
  /** GitHub's feed: up to the head (s0, s1, s2), behind it (s1, s2, s3), or one Erga can't read. */
  feed: Schema.Literals(["ahead", "behind", "bad"]),
  registry: Schema.Struct({ s0: Rel, s1: Rel, s2: Rel, s3: Rel, s4: Rel }),
  /** The one commit whose registry read fails, or none. */
  broken: Schema.Literals(["none", "s0", "s1", "s4"]),
  /** The commit of the newest release tag v1.2.0 (with v1.1.0 on s3), or no tags at all. */
  tag: Schema.Literals(["none", "s0", "s2", "s4"]),
  /** What the last look wrote of the newest tag: nothing, this tag's commit (with its release), another one. */
  latestWas: Schema.Literals(["none", "same-none", "same-released", "same-refused", "other"]),
  mode: Schema.Literals(["off", "releases", "commits"]),
  ask: Schema.Literals(["none", "s1", "s4", "s5"]),
  running: Schema.Boolean,
});
type Plan = typeof Plan.Type;

type Why = "unlisted" | "no-release" | "not-release" | "no-bundle" | "other";
interface Outcome {
  line: string;
  atFirst: boolean;
  feedRead: boolean;
  /** The registry's reads of each commit's release (null: a read failed, and the others' order is the race's). */
  asked: Record<string, number> | null;
  row: {
    head: string | null;
    commits: (readonly [string, string, string | null])[];
    latest: readonly [string, string, string] | null;
    error: boolean;
    ask: boolean;
  } | null;
  jobs: (readonly [command: string, source: string, sha: string | null, why: Why])[];
}

const key = (sha: string) => `s${S.indexOf(sha)}` as "s0";

/** The plan as the world can hold it: an instance with no row has no ask and auto-deploy off; no tag, no same tag. */
const norm = (p: Plan): Plan => ({
  ...p,
  ask: p.row == "none" ? "none" : p.ask,
  mode: p.row == "none" ? "off" : p.mode,
  latestWas: p.row == "none" || (p.tag == "none" && p.latestWas.startsWith("same")) ? "none" : p.latestWas,
});

const priorOf = (p: Plan) => {
  const shas = p.row == "same" ? [S0, S1, S2] : p.row == "older" ? [S1, S2, S3] : [];
  const tagSha = p.tag == "none" ? null : S[Number(p.tag[1])]!;
  return {
    head: p.row == "same" ? S0 : p.row == "older" ? S1 : null,
    commits: shas.map((sha) => ({ sha, title: "c", at: 1, release: p.was[key(sha) as "s0"] })),
    latest:
      p.latestWas == "none"
        ? null
        : p.latestWas == "other"
          ? { tag: "v0.9.0", sha: S5, release: "released" as Rel }
          : { tag: "v1.2.0", sha: tagSha!, release: p.latestWas.slice(5) as Rel },
  };
};

const whyOf = (p: Plan, sha: string): Why =>
  p.broken != "none" && S[Number(p.broken[1])] == sha
    ? "other"
    : ({ none: "no-release", refused: "not-release", released: "no-bundle" } as const)[p.registry[key(sha) as "s0"]];

const model = (raw: Plan): Outcome => {
  const p = norm(raw);
  if (p.instance == "no-tables") return { line: "no-tables", atFirst: false, feedRead: false, asked: {}, row: null, jobs: [] };
  const prior = priorOf(p);
  const priorRow =
    p.row == "none" ? null : { head: prior.head, commits: prior.commits, latest: prior.latest, error: false, ask: p.ask != "none" };
  const show = (
    r: { head: string | null; commits: typeof prior.commits; latest: typeof prior.latest; error: boolean; ask: boolean },
    tags = new Map<string, string>()
  ) => ({
    head: r.head && short(r.head),
    commits: r.commits.map((c) => [short(c.sha), c.release, tags.get(c.sha) ?? null] as const),
    latest: r.latest && ([r.latest.tag, short(r.latest.sha), r.latest.release] as const),
    error: r.error,
    ask: r.ask,
  });
  const priorShown = priorRow && show({ ...priorRow, commits: priorRow.commits.map((c) => ({ ...c })) }, new Map());
  const asked: Record<string, number> = {};
  const ask = (sha: string) => void (asked[key(sha)] = (asked[key(sha)] ?? 0) + 1);
  const fail = (known: { head: string | null }, feedRead: boolean): Outcome => ({
    line: "error",
    atFirst: false,
    feedRead,
    asked: Object.keys(asked).some((k) => k == p.broken) ? null : asked,
    row: {
      ...(priorShown ?? show({ head: null, commits: [], latest: null, error: false, ask: false })),
      head: known.head && short(known.head),
      error: true,
    },
    jobs: [],
  });
  if (p.instance == "no-spec") return { line: "no-spec", atFirst: false, feedRead: false, asked: {}, row: priorShown, jobs: [] };
  if (!p.mine) return { ...fail({ head: prior.head }, false), line: "not-mine" };
  if (p.refs == "no-branch") return fail({ head: prior.head }, false);

  // The commits: the last look's, unless its first is not the head; then the feed's, if it is up to the head.
  let list = prior.commits.map((c) => ({ sha: c.sha, title: c.title, release: c.release as Rel | null }));
  const feedRead = list[0]?.sha != S0;
  if (feedRead) {
    if (p.feed == "bad") return fail({ head: S0 }, true);
    if (p.feed == "ahead") list = [S0, S1, S2].map((sha) => ({ sha, title: "t", release: null }));
  }
  const was = new Map(prior.commits.map((c) => [c.sha, c.release]));
  const tagSha = p.tag == "none" ? null : S[Number(p.tag[1])]!;
  const broke = (sha: string) => p.broken != "none" && S[Number(p.broken[1])] == sha;
  let failed = false;
  const lookUp = (sha: string): Rel => {
    ask(sha);
    if (broke(sha)) failed = true;
    return p.registry[key(sha) as "s0"];
  };
  const commits = list.map((c) => {
    const known = was.get(c.sha);
    const again = c.sha == S0 || (p.mode == "releases" && c.sha == tagSha);
    return { sha: c.sha, title: c.title, at: 1, release: known == null || (known == "none" && again) ? lookUp(c.sha) : known };
  });
  const headRel = commits.find((c) => c.sha == S0)?.release ?? lookUp(S0);
  let latest: { tag: string; sha: string; release: Rel } | null = null;
  if (tagSha) {
    const listed = commits.find((c) => c.sha == tagSha)?.release;
    const before = prior.latest?.sha == tagSha ? prior.latest.release : null;
    latest = { tag: "v1.2.0", sha: tagSha, release: listed ?? (before && before != "none" ? before : lookUp(tagSha)) };
  }
  if (failed) return fail({ head: S0 }, feedRead);

  const tags = new Map<string, string>(
    tagSha
      ? [
          [S3, "v1.1.0"],
          [tagSha, "v1.2.0"],
        ]
      : []
  );
  const row = { head: S0, commits, latest, error: false, ask: p.ask != "none" };
  const out = (line: string, jobs: Outcome["jobs"] = [], askLeft = row.ask): Outcome => ({
    line,
    atFirst: true,
    feedRead,
    asked,
    row: show({ ...row, ask: askLeft }, tags),
    jobs,
  });
  if (p.ask != "none") {
    if (p.running) return out("ask-waits");
    const sha = S[Number(p.ask[1])]!;
    if (!commits.some((c) => c.sha == sha) && latest?.sha != sha)
      return out("ask-failed", [[`deploy ${short(sha)}`, "app, by ada", sha, "unlisted"]], false);
    ask(sha);
    return out("ask-failed", [[`deploy ${short(sha)}`, "app, by ada", sha, whyOf(p, sha)]], false);
  }
  if (p.mode == "off") return out("off");
  const target = p.mode == "commits" ? { sha: S0, tag: null as string | null, release: headRel } : latest;
  if (!target) return out("no-tag");
  if (p.running) return out("job-waits");
  const named = target.tag ? ` ${target.tag}` : "";
  if (target.release == "none") return out(`no-release${named}`);
  if (target.release == "refused") return out(`not-release${named}`);
  ask(target.sha);
  const command = target.tag ? `deploy ${target.tag} (${short(target.sha)})` : `deploy ${target.sha}`;
  return out("auto-failed", [[command, "auto-deploy", target.sha, whyOf(p, target.sha)]]);
};

const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;

function makeClock(start = 1_800_000_000_000) {
  let now = start;
  const nanos = () => BigInt(now) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (d) => Effect.sync(() => void (now += Duration.toMillis(d))),
  };
  return { clock, now: () => now };
}

const LINES: [RegExp, string][] = [
  [/^The instance has no spec: nothing to look at\.$/, "no-spec"],
  [/^The instance's database has no tables for its deploys yet/, "no-tables"],
  [/the ask of ada waits\.$/, "ask-waits"],
  [/\. The deploy that ada asked for failed: /, "ask-failed"],
  [/\. Auto-deploy is off\.$/, "off"],
  [/\. The repository has no release tag \(vX\.Y\.Z\) yet: nothing to deploy\.$/, "no-tag"],
  [/\. A job runs on the instance \(deploy older\): the look waits\.$/, "job-waits"],
  [/\. GitHub has no release of v1\.2\.0 yet: the look waits\.$/, "no-release v1.2.0"],
  [/\. GitHub has no release of it yet: the look waits\.$/, "no-release"],
  [/\. What GitHub's registry has for v1\.2\.0 is not a release: it is not deployed\.$/, "not-release v1.2.0"],
  [/\. What GitHub's registry has for it is not a release: it is not deployed\.$/, "not-release"],
  [/^The instance's spec names another instance than the one that this deployer is for\.$/, "not-mine"],
  [/\. Its deploy failed: /, "auto-failed"],
];
const WHYS: [RegExp, Why][] = [
  [/is not one of the last commits of main on github\.com\/example\/erga, or its newest release/, "unlisted"],
  [/^GitHub's registry has no release of [0-9a-f]{12}\.$/, "no-release"],
  [/ is not a release: one bundle of at most/, "not-release"],
  [/, but not its bundle \(sha256:/, "no-bundle"],
];

defineOracle({
  id: "deploy-look-reads",
  owns: ["deploy/deployer/look.ts"],
  law: {
    id: "deploy-look-reads-and-writes",
    statement:
      "One look writes the branch's head, its last commits (the feed's when it reaches the head, else the last look's) with their releases and tags, and the newest release tag; it asks the registry about a commit only when the last look did not know its release, or it is the head or (releases mode) the newest tag's commit with none yet; an error keeps the last look's commits with the error; an ask waits while a job runs and else runs one time, only for a commit the look saw; auto-deploy deploys only its mode's target, and only once it has a release.",
    authority: "deploy/deployer/look.ts, deploy/deployer/control.ts, deploy/deployer/tags.ts",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [7, 8, 9],
    runs: 60,
    fixed: (
      [
        ["first-look-releases-tag", { row: "none", feed: "ahead", tag: "s2" }],
        ["same-head-retries-head", { row: "same", was: { s0: "none", s1: "none", s2: "released", s3: "none" } }],
        ["older-row-feed-behind", { row: "older", feed: "behind" }],
        ["feed-bad", { row: "older", feed: "bad" }],
        ["not-mine", { mine: false }],
        ["no-branch", { refs: "no-branch" }],
        ["no-spec", { instance: "no-spec" }],
        ["no-tables", { instance: "no-tables" }],
        ["registry-broken", { row: "older", broken: "s1" }],
        ["ask-listed", { ask: "s1" }],
        ["ask-tag", { ask: "s4", tag: "s4" }],
        ["ask-unknown", { ask: "s5" }],
        ["ask-waits", { ask: "s1", running: true }],
        ["auto-commits-released", { mode: "commits", registry: { s0: "released", s1: "none", s2: "none", s3: "none", s4: "none" } }],
        [
          "auto-commits-refused",
          { mode: "commits", row: "older", registry: { s0: "refused", s1: "none", s2: "none", s3: "none", s4: "none" } },
        ],
        ["auto-commits-none", { mode: "commits", row: "older" }],
        ["auto-commits-release-gone", { mode: "commits" }],
        ["auto-releases-no-tag", { mode: "releases" }],
        [
          "auto-releases-tag-unreleased",
          { mode: "releases", tag: "s4", registry: { s0: "none", s1: "none", s2: "none", s3: "none", s4: "none" } },
        ],
        ["auto-releases-tag-kept", { mode: "releases", tag: "s4", latestWas: "same-released" }],
        ["auto-releases-tag-none-again", { mode: "releases", tag: "s2", row: "same", latestWas: "same-none" }],
        ["auto-waits-for-job", { mode: "commits", running: true }],
        ["auto-off", { mode: "off" }],
        ["latest-other", { tag: "s4", latestWas: "other" }],
      ] as [string, Partial<Plan>][]
    ).map(([name, over]) => ({
      name,
      enters: [] as string[],
      history: {
        instance: "spec",
        mine: true,
        refs: "ok",
        row: "same",
        was: { s0: "released", s1: "released", s2: "none", s3: "refused" },
        feed: "ahead",
        registry: { s0: "none", s1: "released", s2: "refused", s3: "none", s4: "released" },
        broken: "none",
        tag: "none",
        latestWas: "none",
        mode: "off",
        ask: "none",
        running: false,
        ...over,
      } as Plan,
    })),
  },
  model,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (raw, observe) => {
        const p = norm(raw);
        const db = new Database(":memory:");
        if (p.instance != "no-tables") db.exec(MIGRATION_SQL);
        const sql: Sql = (query, params) =>
          Effect.try({
            try: () =>
              db
                .query(query)
                .all(...(params as (string | number | null)[]))
                .map((r) => String(Object.values(r as object)[0] ?? "")),
            catch: (e) => (/no such table/i.test(String(e)) ? new NoTable() : new DeployError({ message: String(e) })),
          });
        const { clock, now } = makeClock();
        try {
          const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.provideService(e, Clock.Clock, clock));
          if (p.instance == "spec") await run(writeSpec(sql, SPEC));
          const prior = priorOf(p);
          if (p.row != "none" && p.instance != "no-tables") {
            const askSha = p.ask == "none" ? null : S[Number(p.ask[1])]!;
            db.run(
              "INSERT INTO deploy_control (id, auto, auto_mode, looked, head, commits, latest_release, ask, ask_by, ask_at) VALUES (1, ?, ?, 1, ?, ?, ?, ?, ?, ?)",
              [
                p.mode == "off" ? 0 : 1,
                p.mode == "off" ? "commits" : p.mode,
                prior.head,
                JSON.stringify(prior.commits),
                prior.latest ? JSON.stringify(prior.latest) : null,
                askSha ? `deploy ${askSha}` : null,
                askSha ? "ada" : null,
                askSha ? 1 : null,
              ]
            );
          }
          if (p.running && p.instance != "no-tables")
            db.run(
              "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state, log) VALUES ('deploy', 'deploy older', 'auto-deploy', NULL, ?, ?, 'running', '')",
              [now() - 1000, now() - 1000]
            );
          const tagSha = p.tag == "none" ? null : S[Number(p.tag[1])]!;
          const refs = [
            ...(p.refs == "ok" ? [`${S0} refs/heads/main\n`] : [`${S1} refs/heads/other\n`]),
            ...(tagSha ? [`${S3} refs/tags/v1.1.0\n`, `${tagSha} refs/tags/v1.2.0\n`] : []),
          ];
          const entries = p.feed == "behind" ? [S1, S2, S3] : [S0, S1, S2];
          const feed =
            p.feed == "bad"
              ? "<feed><entry><id>Commit/abc</id><title>t</title></entry></feed>"
              : `<feed>${entries.map((sha) => `<entry><id>tag:github.com,2008:Grit::Commit/${sha}</id><title>t</title><updated>2026-12-01T00:00:00Z</updated></entry>`).join("")}</feed>`;
          let feedRead = false;
          const asked: Record<string, number> = {};
          const fetch: Fetch = async (input) => {
            const url = String(input);
            if (url.includes("/info/refs")) return new Response(`${pkt("# service=git-upload-pack\n")}0000${refs.map(pkt).join("")}0000`);
            if (url.endsWith("/commits/main.atom")) {
              feedRead = true;
              return new Response(feed);
            }
            if (url.includes("/token?")) return Response.json({ token: "t" });
            const m = /\/manifests\/([0-9a-f]{40})$/.exec(url);
            if (m) {
              const sha = m[1]!;
              asked[key(sha)] = (asked[key(sha)] ?? 0) + 1;
              if (p.broken != "none" && S[Number(p.broken[1])] == sha) return new Response("down", { status: 500 });
              const rel = sha == S5 ? "none" : p.registry[key(sha) as "s0"];
              if (rel == "none") return new Response("not found", { status: 404 });
              if (rel == "refused") return Response.json({ layers: [] });
              return Response.json({ layers: [{ mediaType: RELEASE_TYPE, digest: `sha256:${"e".repeat(64)}`, size: 10 }] });
            }
            return new Response("not found", { status: 404 });
          };
          const said = await run(look({ sql, fetch, cloud: {}, mine: () => p.mine }));
          const line = LINES.find(([re]) => re.test(said))?.[1] ?? "error";
          const control =
            p.instance == "no-tables"
              ? null
              : (db.query("SELECT head, commits, latest_release, error, ask FROM deploy_control WHERE id = 1").get() as {
                  head: string | null;
                  commits: string;
                  latest_release: string | null;
                  error: string | null;
                  ask: string | null;
                } | null);
          const jobs =
            p.instance == "no-tables"
              ? []
              : (db.query("SELECT command, source, sha, state FROM deploy_jobs WHERE command != 'deploy older' ORDER BY id").all() as {
                  command: string;
                  source: string;
                  sha: string | null;
                  state: string;
                }[]);
          const latest = control?.latest_release
            ? (JSON.parse(control.latest_release) as { tag: string; sha: string; release: string })
            : null;
          observe("outcome", {
            line,
            atFirst: said.startsWith(`${AT}.`) || said.startsWith(`${AT}:`),
            feedRead,
            asked: line == "error" && p.broken != "none" && asked[p.broken] ? null : asked,
            row: control && {
              head: control.head && short(control.head),
              commits: (JSON.parse(control.commits || "[]") as { sha: string; release: string; tag?: string }[]).map(
                (c) => [short(c.sha), c.release, c.tag ?? null] as const
              ),
              latest: latest && ([latest.tag, short(latest.sha), latest.release] as const),
              error: control.error != null,
              ask: control.ask != null,
            },
            jobs: jobs.map((j) => {
              const why = j.state.startsWith("failed: ") ? j.state.slice(8) : "";
              return [j.command, j.source, j.sha, WHYS.find(([re]) => re.test(why))?.[1] ?? "other"] as const;
            }),
          } satisfies Outcome);
        } finally {
          db.close();
        }
      },
    },
  ],
  check: (_p, trace, expected) =>
    differs("deploy-look-reads-and-writes", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
});
