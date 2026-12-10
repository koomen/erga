// Oracles for shared deployer status, release runs, analytics, assets, bridge install, feedback context, and logo:
//   - shared/deployer.ts
//   - shared/release-run.ts
//   - shared/analytics.ts
//   - shared/assets.ts
//   - shared/bridge-install.ts
//   - shared/feedback-context.ts
//   - shared/logo/logo.ts

import { Arbitrary, Schema } from "effect";
import { ACTIVE_DAYS, compact, isSpan, LIST_PAGE, personRow, SPANS } from "../../../shared/analytics.ts";
import {
  ASSET_PREFIX,
  LIBRARIES,
  namedBy,
  SHARED_BUILDS,
  SHARED_PREFIX,
  sharedBuildOf,
  stemOf,
  type AssetManifest,
} from "../../../shared/assets.ts";
import {
  BRIDGE_BUNDLE,
  BRIDGE_LATEST,
  BRIDGE_RELEASE_TAG,
  bridgeAssetUrl,
  bridgeInstallUrl,
  bridgeReleaseBase,
  installerScript,
  launcherScript,
} from "../../../shared/bridge-install.ts";
import {
  autoText,
  AWAY,
  blocked,
  deployerOf,
  deploys,
  NO_TOKEN,
  noDeployer,
  status,
  tokenText,
  type AutoMode,
  type DeployerAt,
} from "../../../shared/deployer.ts";
import {
  CONTEXT_LINES,
  CONTEXT_MAX,
  KEYS_KEPT,
  lookSteps,
  pressedWith,
  sourceNear,
  type Pressed,
} from "../../../shared/feedback-context.ts";
import { FAVICON, FAVICON_LINK, MARK, WORDMARK } from "../../../shared/logo/logo.ts";
import {
  ASKED,
  askAgain,
  checksApi,
  checksUrl,
  githubRepo,
  RELEASE_FAILED,
  RELEASE_JOBS,
  releaseCell,
  releaseFailed,
  releaseSays,
  runOf,
  runSays,
} from "../../../shared/release-run.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 1: Deployer State & Release Run Views (`shared/deployer.ts`, `shared/release-run.ts`)
// ============================================================================

const DeployerModeSchema = Schema.Struct({
  at: Schema.Literals(["none", "waits", "away", "silent", "ready"]),
  mode: Schema.Literals(["off", "releases", "commits"]),
});
type DeployerMode = typeof DeployerModeSchema.Type;

function modelDeploys(at: DeployerAt): boolean {
  return at === "ready" || at === "silent";
}

function modelBlocked(at: DeployerAt, host: string): string | null {
  if (at === "none") return `No cloud deployer for ${host}. Deploy from a machine with bun erga deploy ${host}.`;
  if (at === "waits") return "Deployer has no token. Add one on /admin/deploy.";
  if (at === "away") return AWAY;
  return null;
}

defineOracle({
  id: "shared.deployer-and-release-run",
  owns: ["shared/deployer.ts", "shared/release-run.ts"],
  law: {
    id: "SHARED.DEPLOYER_STATUS_AND_RELEASE_RUNS",
    statement:
      "deployerOf maps (looked, says) to none/waits/away/silent/ready with code metadata; deploys/blocked/autoText/tokenText/status produce consistent deployer UI wording; runOf/runSays/releaseSays/releaseCell/askAgain classify GitHub release workflow states and polling intervals accurately.",
    authority: "shared/deployer.ts & shared/release-run.ts",
  },
  arbitrary: Arbitrary.schema(DeployerModeSchema),
  histories: {
    fixedSeeds: [0],
    runs: 15,
    fixed: [
      { name: "ready-releases", enters: ["deploys-on"], history: { at: "ready", mode: "releases" } },
      { name: "waits-commits", enters: ["deploys-off"], history: { at: "waits", mode: "commits" } },
    ],
  },
  states: ["deploys-on", "deploys-off"],
  reached(c: DeployerMode) {
    return new Set([modelDeploys(c.at) ? "deploys-on" : "deploys-off"]);
  },
  model(c: DeployerMode) {
    const each = c.mode === "releases" ? "tagged releases (vX.Y.Z) of the repository" : "every commit on main";
    const dep = modelDeploys(c.at);
    const expectedAuto = dep
      ? c.mode === "off"
        ? "Manual only."
        : `Deploys ${each}.`
      : c.mode === "off"
        ? `${c.at === "waits" ? "Add a token below." : "Deployer offline."} Manual only.`
        : c.at === "waits"
          ? `Add a token below. Will deploy ${each}.`
          : `Deployer offline. Will deploy ${each} when back.`;
    const expectedToken =
      c.at !== "ready" && c.at !== "waits"
        ? ""
        : c.mode === "off"
          ? "Auto-deploy is off."
          : c.at === "waits"
            ? `Once set, auto-deploys ${each}.`
            : `Auto-deploys ${each}.`;
    return {
      deploysOut: dep,
      blockedOut: modelBlocked(c.at, "app.example.com"),
      autoOut: expectedAuto,
      tokenOut: expectedToken,
      deployerCases: {
        noTokenConst: "No token set.",
        noDeployerMsg: "No cloud deployer for app.example.com. Deploy from a machine with bun erga deploy app.example.com.",
        ofNone: { at: "none" },
        ofNoSaysLooked: { at: "ready", head: null },
        ofSilent: { at: "silent", why: "timeout" },
        ofAwayErr: { at: "away" },
        ofWaits: { at: "waits", code: { version: "v1.0", renewed: null } },
        ofReady: { at: "ready", head: "abc", code: { version: "v1.0", renewed: null } },
        ofAwayReady: { at: "away", code: { version: "v1.0", renewed: null } },
        statusNoCodeCount: 2,
        statusNoCodeSilentText: "No response: 502",
        statusNoCodeNeverBad: true,
        statusMatchesServer: "v1.2.3 (matches server)",
        statusMismatchServer: "v1.2.3 (server runs v1.2.0)",
        statusUnknownServer: "v1.2.3 (server runs unknown)",
        statusNeverRenewed: "Never (installed manually)",
        statusRenewedFailedBad: true,
        statusRenewedSameVer: true,
        statusRenewedDiffVer: true,
      },
      releaseCases: {
        constsOk: true,
        failedBoundaryFalse: false,
        failedOverHourTrue: true,
        failedHasReleaseFalse: false,
        ghRepoOk: "acme/erga",
        ghRepoOtherNull: null,
        checksUrlOut: "https://github.com/acme/erga/commit/abc123/checks",
        checksApiOut: "https://api.github.com/repos/acme/erga/commits/abc123/check-runs?per_page=100",
        runInvalidNull: null,
        runBadItemNull: null,
        runNone: { at: "none" },
        runFailedBuild: { at: "failed", job: "build", url: "https://github.com/acme/erga/actions/runs/1/job/9" },
        runPassed: { at: "passed", url: "https://github.com/acme/erga/actions/runs/1" },
        runPublishSkippedFails: { at: "failed", job: "publish", url: "https://github.com/acme/erga/actions/runs/1/job/2" },
        runRunning: { at: "running", since: Date.parse("2026-01-01T00:00:00Z"), url: "https://github.com/acme/erga/actions/runs/1" },
        saysRunningSec: "release running",
        saysRunningMin: "release running 5m",
        saysRunningHr: "release running 2h",
        saysFailed: "release failed: build",
        saysPassed: "released",
        saysNone: "no release",
        relSaysYoung: "no release yet",
        relSaysOldBad: true,
        cellLinkHasAttrs: true,
        cellSpanNoAsk: true,
        askRunning1m: 60_000,
        askYoungNone1m: 60_000,
        askOldNone10m: 600_000,
        askFailed10m: 600_000,
        askNull10m: 600_000,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: DeployerMode, observe) {
        const now = Date.UTC(2026, 0, 2, 12, 0, 0);
        const stSilent = status({ at: "silent", why: "502" }, { looked: null, error: null, runs: null, now });
        const stMatch = status(
          { at: "ready", head: "a", code: { version: "v1.2.3", renewed: null } },
          { looked: now - 10_000, error: null, runs: "v1.2.3", now }
        );
        const stMismatch = status(
          { at: "ready", head: "a", code: { version: "v1.2.3", renewed: { at: now - 5_000, version: "v1.2.4", why: "403" } } },
          { looked: now - 10_000, error: "err", runs: "v1.2.0", now }
        );
        const stSameRenew = status(
          { at: "ready", head: "a", code: { version: "v1.2.3", renewed: { at: now - 5_000, version: "v1.2.3", why: null } } },
          { looked: now - 10_000, error: null, runs: null, now }
        );
        const stDiffRenew = status(
          { at: "ready", head: "a", code: { version: "v1.2.3", renewed: { at: now - 5_000, version: "v1.2.2", why: null } } },
          { looked: now - 10_000, error: null, runs: "v1.2.3", now }
        );

        const baseUrl = "https://github.com/acme/erga/actions/runs/1";
        const cellLink = releaseCell(
          { text: "release running", tip: "tip <1>", spin: true, bad: true, href: `${baseUrl}` },
          { repo: "acme/erga", sha: "abc", at: 100 }
        );
        const cellSpan = releaseCell({ text: "no release yet", tip: "tip" });

        observe("depRel", {
          deploysOut: deploys(c.at),
          blockedOut: blocked(c.at, "app.example.com"),
          autoOut: autoText(c.at, c.mode as AutoMode, "main"),
          tokenOut: tokenText(c.at, c.mode as AutoMode, "main"),
          deployerCases: {
            noTokenConst: NO_TOKEN,
            noDeployerMsg: noDeployer("app.example.com"),
            ofNone: deployerOf(false, null),
            ofNoSaysLooked: deployerOf(true, null),
            ofSilent: deployerOf(true, { ok: false, why: "timeout" }),
            ofAwayErr: deployerOf(false, { ok: false, why: "timeout" }),
            ofWaits: deployerOf(true, { ok: true, ready: false, head: null, version: "v1.0", renewed: null }),
            ofReady: deployerOf(true, { ok: true, ready: true, head: "abc", version: "v1.0", renewed: null }),
            ofAwayReady: deployerOf(false, { ok: true, ready: true, head: "abc", version: "v1.0", renewed: null }),
            statusNoCodeCount: stSilent.length,
            statusNoCodeSilentText: stSilent[0].text,
            statusNoCodeNeverBad: stSilent[1].text === "Never" && stSilent[1].bad === true,
            statusMatchesServer: stMatch[2].text,
            statusMismatchServer: stMismatch[2].text,
            statusUnknownServer: stSameRenew[2].text,
            statusNeverRenewed: stMatch[3].text,
            statusRenewedFailedBad: stMismatch[3].bad === true && stMismatch[3].text.includes("v1.2.4 failed: 403"),
            statusRenewedSameVer: stSameRenew[3].text.includes("(v1.2.3)") && !stSameRenew[3].bad,
            statusRenewedDiffVer: stDiffRenew[3].text.includes("(requested v1.2.2; now on v1.2.3)"),
          },
          releaseCases: {
            constsOk: RELEASE_JOBS.join(",") === "build,publish" && ASKED === 5 && RELEASE_FAILED.includes("build failed"),
            failedBoundaryFalse: releaseFailed({ release: "none", at: now - 60 * 60_000 }, now),
            failedOverHourTrue: releaseFailed({ release: "none", at: now - 60 * 60_000 - 1 }, now),
            failedHasReleaseFalse: releaseFailed({ release: "v1", at: 0 }, now),
            ghRepoOk: githubRepo("github.com/acme/erga"),
            ghRepoOtherNull: githubRepo("gitlab.example.com/acme/erga"),
            checksUrlOut: checksUrl("acme/erga", "abc123"),
            checksApiOut: checksApi("acme/erga", "abc123"),
            runInvalidNull: runOf({}),
            runBadItemNull: runOf({ check_runs: [{ name: 123 }] }),
            runNone: runOf({ check_runs: [{ name: "lint", status: "completed", conclusion: "success" }] }),
            runFailedBuild: runOf({
              check_runs: [{ name: "build", status: "completed", conclusion: "failure", html_url: `${baseUrl}/job/9` }],
            }),
            runPassed: runOf({
              check_runs: [
                { name: "build", status: "completed", conclusion: "success", html_url: `${baseUrl}/job/1` },
                { name: "publish", status: "completed", conclusion: "success", html_url: `${baseUrl}/job/2` },
              ],
            }),
            runPublishSkippedFails: runOf({
              check_runs: [
                { name: "build", status: "completed", conclusion: "success", html_url: `${baseUrl}/job/1` },
                { name: "publish", status: "completed", conclusion: "skipped", html_url: `${baseUrl}/job/2` },
              ],
            }),
            runRunning: runOf({
              check_runs: [
                {
                  name: "build",
                  status: "in_progress",
                  started_at: "2026-01-01T00:00:00Z",
                  html_url: `${baseUrl}/job/1`,
                },
              ],
            }),
            saysRunningSec: runSays({ at: "running", since: now - 30_000, url: baseUrl }, now).text,
            saysRunningMin: runSays({ at: "running", since: now - 5 * 60_000, url: baseUrl }, now).text,
            saysRunningHr: runSays({ at: "running", since: now - 2 * 3600_000, url: baseUrl }, now).text,
            saysFailed: runSays({ at: "failed", job: "build", url: baseUrl }, now).text,
            saysPassed: runSays({ at: "passed", url: baseUrl }, now).text,
            saysNone: runSays({ at: "none" }, now).text,
            relSaysYoung: releaseSays({ at: now - 10_000 }, now).text,
            relSaysOldBad: releaseSays({ at: now - 70 * 60_000 }, now).bad === true,
            cellLinkHasAttrs:
              cellLink.includes('<a class="dep wait bad"') &&
              cellLink.includes('title="tip &lt;1&gt;"') &&
              cellLink.includes('<i class="spin" aria-hidden="true"></i>') &&
              cellLink.includes('data-release="acme/erga"') &&
              cellLink.includes('data-sha="abc"'),
            cellSpanNoAsk: cellSpan.includes('<span class="dep wait">no release yet</span>'),
            askRunning1m: askAgain({ at: "running", since: 0, url: "" }, 999_999_999),
            askYoungNone1m: askAgain({ at: "none" }, 10_000),
            askOldNone10m: askAgain({ at: "none" }, 70 * 60_000),
            askFailed10m: askAgain({ at: "failed", job: "build", url: "" }, 10_000),
            askNull10m: askAgain(null, 10_000),
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.DEPLOYER_STATUS_AND_RELEASE_RUNS", "depRel", obsOf(trace, "depRel"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-wrong-release-failed-threshold",
      law: "SHARED.DEPLOYER_STATUS_AND_RELEASE_RUNS",
      history: "ready-releases",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "depRel"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  releaseCases: {
                    ...((o.value as Record<string, unknown>).releaseCases as Record<string, unknown>),
                    failedOverHourTrue: false,
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Analytics, Assets, Bridge Install, Feedback Context & Logo
//   (`analytics.ts`, `assets.ts`, `bridge-install.ts`, `feedback-context.ts`, `logo/logo.ts`)
// ============================================================================

const OpsCaseSchema = Schema.Struct({
  mac: Schema.Boolean,
  count: Schema.Literals([0, 1, 950, 1200, 2000, 12_300, 4_500_000, 2_000_000_000]),
});
type OpsCase = typeof OpsCaseSchema.Type;

function modelCompact(n: number): string {
  if (n < 1000) return String(n);
  const [d, s] = n < 1e6 ? [1e3, "k"] : n < 1e9 ? [1e6, "M"] : [1e9, "B"];
  const v = n / d;
  return `${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)}${s}`;
}

defineOracle({
  id: "shared.analytics-assets-bridge-feedback-logo",
  owns: ["shared/analytics.ts", "shared/assets.ts", "shared/bridge-install.ts", "shared/feedback-context.ts", "shared/logo/logo.ts"],
  law: {
    id: "SHARED.ANALYTICS_ASSETS_BRIDGE_FEEDBACK_LOGO",
    statement:
      "compact/personRow format analytics counts and escaped rows; sharedBuildOf/stemOf/namedBy resolve hashed/shared asset manifests; bridge{ReleaseBase,InstallUrl,AssetUrl,launcherScript,installerScript} build verified release/install URLs and scripts; pressedWith/lookSteps/sourceNear record keys and caret windows accurately; logo exports valid SVGs.",
    authority: "shared/analytics.ts & shared/assets.ts & shared/bridge-install.ts & shared/feedback-context.ts & shared/logo/logo.ts",
  },
  arbitrary: Arbitrary.schema(OpsCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    fixed: [
      { name: "mac-compact-k", enters: ["mac"], history: { mac: true, count: 1200 } },
      { name: "win-compact-m", enters: ["non-mac"], history: { mac: false, count: 4_500_000 } },
    ],
  },
  states: ["mac", "non-mac"],
  reached(c: OpsCase) {
    return new Set([c.mac ? "mac" : "non-mac"]);
  },
  model(c: OpsCase) {
    return {
      compactVal: modelCompact(c.count),
      analytics: {
        constsOk: true,
        isSpan30: true,
        isSpan15: false,
        activeRowOk: true,
        newestRowNeverSeen: true,
        newestRowSeenSameName: true,
      },
      assets: {
        constsOk: true,
        sharedBuildOk: "a".repeat(64),
        sharedBuildShortNull: null,
        sharedBuildNestedNull: null,
        sharedBuildWrongPrefixNull: null,
        stemJs: "/_erga/main.js",
        stemPlain: "/_erga/plain.css",
        namedBySorted: [
          "/_erga/b.js",
          "/_erga/chunk.js",
          "/_erga/font.woff2",
          "/_erga/frame.js",
          "/_erga/main.js",
          "/_erga/shared/abc/x.png",
          "/bridge/bridge.js",
        ],
      },
      bridge: {
        constsOk: true,
        releaseBase: "https://github.com/acme/erga/releases/download/bridge-latest",
        installGh: "https://github.com/acme/erga/releases/download/bridge-latest/install.sh",
        installLocal: "http://127.0.0.1:4400/bridge/install.sh",
        assetGh: "https://github.com/acme/erga/releases/download/bridge-latest/latest.json",
        assetOrigin: "https://app.example.com/bridge/bridge.js",
        launcherHasRollback: true,
        installerHasPinnedAndSha: true,
      },
      feedback: {
        constsOk: true,
        pressedDedupLen: 1,
        pressedEmptySkipped: true,
        pressedCapped60: 60,
        stepsResult: c.mac
          ? "'type:it'\\''s' Enter Backspace*2 ControlOrMeta+Control+Alt+Shift+k ControlOrMeta+Space"
          : "'type:it'\\''s' Enter Backspace*2 ControlOrMeta+Meta+Alt+Shift+k ControlOrMeta+Space",
        nearNormal: { html: "line1\nline2\nline3", htmlFrom: 1, line: 2, column: 3 },
        nearTruncatedHasEllipsis: true,
      },
      logo: {
        wordmarkOk: true,
        faviconOk: true,
        faviconLinkOk: true,
        markOk: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: OpsCase, observe) {
        const activeRow = personRow(
          {
            login: "ada",
            name: "Ada <L>",
            avatar: "https://avatars.githubusercontent.com/u/1?s=64",
            joined: "2026-01-01T00:00:00Z",
            lastSeen: "2026-01-02T00:00:00Z",
            activeDays: 1,
            views: 2,
            edits: 1,
            tokens: 1500,
          },
          "active"
        );
        const newestNever = personRow(
          { login: "", name: "", joined: "2026-01-01T00:00:00Z", lastSeen: null, activeDays: 0, views: 0, edits: 0, tokens: 0 },
          "newest"
        );
        const newestSame = personRow(
          {
            login: "bob",
            name: "Bob",
            joined: "2026-01-01T00:00:00Z",
            lastSeen: "2026-01-05T00:00:00Z",
            activeDays: 1,
            views: 0,
            edits: 0,
            tokens: 0,
          },
          "newest"
        );

        const manifest: AssetManifest = {
          files: { "main.js": "/_erga/main.js" },
          deps: { "main.js": ["/_erga/chunk.js"] },
          frame: ["/_erga/frame.js"],
          integrity: { "/_erga/b.js": "sha384-x", "/_erga/main.js": "sha384-y" },
          fonts: { css: "@font-face { src: url(/_erga/font.woff2); }", preload: "/_erga/font.woff2" },
          bridge: { file: "/bridge/bridge.js", version: "1", sha256: "a", size: 10 },
          shared: {
            "x.png": { size: 1, type: "image/png", about: "", at: "/_erga/shared/abc/x.png" },
            "y.js": { size: 1, type: "text/javascript", about: "" },
          },
        };

        const kPlain = (key: string): Pressed => ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false });
        let pressed: Pressed[] = [];
        pressed = pressedWith(pressed, kPlain("a"));
        pressed = pressedWith(pressed, { text: "a" }); // deduped!
        const pressedDedupLen = pressed.length;
        const pressedEmptySkipped = pressedWith(pressed, { text: "" }).length === pressed.length;
        let many: Pressed[] = [];
        for (let i = 0; i < 70; i++) many = pressedWith(many, kPlain("x"));

        const stepsInput: Pressed[] = [
          kPlain("i"),
          { text: "t" },
          kPlain("'"),
          kPlain("s"),
          kPlain("Shift"), // hold ignored
          kPlain("Enter"),
          kPlain("Backspace"),
          kPlain("Backspace"),
          { key: "K", metaKey: true, ctrlKey: true, shiftKey: true, altKey: true },
          { key: " ", metaKey: c.mac, ctrlKey: !c.mac, shiftKey: false, altKey: false },
        ];

        const longLine = `${"a".repeat(2500)}MID${"b".repeat(2500)}`;
        const nearLong = sourceNear(longLine, 2501);
        const inst = installerScript("https://app.example.com/");

        observe("ops", {
          compactVal: compact(c.count),
          analytics: {
            constsOk: SPANS.join(",") === "7,30,90" && ACTIVE_DAYS === 7 && LIST_PAGE === 10,
            isSpan30: isSpan(30),
            isSpan15: isSpan(15),
            activeRowOk:
              activeRow.includes('<span class="note">Ada &lt;L&gt;</span>') &&
              activeRow.includes("1 edit") &&
              activeRow.includes("2 views") &&
              activeRow.includes("1.5k tokens") &&
              activeRow.includes("1 day") &&
              activeRow.includes("<img src="),
            newestRowNeverSeen: newestNever.includes("?") && newestNever.includes("Never seen"),
            newestRowSeenSameName: !newestSame.includes('class="note"') && newestSame.includes("Last seen <time"),
          },
          assets: {
            constsOk:
              ASSET_PREFIX === "/_erga/" &&
              SHARED_PREFIX === "/erga/" &&
              SHARED_BUILDS === "/_erga/shared/" &&
              LIBRARIES["room.js"] === "frame.js",
            sharedBuildOk: sharedBuildOf(`/_erga/shared/${"a".repeat(64)}/file.png`),
            sharedBuildShortNull: sharedBuildOf("/_erga/shared/abc/file.png"),
            sharedBuildNestedNull: sharedBuildOf(`/_erga/shared/${"a".repeat(64)}/a/b.png`),
            sharedBuildWrongPrefixNull: sharedBuildOf(`/other/${"a".repeat(64)}/file.png`),
            stemJs: stemOf("/_erga/main-1a2b3c4d.js"),
            stemPlain: stemOf("/_erga/plain.css"),
            namedBySorted: namedBy(manifest).sort(),
          },
          bridge: {
            constsOk:
              BRIDGE_LATEST === "/bridge/latest.json" && BRIDGE_BUNDLE === "/bridge/bridge.js" && BRIDGE_RELEASE_TAG === "bridge-latest",
            releaseBase: bridgeReleaseBase("acme/erga"),
            installGh: bridgeInstallUrl("https://app.example.com", "acme/erga"),
            installLocal: bridgeInstallUrl("http://127.0.0.1:4400///", null),
            assetGh: bridgeAssetUrl("https://github.com/acme/erga/releases/download/bridge-latest/", "latest.json"),
            assetOrigin: bridgeAssetUrl("https://app.example.com/", "bridge.js"),
            launcherHasRollback: launcherScript().includes("PREV") && launcherScript().includes(".healthy"),
            installerHasPinnedAndSha:
              inst.includes('SOURCE="https://app.example.com"') &&
              inst.includes('LATEST_URL="https://app.example.com/bridge/latest.json"') &&
              inst.includes("shasum -a 256"),
          },
          feedback: {
            constsOk: CONTEXT_MAX.html === 4000 && CONTEXT_LINES === 8 && KEYS_KEPT === 60,
            pressedDedupLen,
            pressedEmptySkipped,
            pressedCapped60: many.length,
            stepsResult: lookSteps(stepsInput, c.mac),
            nearNormal: sourceNear("line1\nline2\nline3", 8),
            nearTruncatedHasEllipsis: nearLong.html.startsWith("[...]") && nearLong.html.endsWith("[...]") && nearLong.html.includes("MID"),
          },
          logo: {
            wordmarkOk: WORDMARK.startsWith("<svg ") && WORDMARK.includes('aria-label="Erga"') && WORDMARK.endsWith("</svg>"),
            faviconOk: FAVICON.startsWith("data:image/svg+xml,"),
            faviconLinkOk: FAVICON_LINK === `<link rel="icon" type="image/svg+xml" href="${FAVICON}">`,
            markOk: MARK.includes('class="erga-mark"') && MARK.endsWith("</svg>"),
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.ANALYTICS_ASSETS_BRIDGE_FEEDBACK_LOGO", "ops", obsOf(trace, "ops"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-broken-shared-build-hash",
      law: "SHARED.ANALYTICS_ASSETS_BRIDGE_FEEDBACK_LOGO",
      history: "mac-compact-k",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "ops"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  assets: {
                    ...((o.value as Record<string, unknown>).assets as Record<string, unknown>),
                    sharedBuildShortNull: "abc",
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
