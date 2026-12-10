// Oracle for client/admin/deploy.ts (`client.admin.deploy-page`). It holds the fix of the confirm's poll race.
// Imported by dev/oracles/client/client-admin.oracle.test.ts.

import { Schema } from "effect";
import adminDeploy from "../../../client/admin/deploy.ts";
import { autoText, tokenText } from "../../../shared/deployer.ts";
import { ASKED } from "../../../shared/release-run.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { BASE_NOW, checkEq, el, flush, makeSaveStateEl, mountEnv, saveCardTitles } from "./admin-dom-harness.ts";

// ============================================================================
// Law 2: client/admin/deploy.ts
// ============================================================================

const DeployScenarioSchema = Schema.Literals(["pollingAndReleases", "autoDeployAndConfirm"]);
type DeployScenario = typeof DeployScenarioSchema.Type;

function makeDeployViewHtml(opts: {
  wait?: number;
  autoMode?: "off" | "releases" | "commits";
  deployerAt?: "ready" | "waits";
  branch?: string | null;
  jobId?: string;
  logText?: string;
  commits?: { sha: string; releaseAt?: number; relText?: string }[];
  withConfirm?: boolean;
}): string {
  const mode = opts.autoMode ?? "releases";
  const at = opts.deployerAt ?? "ready";
  const branchAttr = opts.branch === null ? "" : ` data-branch="${opts.branch ?? "main"}"`;
  const autoButtons = (["off", "releases", "commits"] as const)
    .map((m) => `<button type="button" data-auto-mode="${m}" aria-checked="${m == mode}">${m}</button>`)
    .join("");
  const releaseCells = (opts.commits ?? [])
    .map(
      (c) =>
        `<span class="deps"><a data-release="org/app" data-sha="${c.sha}" data-at="${c.releaseAt ?? BASE_NOW - 60_000}">${c.relText ?? "waiting"}</a></span>`
    )
    .join("");
  const logHtml = opts.jobId
    ? `<section class="logs" data-job="${opts.jobId}"><pre class="log">${opts.logText ?? "line1"}</pre></section>`
    : "";
  const confirmHtml =
    opts.withConfirm === false
      ? ""
      : '<div class="confirm" popover><p data-s="ask"></p><p data-s="note"></p><button type="button" data-go>Deploy</button><p class="err"></p></div>';
  return (
    `<ol><li data-deployer="${at}"><p data-auto-desc${branchAttr}>desc</p><div id="auto-deploy">${autoButtons}</div><p class="hint"></p></li></ol>` +
    `<div id="ops"${opts.wait !== undefined ? ` data-wait="${opts.wait}"` : ""}>` +
    `<button type="button" data-deploy data-host="erga.example.com" data-sha="abcdef123456" data-ask="Deploy abcdef1?" data-note="Tracks main">Deploy</button>` +
    `<button type="button" data-rollback data-host="erga.example.com" data-ask="Roll back?" data-note="No branch move">Roll back</button>` +
    `${releaseCells}${logHtml}${confirmHtml}</div>`
  );
}

async function runDeployScenario(scenario: DeployScenario): Promise<string[]> {
  const bad: string[] = [];

  if (scenario == "pollingAndReleases") {
    const viewCalls: { url: string; accept: string }[] = [];
    const ghCalls: { url: string; accept: string }[] = [];
    let viewResp: () => Promise<Response> = async () =>
      new Response(
        JSON.stringify({
          html: makeDeployViewHtml({ wait: 1000, jobId: "j1", logText: "line1\nline2" }),
          status: "<dl><dd>ok</dd></dl>",
          token: '<p data-give="Replace token"><span data-token-does>auto</span></p>',
        }),
        { status: 200 }
      );
    let ghMode: "running" | "failJson" | "none" = "running";
    const env = mountEnv({
      fetch: async (url, init) => {
        const u = String(url);
        const accept = String(((init?.headers ?? {}) as Record<string, string>).Accept ?? "");
        if (u.startsWith("https://api.github.com/")) {
          ghCalls.push({ url: u, accept });
          if (ghCalls.length > 20) {
            bad.push("github-fetch-storm");
            env.leave();
            return new Promise<Response>(() => {});
          }
          if (ghMode == "failJson") {
            return new Response(
              JSON.stringify({
                check_runs: [{ name: "build", status: "completed", conclusion: "failure", html_url: "https://github.com/org/app/runs/2" }],
              }),
              { status: 500 }
            );
          }
          if (ghMode == "none") return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
          return new Response(
            JSON.stringify({
              check_runs: [
                {
                  name: "build",
                  status: "in_progress",
                  conclusion: null,
                  started_at: new Date(BASE_NOW - 10_000).toISOString(),
                  html_url: "https://github.com/org/app/runs/1",
                },
              ],
            }),
            { status: 200 }
          );
        }
        viewCalls.push({ url: u, accept });
        return viewResp();
      },
    });
    try {
      const saveEl = makeSaveStateEl();
      const manyCommits = Array.from({ length: ASKED + 2 }, (_, i) => ({
        sha: `${String(i).padStart(4, "0")}${"a".repeat(36)}`,
        releaseAt: BASE_NOW - 30_000,
      }));
      const live = el("div", { id: "deploy-live" });
      live.innerHTML = makeDeployViewHtml({ wait: 1000, jobId: "j1", commits: manyCommits });
      const statusLive = el("div", { id: "deployer-live" });
      const tokenLive = el("div", { id: "token-live" });
      const tokenDetails = el("details", {}, [el("summary", { text: "Add token" })]);
      const tokenWrap = el("section", {}, [tokenLive, tokenDetails]);
      env.body.append(saveEl, live, statusLive, tokenWrap);
      adminDeploy();
      await flush();

      const firstGhCount = ghCalls.length;
      const firstGhAccept = ghCalls[0]?.accept;
      const firstCellText = live.querySelector("[data-release]")?.textContent ?? "";

      ghMode = "failJson";
      const countBeforeBoundary = ghCalls.length;
      env.doc.hidden = true;
      await env.clock.advance(60_000);
      viewResp = async () =>
        new Response(
          JSON.stringify({
            html: makeDeployViewHtml({ wait: 1000, jobId: "j1", commits: manyCommits }),
            status: "<dl><dd>ok0</dd></dl>",
            token: '<p data-give="Replace token"><span data-token-does>auto</span></p>',
          }),
          { status: 200 }
        );
      env.doc.hidden = false;
      env.docEl.dispatch("visibilitychange");
      await flush();
      const refetchedAtBoundary = ghCalls.length > countBeforeBoundary;
      const keptRunningAfter500 = (live.querySelector("[data-release]")?.textContent ?? "").includes("release running");

      // Young commit with no check_runs refetches after 60s (Date.now() - ask.at < 1h), whereas Date.now() + ask.at would wait 10m!
      ghMode = "none";
      const youngCommit = [{ sha: `9999${"b".repeat(36)}`, releaseAt: env.clock.now() - 10_000 }];
      viewResp = async () =>
        new Response(
          JSON.stringify({
            html: makeDeployViewHtml({ wait: 1000, jobId: "j1", commits: youngCommit }),
            status: "<dl><dd>ok-y</dd></dl>",
            token: '<p data-give="Replace token"><span data-token-does>auto</span></p>',
          }),
          { status: 200 }
        );
      env.docEl.dispatch("visibilitychange");
      await flush();
      const ghAfterYoung1 = ghCalls.length;
      env.doc.hidden = true;
      await env.clock.advance(60_000);
      env.doc.hidden = false;
      env.docEl.dispatch("visibilitychange");
      await flush();
      const youngRefetchedAt60s = ghCalls.length > ghAfterYoung1;

      viewResp = async () =>
        new Response(
          JSON.stringify({
            html: makeDeployViewHtml({ wait: 1000, jobId: "j1", logText: "line1\nline2" }),
            status: "<dl><dd>ok</dd></dl>",
            token: '<p data-give="Replace token"><span data-token-does>auto</span></p>',
          }),
          { status: 200 }
        );

      const log1 = live.querySelector(".log")!;
      log1.scrollTop = 141;
      log1.clientHeight = 50;
      log1.scrollHeight = 200;
      const radioBefore = live.querySelector('#auto-deploy [data-auto-mode="commits"]')!;
      env.doc.activeElement = radioBefore;
      live.dispatch("click", { target: live.querySelector("[data-deploy]")! });
      live.querySelector(".confirm .err")!.textContent = "prior error";
      env.doc.hidden = true;
      const callsBeforeHidden = viewCalls.length;
      await env.clock.advance(1000);
      const callsWhileHidden = viewCalls.length - callsBeforeHidden;

      env.doc.hidden = false;
      env.docEl.dispatch("visibilitychange");
      await flush();
      const afterVisibleDraw = [
        viewCalls.length - callsBeforeHidden,
        viewCalls.at(-1)?.accept,
        statusLive.querySelector("dd")?.textContent,
        tokenDetails.querySelector("summary")!.textContent,
        live.querySelector(".log")!.scrollTop,
        live.querySelector('#auto-deploy [data-auto-mode="commits"]')!.focused,
        live.querySelector(".confirm .err")!.textContent,
      ];

      const log1b = live.querySelector(".log")!;
      log1b.scrollTop = 142;
      log1b.clientHeight = 50;
      log1b.scrollHeight = 200;
      viewResp = async () =>
        new Response(
          JSON.stringify({
            html: makeDeployViewHtml({ wait: 1000, jobId: "j1", logText: "line1\nline2\nline3" }),
            status: "",
            token: "",
          }),
          { status: 200 }
        );
      await env.clock.advance(1000);
      await flush();
      const pinnedAtExact192 = [
        live.querySelector(".log")!.scrollTop == live.querySelector(".log")!.scrollHeight,
        statusLive.querySelector("dd")?.textContent,
      ];

      live.querySelector(".log")!.dataset.marker = "kept";
      await env.clock.advance(1000);
      await flush();
      const markerKeptOnSameHtml = live.querySelector(".log")!.dataset.marker;

      viewResp = async () =>
        new Response(
          JSON.stringify({
            html: makeDeployViewHtml({ jobId: "j2", logText: "new job", withConfirm: false }),
            status: "<dl><dd>ok2</dd></dl>",
            token: '<p data-give="Add token"><span data-token-does>idle</span></p>',
          }),
          { status: 200 }
        );
      await env.clock.advance(1000);
      await flush();
      live.dispatch("click", { target: live.querySelector("[data-deploy]")! });
      const log2 = live.querySelector(".log")!;
      const newJobScrolledEnd = log2.scrollTop == log2.scrollHeight;
      const idleWait = env.clock.pendingDurations()[0];

      // Timescale scales the deploy poll wait cleanly.
      const g = globalThis as { __ergaTimescale?: number };
      const prevScale = g.__ergaTimescale;
      let scaledIdleWait: number | undefined;
      try {
        g.__ergaTimescale = 0.25;
        env.docEl.dispatch("visibilitychange");
        await flush();
        scaledIdleWait = env.clock.pendingDurations()[0];
      } finally {
        g.__ergaTimescale = prevScale;
      }

      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((r) => (releaseSlow = r));
      let callNum = 0;
      viewResp = async () => {
        const my = ++callNum;
        if (my == 1) {
          await slowGate;
          return new Response(JSON.stringify({ html: makeDeployViewHtml({ wait: 1000, jobId: "stale" }), status: "", token: "" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ html: makeDeployViewHtml({ wait: 1000, jobId: "fresh" }), status: "", token: "" }), {
          status: 200,
        });
      };
      env.docEl.dispatch("visibilitychange");
      env.docEl.dispatch("visibilitychange");
      await flush();
      releaseSlow();
      await flush();
      const jobAfterRace = live.querySelector(".logs")?.dataset.job;

      viewResp = async () => new Response("err", { status: 500 });
      env.docEl.dispatch("visibilitychange");
      await flush();
      env.leave();
      const callsBeforeLeaveWait = viewCalls.length;
      await env.clock.advance(20_000);
      const callsAfterLeaveWait = viewCalls.length;

      checkEq(
        bad,
        "polling-releases-scroll-focus-dedup-and-leave",
        [
          firstGhCount,
          firstGhAccept,
          firstCellText.includes("release running"),
          refetchedAtBoundary,
          keptRunningAfter500,
          youngRefetchedAt60s,
          callsWhileHidden,
          afterVisibleDraw,
          pinnedAtExact192,
          markerKeptOnSameHtml,
          newJobScrolledEnd,
          idleWait,
          scaledIdleWait,
          jobAfterRace,
          callsAfterLeaveWait == callsBeforeLeaveWait,
        ],
        [
          ASKED,
          "application/vnd.github+json",
          true,
          true,
          true,
          true,
          0,
          [1, "application/json", "ok", "Replace token", 141, true, "prior error"],
          [true, "ok"],
          "kept",
          true,
          10_000,
          2_500,
          "fresh",
          true,
        ]
      );
    } finally {
      env.restore();
    }
    return bad;
  }

  // Scenario 2: auto-deploy switch (optimistic, no-op on active, error rollback + retry),
  // deploy vs rollback confirm popover, AND real-bug regression: poll redraw during in-flight [data-go] deploy!
  const toolCalls: Record<string, unknown>[] = [];
  let failAuto = false;
  let deployGate: Promise<void> | null = null;
  let releaseDeploy: (() => void) | null = null;
  let deployError: string | null = null;
  let viewVersion = 1;
  const env = mountEnv({
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes("/api/tools/deploy")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        toolCalls.push(body);
        if (body.action == "auto") {
          if (failAuto) return new Response(JSON.stringify({ error: "Auto refused" }), { status: 400 });
          return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
        }
        if (deployGate) await deployGate;
        if (deployError) return new Response(JSON.stringify({ error: deployError }), { status: 400 });
        return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      }
      if (u.includes("/admin/deploy/view")) {
        const v = ++viewVersion;
        return new Response(
          JSON.stringify({
            html: makeDeployViewHtml({ wait: 1000, jobId: `j${v}`, logText: `tick ${v}` }),
            status: `<dl><dd>v${v}</dd></dl>`,
            token: `<p data-give="Replace token"><span data-token-does>tok-${v}</span></p>`,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  try {
    const saveEl = makeSaveStateEl();
    const live = el("div", { id: "deploy-live" });
    live.innerHTML = makeDeployViewHtml({ wait: 1000, autoMode: "releases", deployerAt: "ready", branch: null });
    const tokenLive = el("div", { id: "token-live" });
    tokenLive.innerHTML = '<p data-give="Replace token"><span data-token-does>init</span></p>';
    const tokenWrap = el("section", {}, [tokenLive, el("details", {}, [el("summary", { text: "Replace token" })])]);
    env.body.append(saveEl, live, tokenWrap);
    adminDeploy();

    // 1) Auto-deploy: clicking already-checked mode is a no-op; clicking "commits" updates desc & token-does optimistically;
    //    test both branch="staging" and fallback branch="the branch"; on failure reverts to "releases", shows hint.error & save-mark retry; retry succeeds!
    const relBtn = live.querySelector('#auto-deploy [data-auto-mode="releases"]')!;
    const comBtn = live.querySelector('#auto-deploy [data-auto-mode="commits"]')!;
    const descEl = live.querySelector("[data-auto-desc]")!;
    descEl.dataset.branch = "staging";
    live.dispatch("click", { target: relBtn });
    await flush();
    const callsOnSameMode = toolCalls.length;

    failAuto = true;
    live.dispatch("click", { target: comBtn });
    const savingAuto = saveEl.dataset.at;
    const optimisticSnap = [
      savingAuto,
      comBtn.getAttribute("aria-checked"),
      descEl.textContent == autoText("ready", "commits", "staging"),
      tokenLive.querySelector("[data-token-does]")!.textContent == tokenText("ready", "commits", "staging"),
    ];
    await flush();
    const autoErrSnap = [
      relBtn.getAttribute("aria-checked"),
      comBtn.getAttribute("aria-checked"),
      live.querySelector(".hint")!.textContent,
      live.querySelector(".hint")!.classList.contains("error"),
      saveCardTitles(saveEl),
    ];
    failAuto = false;
    saveEl.querySelector(".save-card button")!.dispatch("click");
    await flush();
    await env.clock.advance(400);
    const autoRetrySnap = [toolCalls.filter((c) => c.action == "auto").length, saveEl.dataset.at, live.querySelector(".hint")!.textContent];

    checkEq(
      bad,
      "auto-deploy-optimistic-revert-and-retry",
      [callsOnSameMode, optimisticSnap, autoErrSnap, autoRetrySnap],
      [0, ["saving", true.toString(), true, true], ["true", "false", "Auto refused", true, ["Auto-deploy not saved"]], [2, "saved", ""]]
    );

    // 2) Deploy button opens confirm with sha & note; Roll back clears stale sha!
    live.dispatch("click", { target: live.querySelector("[data-deploy]")! });
    const ask1 = live.querySelector(".confirm")!;
    const deployConfirmSnap = [
      ask1.popoverOpen,
      ask1.dataset.sha,
      ask1.querySelector("[data-go]")!.textContent,
      ask1.querySelector('[data-s="ask"]')!.textContent,
      ask1.querySelector('[data-s="note"]')!.textContent,
    ];
    live.dispatch("click", { target: live.querySelector("[data-rollback]")! });
    const rollbackConfirmSnap = [
      ask1.dataset.sha ?? "",
      ask1.querySelector("[data-go]")!.textContent,
      ask1.querySelector('[data-s="note"]')!.textContent,
    ];
    // Confirm rollback succeeds and closes popover
    live.dispatch("click", { target: ask1.querySelector("[data-go]")! });
    await flush();
    const afterRollback = [toolCalls.at(-1), live.querySelector(".confirm")!.popoverOpen];

    checkEq(
      bad,
      "confirm-deploy-vs-rollback",
      [deployConfirmSnap, rollbackConfirmSnap, afterRollback],
      [
        [true, "abcdef123456", "Deploy to erga.example.com", "Deploy abcdef1?", "Tracks main"],
        ["", "Roll back erga.example.com", "No branch move"],
        [{ action: "rollback" }, false],
      ]
    );

    // 3) REAL BUG REGRESSION: Poll redraws live.innerHTML while [data-go] deploy is in flight!
    live.dispatch("click", { target: live.querySelector("[data-deploy]")! });
    deployGate = new Promise<void>((r) => (releaseDeploy = r));
    deployError = null;
    const callsBeforeDeploy = toolCalls.length;
    live.dispatch("click", { target: live.querySelector(".confirm [data-go]")! });
    live.dispatch("click", { target: live.querySelector(".confirm [data-go]")! });
    await env.clock.advance(1000);
    await flush();
    const goDisabledAcrossPoll = live.querySelector(".confirm [data-go]")!.disabled;
    const popoverOpenDuringFlight = live.querySelector(".confirm")!.popoverOpen;
    const singleDeploySent = toolCalls.length - callsBeforeDeploy == 1;
    const deployPayload = toolCalls.at(-1);
    releaseDeploy!();
    deployGate = null;
    await flush();
    const popoverOpenAfterSuccess = live.querySelector(".confirm")!.popoverOpen;

    live.dispatch("click", { target: live.querySelector("[data-deploy]")! });
    deployGate = new Promise<void>((r) => (releaseDeploy = r));
    deployError = "Deployer unreachable";
    live.dispatch("click", { target: live.querySelector(".confirm [data-go]")! });
    await env.clock.advance(1000);
    await flush();
    releaseDeploy!();
    deployGate = null;
    await flush();
    const afterErrAcrossPoll = [
      live.querySelector(".confirm")!.popoverOpen,
      live.querySelector(".confirm .err")!.textContent,
      live.querySelector(".confirm [data-go]")!.disabled,
    ];

    checkEq(
      bad,
      "confirm-popover-survives-poll-redraw",
      [singleDeploySent, deployPayload, goDisabledAcrossPoll, popoverOpenDuringFlight, popoverOpenAfterSuccess, afterErrAcrossPoll],
      [true, { action: "deploy", commit: "abcdef123456" }, true, true, false, [true, "Deployer unreachable", false]]
    );
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<DeployScenario, DeployScenario, null>({
  id: "client.admin.deploy-page",
  owns: ["client/admin/deploy.ts"],
  law: {
    id: "client.admin.deploy-page.law",
    statement:
      "adminDeploy polls /admin/deploy/view with busy/idle cadence and visibility/dedup/order guards, preserves log scroll/focus/popover across redraws, queries up to ASKED GitHub check runs, handles auto-deploy optimistic updates and rollback/retry, and settles confirm popovers on the live DOM even after a poll redraw.",
    authority: "client/admin/deploy.ts",
  },
  histories: {
    fixed: [
      { name: "polling-and-releases", history: "pollingAndReleases" },
      { name: "auto-deploy-and-confirm", history: "autoDeployAndConfirm" },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runDeployScenario(h)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin.deploy-page.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-confirm-popover-stuck-open-after-poll-redraw",
      law: "client.admin.deploy-page.law",
      difference: /confirm-popover-survives-poll-redraw/,
      history: "auto-deploy-and-confirm",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["confirm-popover-survives-poll-redraw: popover stuck open"] } : o)),
    },
  ],
  determinism: true,
});
