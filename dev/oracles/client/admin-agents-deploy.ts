// Oracles for client/admin/agents.ts and client/admin/deploy.ts.
// Imported by dev/oracles/client/client-admin.oracle.test.ts.

import { Schema } from "effect";
import adminAgents from "../../../client/admin/agents.ts";
import adminDeploy from "../../../client/admin/deploy.ts";
import { autoText, tokenText } from "../../../shared/deployer.ts";
import { ASKED } from "../../../shared/release-run.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { BASE_NOW, checkEq, type El, el, flush, makeSaveStateEl, mountEnv, saveCardTitles } from "./admin-dom-harness.ts";

// ============================================================================
// Law 1: client/admin/agents.ts
// ============================================================================

const AgentsScenarioSchema = Schema.Literals(["keysAndMode", "modelsAndLive"]);
type AgentsScenario = typeof AgentsScenarioSchema.Type;

function makeProviderRow(opts: {
  live: string;
  name: string;
  label: string;
  action: string;
  hasKey?: boolean;
  disabled?: boolean;
  fallback?: boolean;
  env?: string;
  listed?: string;
  models?: { value: string; checked: boolean }[];
  timeIso?: string;
}): El {
  const input = el("input", {
    name: "value",
    type: "password",
    disabled: !!opts.disabled,
    hidden: !!opts.hasKey,
  });
  const form = el("form", { action: opts.action }, [input]);
  const children: El[] = [form, el("p", { className: "hint" })];
  if (opts.hasKey) {
    children.push(
      el("span", { className: "secret-now", text: "••••1234" }),
      el("button", { className: "replace", type: "button", text: "Replace" }),
      el("button", { className: "clear", type: "button", text: "Remove" })
    );
  }
  if (opts.models?.length) {
    const boxWrap = el(
      "div",
      { className: "models" },
      opts.models.map((m) => el("input", { type: "checkbox", value: m.value, checked: m.checked }))
    );
    children.push(boxWrap);
  }
  if (opts.timeIso) children.push(el("time", { dateTime: opts.timeIso, text: "raw" }));
  return el(
    "li",
    {
      className: "provider",
      data: {
        live: opts.live,
        name: opts.name,
        label: opts.label,
        ...(opts.fallback ? { fallback: "1" } : {}),
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.listed !== undefined ? { listed: opts.listed } : {}),
      },
    },
    children
  );
}

function makeAgentsDom(rows: El[], llmBoxes: { value: string; checked: boolean }[], llmListed = "") {
  const saveEl = makeSaveStateEl();
  const mode = el("select", { id: "agent-keys", value: "server" }, [
    el("option", { value: "server", text: "Server keys" }),
    el("option", { value: "own", text: "Own keys" }),
  ]);
  const modeHint = el("p", { id: "keys-mode-hint" });
  const list = el("ol", { data: { liveKind: "apikey", liveView: "agents", liveAt: String(BASE_NOW) } }, rows);
  const serverOnly = el("ol", { className: "server-only" });
  const ownNote = el("p", { className: "own-note", hidden: true });
  const llmOwnNote = el("p", { className: "llm-own-note", hidden: true });
  const llmRow = el("li", { data: { live: "setting:document_llm_models", listed: llmListed } }, [
    el(
      "div",
      { className: "models" },
      llmBoxes.map((m) => el("input", { type: "checkbox", value: m.value, checked: m.checked }))
    ),
    el("p", { className: "hint" }),
  ]);
  const llmModels = el("ol", { className: "llm-models-list", data: { liveKind: "setting", liveView: "agents" } }, [llmRow]);
  const embeddedSel = el("select", { id: "set-embedded_agent", value: "builtin" }, [
    el("option", { value: "builtin" }),
    el("option", { value: "service" }),
  ]);
  const otherEmbeddedInput = el("input", { id: "other-embedded", value: "x" });
  const serviceRows = el("ol", { className: "service-only", hidden: true });
  const embeddedSection = el("section", { className: "embedded-agent" }, [embeddedSel, otherEmbeddedInput, serviceRows]);
  return {
    saveEl,
    mode,
    modeHint,
    list,
    serverOnly,
    ownNote,
    llmOwnNote,
    llmModels,
    llmRow,
    embeddedSel,
    otherEmbeddedInput,
    serviceRows,
    embeddedSection,
  };
}

async function runAgentsScenario(scenario: AgentsScenario): Promise<string[]> {
  const bad: string[] = [];

  if (scenario == "keysAndMode") {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    let failMode = false;
    let failKeyPost = false;
    let failClear = false;
    let clearGate: Promise<void> | null = null;
    let releaseClear: (() => void) | null = null;
    let confirmAnswer = true;
    const templates = new Map<string, () => El>();
    const env = mountEnv({
      templates,
      confirm: () => confirmAnswer,
      fetch: async (url, init) => {
        const u = String(url);
        const body =
          init?.body instanceof URLSearchParams
            ? Object.fromEntries(init.body.entries())
            : init?.body
              ? (JSON.parse(String(init.body)) as Record<string, unknown>)
              : {};
        posts.push({ url: u, body });
        if (u.includes("/api/tools/set_setting") && body.key == "agent_keys") {
          if (failMode) return new Response(JSON.stringify({ error: "Mode refused" }), { status: 400 });
          return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
        }
        if (u == "/admin/agents/key") {
          if (failKeyPost) return new Response(JSON.stringify({ error: "Invalid key" }), { status: 400 });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.includes("/api/tools/clear_api_key")) {
          if (clearGate) await clearGate;
          if (failClear) return new Response(JSON.stringify({ error: "Cannot clear" }), { status: 400 });
          return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
        }
        return new Response(JSON.stringify({ rows: {} }), { status: 200 });
      },
    });
    try {
      const rowA = makeProviderRow({
        live: "apikey:anthropic",
        name: "anthropic",
        label: "Anthropic key",
        action: "/admin/agents/key",
        hasKey: true,
        fallback: true,
        env: "ANTHROPIC_API_KEY",
        listed: "",
      });
      const rowB = makeProviderRow({
        live: "apikey:openai",
        name: "openai",
        label: "OpenAI key",
        action: "/admin/agents/key",
        hasKey: false,
        listed: "",
      });
      const rowDis = makeProviderRow({
        live: "apikey:locked",
        name: "locked",
        label: "Locked key",
        action: "/admin/agents/key",
        disabled: true,
        listed: "",
      });
      const dom = makeAgentsDom([rowA, rowB, rowDis], []);
      env.body.append(
        dom.saveEl,
        dom.mode,
        dom.modeHint,
        dom.list,
        dom.serverOnly,
        dom.ownNote,
        dom.llmOwnNote,
        dom.llmModels,
        dom.embeddedSection
      );
      adminAgents();

      // 1) agent_keys mode: error keeps visibility unchanged & sets aria-invalid; success hides server lists & shows own notes
      failMode = true;
      dom.mode.value = "own";
      dom.mode.dispatch("change");
      await flush();
      const modeErrSnap = [
        dom.modeHint.textContent,
        dom.modeHint.classList.contains("error"),
        dom.mode.hasAttribute("aria-invalid"),
        saveCardTitles(dom.saveEl),
        dom.list.hidden,
        dom.ownNote.hidden,
      ];
      failMode = false;
      dom.saveEl.querySelector(".save-card button")!.dispatch("click");
      await flush();
      const modeOwnSnap = [
        dom.modeHint.textContent,
        dom.mode.hasAttribute("aria-invalid"),
        dom.list.hidden,
        dom.serverOnly.hidden,
        dom.ownNote.hidden,
        dom.llmOwnNote.hidden,
      ];
      dom.mode.value = "server";
      dom.mode.dispatch("change");
      await flush();
      const modeServerSnap = [dom.list.hidden, dom.serverOnly.hidden, dom.ownNote.hidden, dom.llmOwnNote.hidden];
      checkEq(
        bad,
        "agent-keys-mode-toggle-and-error",
        [modeErrSnap, modeOwnSnap, modeServerSnap],
        [
          ["Mode refused", true, true, ["Whose keys the agents use not saved"], false, true],
          ["", false, true, true, false, false],
          [false, false, true, true],
        ]
      );

      // 2) Replace -> input focus -> Escape restores .secret-now & focuses .replace; Replace -> blur empty closes;
      //    Replace -> non-empty short blur keeps box open & saves immediately; 19 chars does NOT debounce-save,
      //    EXACT 20-char key DOES debounce-save, clears/blurs input, and clears error class!
      const inputA = rowA.querySelector("input")!;
      const shownA = rowA.querySelector(".secret-now")!;
      const replaceA = rowA.querySelector(".replace")!;
      const clearA = rowA.querySelector(".clear")!;
      replaceA.dispatch("click");
      const afterReplace = [shownA.hidden, inputA.hidden, inputA.focused];
      inputA.value = "temp-short";
      inputA.dispatch("keydown", { key: "a" });
      const afterOtherKey = inputA.value;
      inputA.dispatch("keydown", { key: "Escape" });
      const afterEsc = [inputA.value, inputA.hidden, shownA.hidden, replaceA.focused];

      replaceA.dispatch("click");
      inputA.dispatch("blur");
      const afterEmptyBlur = [inputA.hidden, shownA.hidden];
      replaceA.dispatch("click");
      failKeyPost = true;
      inputA.value = "short-a";
      inputA.dispatch("blur");
      const openWhileNonEmptyBlur = [inputA.hidden, shownA.hidden];
      await flush();
      const aBlurErr = [rowA.querySelector(".hint")!.textContent, rowA.querySelector(".hint")!.classList.contains("error")];
      inputA.value = "";
      inputA.dispatch("keydown", { key: "Escape" });
      failKeyPost = false;

      const inputB = rowB.querySelector("input")!;
      const formB = rowB.querySelector("form")!;
      inputB.value = "1234567890123456789"; // 19 chars (< KEY_LENGTH = 20)
      inputB.dispatch("keydown", { key: "Escape" });
      const bAfterEsc = inputB.value;
      const postsBeforeShort = posts.length;
      inputB.dispatch("input");
      await env.clock.advance(1500);
      const savedOnShortDebounce = posts.length > postsBeforeShort;

      failKeyPost = true;
      const subEv = formB.dispatch("submit");
      await flush();
      const bErrSnap = [
        subEv.defaultPrevented,
        inputB.hasAttribute("aria-invalid"),
        rowB.querySelector(".hint")!.textContent,
        rowB.querySelector(".hint")!.classList.contains("error"),
        inputB.value,
      ];
      failKeyPost = false;
      inputB.value = "  12345678901234567890  "; // exact 20 chars after trim
      inputB.focus();
      inputB.dispatch("input");
      await env.clock.advance(1000);
      await flush();
      inputB.value = "by-change";
      inputB.dispatch("change");
      await flush();
      const savedByChange = posts.some((p) => p.url == "/admin/agents/key" && p.body.value == "by-change");
      const keyPost = posts.find((p) => p.url == "/admin/agents/key" && p.body.value == "12345678901234567890");
      const refreshKey = posts.some((p) => p.url.includes("/api/news/rows") && p.url.includes("apikey%3Aopenai"));
      const refreshLlm = posts.some((p) => p.url.includes("/api/news/rows") && p.url.includes("setting%3Adocument_llm_models"));
      const bSavedSnap = [
        !!keyPost,
        keyPost?.body.name,
        inputB.value,
        inputB.focused,
        inputB.hasAttribute("aria-invalid"),
        rowB.querySelector(".hint")!.classList.contains("error"),
        savedByChange,
        refreshKey && refreshLlm,
      ];

      const inputDis = rowDis.querySelector("input")!;
      const beforeDis = posts.length;
      inputDis.value = "sk-disabled-1234567890123456";
      inputDis.dispatch("change");
      await flush();
      checkEq(
        bad,
        "key-row-replace-escape-debounce-submit-and-disabled",
        [
          afterReplace,
          afterOtherKey,
          afterEsc,
          afterEmptyBlur,
          openWhileNonEmptyBlur,
          aBlurErr,
          bAfterEsc,
          savedOnShortDebounce,
          bErrSnap,
          bSavedSnap,
          posts.length,
        ],
        [
          [true, false, true],
          "temp-short",
          ["", true, false, true],
          [true, false],
          [false, true],
          ["Invalid key", true],
          "1234567890123456789",
          false,
          [true, true, "Invalid key", true, "1234567890123456789"],
          [true, "openai", "", false, false, false, true, true],
          beforeDis,
        ]
      );

      // 3) Remove button: cancel confirm skips clear_api_key; saving state while pending; error shows save-card retry & hint.error; retry clears & settles saved!
      confirmAnswer = false;
      clearA.dispatch("click");
      await flush();
      const canceledCleared = posts.some((p) => p.url.includes("clear_api_key"));
      confirmAnswer = true;
      failClear = true;
      clearGate = new Promise<void>((r) => (releaseClear = r));
      clearA.dispatch("click");
      const savingDuringClear = dom.saveEl.dataset.at;
      releaseClear!();
      clearGate = null;
      await flush();
      const clearErrSnap = [
        savingDuringClear,
        env.confirms[0],
        rowA.querySelector(".hint")!.textContent,
        rowA.querySelector(".hint")!.classList.contains("error"),
        saveCardTitles(dom.saveEl),
        dom.saveEl.dataset.at,
      ];
      failClear = false;
      dom.saveEl.querySelector(".save-card button")!.dispatch("click");
      await flush();
      await env.clock.advance(400);
      const clearRetrySnap = [
        rowA.querySelector(".hint")!.textContent,
        rowA.querySelector(".hint")!.classList.contains("error"),
        dom.saveEl.dataset.at,
        posts.filter((p) => p.url.includes("clear_api_key")).map((p) => p.body.name),
        posts.some((p) => p.url.includes("/api/news/rows") && p.url.includes("apikey%3Aanthropic")),
      ];

      // Embedded_agent service-only toggle: set sel="service" first so dispatching change on otherEmbeddedInput proves target.id guard!
      dom.embeddedSel.value = "service";
      dom.embeddedSection.dispatch("change", { target: dom.otherEmbeddedInput });
      const hiddenAfterOther = dom.serviceRows.hidden;
      dom.embeddedSection.dispatch("change", { target: dom.embeddedSel });
      const hiddenOnService = dom.serviceRows.hidden;
      dom.embeddedSel.value = "builtin";
      dom.embeddedSection.dispatch("change", { target: dom.embeddedSel });
      const hiddenOnBuiltin = dom.serviceRows.hidden;

      checkEq(
        bad,
        "remove-key-retry-and-service-rows",
        [canceledCleared, clearErrSnap, clearRetrySnap, [hiddenAfterOther, hiddenOnService, hiddenOnBuiltin]],
        [
          false,
          [
            "saving",
            "Remove the Anthropic key? The server goes back to the deploy's ANTHROPIC_API_KEY.",
            "Cannot clear",
            true,
            ["Anthropic key not removed"],
            "error",
          ],
          ["", false, "saved", ["anthropic", "anthropic"], true],
          [true, false, true],
        ]
      );
    } finally {
      env.restore();
    }
    return bad;
  }

  // Scenario 2: modelBoxes (agent_models_off ticked=false & document_llm_models ticked=true), data-listed preservation,
  // error hint on last-changed row, live-row replacement (`wire` + `agentsFresh` + `times` + `llmFresh`), and non-fallback confirm!
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  let failModels = false;
  const tsIso = new Date(BASE_NOW - 120_000).toISOString();
  const templates = new Map<string, () => El>([
    [
      "@prov-new",
      () =>
        makeProviderRow({
          live: "apikey:gemini",
          name: "gemini",
          label: "Gemini key",
          action: "/admin/agents/key",
          hasKey: true,
          fallback: false,
          listed: "hidden-gem",
          models: [{ value: "gem-pro", checked: true }],
          timeIso: tsIso,
        }),
    ],
    [
      "@llm-new",
      () =>
        el("li", { data: { live: "setting:document_llm_models", listed: "off-llm" } }, [
          el("div", { className: "models" }, [el("input", { type: "checkbox", value: "claude-sonnet", checked: true })]),
          el("p", { className: "hint" }),
        ]),
    ],
  ]);
  let rowResp: Record<string, { html: string; sort: number }> = {};
  const env = mountEnv({
    templates,
    fetch: async (url, init) => {
      const u = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url: u, body });
      if (u.includes("/api/tools/set_setting")) {
        if (failModels) return new Response(JSON.stringify({ error: "Models refused" }), { status: 400 });
        return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      }
      if (u.includes("/api/news/rows")) {
        const want = new Set(new URL(u, "https://example.com").searchParams.getAll("keys").flatMap((k) => k.split(",")));
        const filtered = Object.fromEntries(Object.entries(rowResp).filter(([k]) => !want.size || want.has(k)));
        return new Response(JSON.stringify({ rows: filtered }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  try {
    const row1 = makeProviderRow({
      live: "apikey:anthropic",
      name: "anthropic",
      label: "Anthropic key",
      action: "/admin/agents/key",
      listed: "legacy-off claude-haiku",
      models: [
        { value: "claude-opus", checked: true },
        { value: "claude-haiku", checked: true },
      ],
    });
    const dom = makeAgentsDom(
      [row1],
      [
        { value: "gpt-mini", checked: true },
        { value: "claude-sonnet", checked: false },
      ],
      "unshown-llm gpt-mini"
    );
    env.body.append(dom.saveEl, dom.mode, dom.modeHint, dom.list, dom.serverOnly, dom.ownNote, dom.llmOwnNote, dom.llmModels);
    adminAgents();

    // Non-checkbox change inside list is ignored
    const nonBox = row1.querySelector("input[name=value]")!;
    dom.list.dispatch("change", { target: nonBox });
    await flush();
    const callsAfterNonBox = calls.filter((c) => c.url.includes("set_setting")).length;

    // Uncheck claude-haiku -> agent_models_off saves ["legacy-off", "claude-haiku"] (preserving unlisted "legacy-off"!)
    const boxes = row1.querySelectorAll(".models input[type=checkbox]");
    failModels = true;
    boxes[1]!.checked = false;
    dom.list.dispatch("change", { target: boxes[1]! });
    await flush();
    const modelErrSnap = [
      row1.querySelector(".hint")!.textContent,
      row1.querySelector(".hint")!.classList.contains("error"),
      saveCardTitles(dom.saveEl),
    ];
    failModels = false;
    dom.saveEl.querySelector(".save-card button")!.dispatch("click");
    await flush();
    const modelOkHintErr = row1.querySelector(".hint")!.classList.contains("error");
    const agentModelsCall = calls.filter((c) => c.url.includes("set_setting") && c.body.key == "agent_models_off").at(-1);

    // Check claude-sonnet in llmModels -> document_llm_models saves ["unshown-llm", "gpt-mini", "claude-sonnet"] (ticked=true!)
    const llmBoxes = dom.llmRow.querySelectorAll(".models input[type=checkbox]");
    llmBoxes[1]!.checked = true;
    dom.llmModels.dispatch("change", { target: llmBoxes[1]! });
    await flush();
    const llmModelsCall = calls.filter((c) => c.url.includes("set_setting") && c.body.key == "document_llm_models").at(-1);

    // Live-row update adds Gemini row -> wires Remove (non-fallback confirm!), updates <time>, and resets agentsFresh!
    rowResp = { "apikey:gemini": { html: "@prov-new", sort: 2 } };
    env.ws()?.onmessage?.({ data: JSON.stringify({ changed: [{ key: "apikey:gemini", v: 1 }] }) });
    await flush();
    const gemRow = dom.list.querySelector('[data-live="apikey:gemini"]')!;
    const gemTimeFormatted = gemRow.querySelector("time")?.textContent ?? "";
    gemRow.querySelector(".clear")!.dispatch("click");
    await flush();

    // Live-row update replaces llmModels row -> llmFresh resets baseline so unchecking claude-sonnet saves ["off-llm"]!
    rowResp = { "setting:document_llm_models": { html: "@llm-new", sort: 1 } };
    env.ws()?.onmessage?.({ data: JSON.stringify({ changed: [{ key: "setting:document_llm_models", v: 2 }] }) });
    await flush();
    const newLlmBox = dom.llmModels.querySelector(".models input[type=checkbox]")!;
    newLlmBox.checked = false;
    dom.llmModels.dispatch("change", { target: newLlmBox });
    await flush();
    const llmAfterLive = calls.filter((c) => c.url.includes("set_setting") && c.body.key == "document_llm_models").at(-1);

    checkEq(
      bad,
      "model-boxes-and-live-rows",
      [
        callsAfterNonBox,
        modelErrSnap,
        [row1.querySelector(".hint")!.textContent, modelOkHintErr],
        agentModelsCall?.body.value,
        llmModelsCall?.body.value,
        gemTimeFormatted.includes("ago"),
        env.confirms.at(-1),
        llmAfterLive?.body.value,
      ],
      [
        0,
        ["Models refused", true, ["Models not saved"]],
        ["", false],
        ["legacy-off", "claude-haiku"],
        ["unshown-llm", "gpt-mini", "claude-sonnet"],
        true,
        "Remove the Gemini key? What uses it stops until someone sets a key again.",
        ["off-llm"],
      ]
    );
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<AgentsScenario, AgentsScenario, null>({
  id: "client.admin.agents-page",
  owns: ["client/admin/agents.ts"],
  law: {
    id: "client.admin.agents-page.law",
    statement:
      "adminAgents toggles server/own provider visibility via agent_keys autosave, handles API key replace/Escape/blur/20-char debounce/submit/remove-with-fallback-confirm, saves agent_models_off and document_llm_models preserving unlisted models, re-wires live rows with times(), and toggles service-only embedded-agent rows.",
    authority: "client/admin/agents.ts",
  },
  histories: {
    fixed: [
      { name: "keys-and-mode", history: "keysAndMode" },
      { name: "models-and-live", history: "modelsAndLive" },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runAgentsScenario(h)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin.agents-page.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-short-key-saving-on-debounce",
      law: "client.admin.agents-page.law",
      difference: /key-row-replace-escape-debounce-submit-and-disabled/,
      history: "keys-and-mode",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "failures" ? { ...o, value: ["key-row-replace-escape-debounce-submit-and-disabled: saved short"] } : o
        ),
    },
  ],
  determinism: true,
});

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
