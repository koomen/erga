// Oracles for admin settings, feedback, analytics/load-more, sidebar, and fast-click:
//   1. `client.admin.settings-page` (`client/admin/settings.ts`): radio/switch/choice/text/number/number-or-never autosave
//      (including choice `<select class="mode" name="value" data-kind="choice">` without `.amount` NOT crashing on change
//      and NOT serializing `"never"` as `null`), JSON parsing errors, `form.checkValidity()` readiness, disabled rows,
//      Reset with save-mark retry, detached-row `hintNow()`, and live-list wiring + `times()`.
//   2. `client.common.load-more-and-analytics` (`client/common/load-more.ts`, `client/admin/analytics.ts`): differential
//      real-vs-toy for `load-more` state machine + `adminAnalytics()` button/hint/DOM/times/abort wiring.
//   3. `client.admin.feedback-sidebar-fastclick` (`client/admin/feedback.ts`, `client/admin/sidebar.ts`,
//      `client/common/fast-click.ts`): feedback resolve/reopen sorted moves & error retry, sidebar collapse + localStorage +
//      double-rAF `side-ready`, and `fastClick` mouse/pen immediate click, touch 10 px move threshold, mousedown focus guard,
//      and 1000 ms ghost-click suppression.
// Imported by dev/oracles/client/client-admin.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import adminAnalytics from "../../../client/admin/analytics.ts";
import adminFeedback from "../../../client/admin/feedback.ts";
import adminSettings from "../../../client/admin/settings.ts";
import adminSidebar from "../../../client/admin/sidebar.ts";
import { fastClick } from "../../../client/common/fast-click.ts";
import { type LoadEvent, type LoadMore, step as loadStep } from "../../../client/common/load-more.ts";
import { LIST_PAGE } from "../../../shared/analytics.ts";
import { timeAgo } from "../../../shared/time.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { BASE_NOW, checkEq, type El, el, flush, makeSaveStateEl, mountEnv, saveCardTitles } from "./admin-dom-harness.ts";

// ============================================================================
// Law 1: client/admin/settings.ts
// ============================================================================

const SettingsScenarioSchema = Schema.Literals(["controlsAndChoiceBug", "numberModeResetAndLive"]);
type SettingsScenario = typeof SettingsScenarioSchema.Type;

function makeSettingRow(opts: {
  key: string;
  label: string;
  control: "radio" | "switch" | "typed";
  kind?: "switch" | "choice" | "text" | "number" | "number-or-never" | "raw";
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  mode?: "after" | "never";
  withReset?: boolean;
  dateTime?: string;
}): El {
  const live = `setting:${opts.key}`;
  const labelEl = el("label", { className: "key", text: `  ${opts.label}  ` });
  const hint = el("p", { className: "hint" });
  const kids: El[] = [labelEl];
  if (opts.dateTime) kids.push(el("time", { dateTime: opts.dateTime, text: "raw" }));

  if (opts.control == "radio") {
    const r1 = el("input", { type: "radio", name: "value", value: "handle", checked: opts.value == "handle" });
    const r2 = el("input", { type: "radio", name: "value", value: "email", checked: opts.value == "email" });
    kids.push(r1, r2, hint);
  } else {
    const formKids: El[] = [];
    if (opts.kind == "switch") {
      formKids.push(
        el("input", {
          type: "checkbox",
          name: "value",
          checked: !!opts.checked,
          disabled: !!opts.disabled,
          data: { kind: "switch" },
        }),
        el("span", { className: "state", text: opts.checked ? "On" : "Off" })
      );
    } else if (opts.kind == "choice") {
      // Exact DOM rendered by server/admin/settings.ts:46 — note class="mode", name="value", NO .amount!
      formKids.push(
        el(
          "select",
          { className: "mode", name: "value", value: opts.value ?? "builtin", disabled: !!opts.disabled, data: { kind: "choice" } },
          [el("option", { value: "builtin" }), el("option", { value: "service" }), el("option", { value: "never" })]
        )
      );
    } else if (opts.kind == "number-or-never") {
      const off = opts.mode == "never";
      formKids.push(
        el("select", { className: "mode", name: "mode", value: opts.mode ?? "after", disabled: !!opts.disabled }, [
          el("option", { value: "after" }),
          el("option", { value: "never" }),
        ]),
        el("span", { className: "amount", hidden: off }, [
          el("input", {
            type: "number",
            name: "value",
            value: opts.value ?? "24",
            required: !off,
            disabled: !!opts.disabled,
            data: { kind: "number-or-never" },
          }),
        ])
      );
    } else {
      formKids.push(
        el("input", {
          type: opts.kind == "number" ? "number" : "text",
          name: "value",
          value: opts.value ?? "",
          disabled: !!opts.disabled,
          data: opts.kind ? { kind: opts.kind } : undefined,
        })
      );
    }
    const form = el("form", { className: "value" }, formKids);
    kids.push(form);
    if (opts.withReset) kids.push(el("button", { type: "button", className: "reset", text: "Reset" }));
    kids.push(hint);
  }

  return el("li", { className: "setting", data: { key: opts.key, control: opts.control, live, sort: opts.key } }, kids);
}

async function runSettingsScenario(scenario: SettingsScenario): Promise<string[]> {
  const bad: string[] = [];
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  const rowKeys: string[] = [];
  let nextResp: () => Response = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
  const tsUpdated = new Date(BASE_NOW - 180_000).toISOString();
  let returnLiveTextRow = false;
  let returnLiveNonSetting = false;
  const templates = new Map<string, () => El>([
    [
      "@setting:agent_service_url",
      () =>
        makeSettingRow({
          key: "agent_service_url",
          label: "Service URL",
          control: "typed",
          kind: "text",
          value: "https://a.example.com",
          dateTime: tsUpdated,
        }),
    ],
    [
      "@setting:extra",
      () =>
        el("li", { className: "other", data: { live: "setting:extra", sort: "z" } }, [el("time", { dateTime: tsUpdated, text: "raw" })]),
    ],
  ]);

  const env = mountEnv({
    templates,
    fetch: async (url, init) => {
      const s = String(url);
      if (s.startsWith("/api/news/rows")) {
        const keys = new URL(s, "https://example.com").searchParams.get("keys") ?? "";
        rowKeys.push(keys);
        const rows: Record<string, { html: string; sort: string }> = {};
        if (returnLiveTextRow && keys.includes("setting:agent_service_url"))
          rows["setting:agent_service_url"] = { html: "@setting:agent_service_url", sort: "agent_service_url" };
        if (returnLiveNonSetting && keys.includes("setting:extra")) rows["setting:extra"] = { html: "@setting:extra", sort: "z" };
        return new Response(JSON.stringify({ rows }), { status: 200 });
      }
      toolCalls.push({ name: s.split("/").pop()!, args: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return nextResp();
    },
  });

  try {
    const saveEl = makeSaveStateEl();
    if (scenario == "controlsAndChoiceBug") {
      const radioRow = makeSettingRow({ key: "usernames", label: "Usernames", control: "radio", value: "handle" });
      const switchRow = makeSettingRow({ key: "feedback", label: "Feedback", control: "switch", kind: "switch", checked: false });
      const lockedRow = makeSettingRow({
        key: "locked_sw",
        label: "Locked",
        control: "switch",
        kind: "switch",
        checked: true,
        disabled: true,
      });
      const choiceRow = makeSettingRow({
        key: "embedded_agent",
        label: "Sidebar agent",
        control: "switch",
        kind: "choice",
        value: "builtin",
      });
      const textRow = makeSettingRow({
        key: "agent_service_url",
        label: "Service URL",
        control: "typed",
        kind: "text",
        value: "https://old.example.com",
      });
      const list = el(
        "ol",
        { data: { settings: "1", liveKind: "setting", liveView: "settings", liveOrder: "asc", liveAt: String(BASE_NOW) } },
        [radioRow, switchRow, lockedRow, choiceRow, textRow]
      );
      env.body.append(saveEl, list);
      adminSettings();

      // 1) Choice setting (<select class="mode" name="value" data-kind="choice"> with NO .amount) MUST NOT crash and MUST save strings (even "never"!)
      const choiceSel = choiceRow.querySelector("select")!;
      choiceSel.value = "service";
      let choiceErr: string | null = null;
      try {
        choiceSel.dispatch("change");
      } catch (e) {
        choiceErr = (e as Error).message;
      }
      await flush(30);
      checkEq(
        bad,
        "choice-select-no-crash-and-saves-service",
        [choiceErr, toolCalls.at(-1)],
        [null, { name: "set_setting", args: { key: "embedded_agent", value: "service" } }]
      );

      choiceSel.value = "never";
      try {
        choiceSel.dispatch("change");
      } catch (e) {
        choiceErr = (e as Error).message;
      }
      await flush(30);
      checkEq(
        bad,
        "choice-value-never-stays-string-not-null",
        [choiceErr, toolCalls.at(-1)],
        [null, { name: "set_setting", args: { key: "embedded_agent", value: "never" } }]
      );

      // 2) Radio setting: saves immediately, clears/sets hint, calls changedRow on success, NOT on error
      const [rHandle, rEmail] = radioRow.querySelectorAll("input");
      const radioHint = radioRow.querySelector(".hint")!;
      rHandle.checked = false;
      rEmail.checked = true;
      rEmail.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "radio-saves-and-refreshes-row",
        [toolCalls.at(-1), rowKeys.at(-1), radioHint.textContent === ""],
        [{ name: "set_setting", args: { key: "usernames", value: "email" } }, "setting:usernames", true]
      );

      const keysBeforeRadioErr = rowKeys.length;
      nextResp = () => new Response(JSON.stringify({ error: "Radio locked" }), { status: 400 });
      rEmail.checked = false;
      rHandle.checked = true;
      rHandle.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "radio-error-sets-hint-label-no-refresh",
        [
          radioHint.textContent,
          radioHint.classList.contains("error"),
          saveCardTitles(saveEl).some((t) => t.includes("Usernames")),
          rowKeys.length - keysBeforeRadioErr,
        ],
        ["Radio locked", true, true, 0]
      );
      // Re-select saved value to clear radio error
      rHandle.checked = false;
      rEmail.checked = true;
      rEmail.dispatch("change");
      await flush(30);

      // 3) Switch setting: immediate save on input, updates .state On/Off, boolean value, calls changedRow; disabled row ignored
      nextResp = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      const swIn = switchRow.querySelector("input")!;
      const swState = switchRow.querySelector(".state")!;
      swIn.checked = true;
      swIn.dispatch("input");
      await flush(30);
      checkEq(
        bad,
        "switch-saves-bool-and-updates-state-on",
        [swState.textContent, toolCalls.at(-1), rowKeys.at(-1)],
        ["On", { name: "set_setting", args: { key: "feedback", value: true } }, "setting:feedback"]
      );
      swIn.checked = false;
      swIn.dispatch("input");
      await flush(30);
      checkEq(bad, "switch-updates-state-off", [swState.textContent, toolCalls.at(-1)?.args.value], ["Off", false]);

      const callsBeforeLocked = toolCalls.length;
      const lockedIn = lockedRow.querySelector("input")!;
      lockedIn.checked = false;
      lockedIn.dispatch("input");
      lockedIn.dispatch("change");
      await flush(20);
      checkEq(bad, "disabled-setting-ignored", toolCalls.length - callsBeforeLocked, 0);

      // 4) Text setting: respects checkValidity() on input; immediate on blur/submit; trims string; detached hintNow fallback
      const txtForm = textRow.querySelector("form")!;
      const txtIn = txtForm.elements.namedItem("value")!;
      const txtHint = textRow.querySelector(".hint")!;
      txtForm.valid = false;
      txtIn.value = "  https://new.example.com  ";
      txtIn.dispatch("input");
      await env.clock.advance(1500);
      const callsWhileInvalid = toolCalls.length;
      txtForm.valid = true;
      txtIn.dispatch("input");
      await env.clock.advance(900);
      await flush(30);
      checkEq(
        bad,
        "text-waits-until-valid-and-saves-trimmed",
        [callsWhileInvalid, toolCalls.at(-1), txtHint.textContent === ""],
        [toolCalls.length - 1, { name: "set_setting", args: { key: "agent_service_url", value: "https://new.example.com" } }, true]
      );

      // Submit prevents default and saves immediately; error sets aria-invalid & red hint, NO changedRow refresh
      const keysBeforeTxtErr = rowKeys.length;
      nextResp = () => new Response(JSON.stringify({ error: "Bad URL" }), { status: 400 });
      txtIn.value = "ftp://bad";
      const subEv = txtForm.dispatch("submit");
      await flush(30);
      checkEq(
        bad,
        "text-submit-error-sets-invalid",
        [
          subEv.defaultPrevented,
          txtHint.textContent,
          txtHint.classList.contains("error"),
          txtIn.hasAttribute("aria-invalid"),
          rowKeys.length - keysBeforeTxtErr,
        ],
        [true, "Bad URL", true, true, 0]
      );

      // Live replacement of textRow clears error via mark.set(live, "saved"), wires replaced row, and runs times(); detached hintNow hits new row
      textRow.removeAttribute("data-unsaved");
      returnLiveTextRow = true;
      env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "setting:agent_service_url", v: 1 }] }) });
      await flush(30);
      returnLiveTextRow = false;
      const replacedRow = list.querySelector('[data-live="setting:agent_service_url"]')!;
      const replacedTime = replacedRow.querySelector("time[datetime]")!;
      nextResp = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      const replacedIn = replacedRow.querySelector('input[name="value"]')!;
      replacedIn.value = "https://wired.example.com";
      replacedIn.dispatch("change");
      await flush(30);
      const wiredReplacedCall = toolCalls.at(-1);
      // Trigger blur on the now-detached old textRow -> hintNow() locates replacedRow's .hint!
      nextResp = () => new Response(JSON.stringify({ error: "Stale error" }), { status: 400 });
      txtIn.value = "https://stale.example.com";
      txtIn.dispatch("blur");
      await flush(30);
      checkEq(
        bad,
        "live-setting-rewire-runs-times-and-hintNow-targets-replacement",
        [replacedRow != textRow, replacedTime.textContent, wiredReplacedCall?.args.value, replacedRow.querySelector(".hint")!.textContent],
        [true, timeAgo(Date.parse(tsUpdated)), "https://wired.example.com", "Stale error"]
      );
      return bad;
    }

    // numberModeResetAndLive
    const numNeverRow = makeSettingRow({
      key: "delete_docs_after_hours",
      label: "Delete after",
      control: "typed",
      kind: "number-or-never",
      mode: "after",
      value: "48",
      withReset: true,
    });
    const rawRow = makeSettingRow({ key: "raw_setting", label: "Raw JSON", control: "typed", kind: "raw", value: "10" });
    const list = el(
      "ol",
      { data: { settings: "1", liveKind: "setting", liveView: "settings", liveOrder: "asc", liveAt: String(BASE_NOW) } },
      [numNeverRow, rawRow]
    );
    env.body.append(saveEl, list);
    adminSettings();

    const modeSel = numNeverRow.querySelector('select[name="mode"]')!;
    const amountSpan = numNeverRow.querySelector(".amount")!;
    const numIn = numNeverRow.querySelector('input[name="value"]')!;
    const numHint = numNeverRow.querySelector(".hint")!;

    // 1) Mode -> "never" hides .amount, sets required=false, does NOT focus input, saves null
    numIn.focused = false;
    modeSel.value = "never";
    modeSel.dispatch("change");
    await flush(30);
    checkEq(
      bad,
      "mode-never-hides-amount-and-saves-null",
      [amountSpan.hidden, numIn.required, numIn.focused, toolCalls.at(-1)],
      [true, false, false, { name: "set_setting", args: { key: "delete_docs_after_hours", value: null } }]
    );

    // 2) Mode -> "after" shows .amount, sets required=true, focuses input, saves numeric value 48
    modeSel.value = "after";
    modeSel.dispatch("change");
    await flush(30);
    checkEq(
      bad,
      "mode-after-shows-amount-focuses-and-saves-number",
      [amountSpan.hidden, numIn.required, numIn.focused, toolCalls.at(-1)],
      [false, true, true, { name: "set_setting", args: { key: "delete_docs_after_hours", value: 48 } }]
    );

    // 3) Empty number input fails JSON.parse with "Type a number."; raw text input fails with "Type a value as JSON..."
    numIn.value = "   ";
    numIn.dispatch("change");
    await flush(30);
    checkEq(bad, "empty-number-shows-type-a-number", [numHint.textContent, numIn.hasAttribute("aria-invalid")], ["Type a number.", true]);
    numIn.value = "48";
    numIn.dispatch("change");
    await flush(30);

    const rawIn = rawRow.querySelector('input[name="value"]')!;
    const rawHint = rawRow.querySelector(".hint")!;
    rawIn.value = "not-a-number";
    rawIn.dispatch("change");
    await flush(30);
    checkEq(bad, "bad-raw-shows-json-message", rawHint.textContent.includes("Type a value as JSON"), true);
    rawIn.value = "10";
    rawIn.dispatch("change");
    await flush(30);

    // 4) Reset button: error shows red hint + save-card "<label> not reset" with Try again retry; retry succeeds and refreshes!
    const resetBtn = numNeverRow.querySelector(".reset")!;
    nextResp = () => new Response(JSON.stringify({ error: "Reset denied" }), { status: 500 });
    resetBtn.dispatch("click");
    const resetSaving = saveEl.dataset.at;
    await flush(30);
    checkEq(
      bad,
      "reset-error-shows-hint-and-retry-button",
      [
        resetSaving,
        numHint.textContent,
        numHint.classList.contains("error"),
        saveCardTitles(saveEl).some((t) => t == "Delete after not reset"),
        !!saveEl.querySelector(".save-retry"),
      ],
      ["saving", "Reset denied", true, true, true]
    );

    nextResp = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    saveEl.querySelector(".save-retry")!.dispatch("click");
    await flush(30);
    await env.clock.advance(400);
    checkEq(
      bad,
      "reset-retry-succeeds-clears-hint-and-refreshes",
      [toolCalls.at(-1), numHint.textContent === "", saveEl.dataset.at, rowKeys.at(-1)],
      [{ name: "set_setting", args: { key: "delete_docs_after_hours", reset: true } }, true, "saved", "setting:delete_docs_after_hours"]
    );

    // 5) Non-.setting row delivered via liveList skips wire() but still runs times()
    returnLiveNonSetting = true;
    env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "setting:extra", v: 2 }] }) });
    await flush(30);
    const extraTime = list.querySelector('[data-live="setting:extra"] time[datetime]')!;
    checkEq(bad, "non-setting-live-row-runs-times-without-wiring", extraTime.textContent, timeAgo(Date.parse(tsUpdated)));
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<{ scenario: SettingsScenario }, { scenario: SettingsScenario }, null>({
  id: "client.admin.settings-page",
  owns: ["client/admin/settings.ts"],
  law: {
    id: "client.admin.settings-page.law",
    statement:
      "adminSettings wires radio/switch/choice/text/number/number-or-never rows (matching only select[name='mode'] for never-mode so choice selects never crash or turn 'never' into null), validates JSON/readiness, supports Reset with retry, and re-wires live rows.",
    authority: "client/admin/settings.ts",
  },
  histories: {
    fixed: [
      { name: "controls-and-choice-bug", history: { scenario: "controlsAndChoiceBug" } },
      { name: "number-mode-reset-and-live", history: { scenario: "numberModeResetAndLive" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runSettingsScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin.settings-page.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-choice-select-crashing-without-amount",
      law: "client.admin.settings-page.law",
      difference: /choice-select-no-crash-and-saves-service/,
      history: "controls-and-choice-bug",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "failures" ? { ...o, value: ['choice-select-no-crash-and-saves-service: got ["null is not an object"]'] } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/common/load-more.ts (differential) + client/admin/analytics.ts
// ============================================================================

const LoadEvSchema = Schema.Union([
  Schema.Struct({ e: Schema.Literal("click") }),
  Schema.Struct({ e: Schema.Literal("loaded"), count: Schema.Literals([0, 3, 20]), more: Schema.Boolean }),
  Schema.Struct({ e: Schema.Literal("failed"), error: Schema.Literals(["timeout", "500"]) }),
]);
const LoadHistorySchema = Schema.Struct({
  start: Schema.Literals([10, 20]),
  events: Schema.Array(LoadEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
type LoadHistory = typeof LoadHistorySchema.Type;

function toyLoadStep(s: LoadMore, ev: LoadEvent): [LoadMore, { fx: "fetch"; offset: number }[]] {
  if (ev.e == "click") {
    if (s.is == "idle" || s.is == "failed") return [{ is: "loading", next: s.next }, [{ fx: "fetch", offset: s.next }]];
    return [s, []];
  }
  if (ev.e == "loaded") {
    if (s.is != "loading") return [s, []];
    return [ev.more ? { is: "idle", next: s.next + ev.count } : { is: "done" }, []];
  }
  return s.is == "loading" ? [{ is: "failed", next: s.next, error: ev.error }, []] : [s, []];
}

function driveLoadMachine(h: LoadHistory, stepFn: typeof loadStep) {
  let state: LoadMore = { is: "idle", next: h.start };
  const steps: { state: LoadMore; fx: unknown[] }[] = [];
  for (const ev of h.events) {
    const [next, fx] = stepFn(state, ev);
    state = next;
    steps.push({ state, fx });
  }
  return steps;
}

async function runAnalyticsDomCheck(): Promise<string[]> {
  const bad: string[] = [];
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  let respQueue: (() => Response)[] = [];
  const ts = new Date(BASE_NOW - 60_000).toISOString();

  const env = mountEnv({
    fetch: async (url, init) => {
      toolCalls.push({ name: String(url).split("/").pop()!, args: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return (respQueue.shift() ?? (() => new Response(JSON.stringify({ result: { people: [], more: false } }), { status: 200 })))();
    },
  });
  try {
    const rows = el("ol", { className: "people-rows", data: { list: "newest" } }, [el("li"), el("li")]);
    const moreBtn = el("button", { type: "button", className: "more", text: "Load more", data: { list: "newest" } });
    const hint = el("p", { className: "hint" });
    const wrap = el("div", {}, [moreBtn, hint]);
    // Second list starting empty -> initial offset falls back to LIST_PAGE
    const emptyRows = el("ol", { className: "people-rows", data: { list: "active" } });
    const emptyBtn = el("button", { type: "button", className: "more", text: "Load more", data: { list: "active" } });
    const emptyWrap = el("div", {}, [emptyBtn, el("p", { className: "hint" })]);
    env.body.append(rows, wrap, emptyRows, emptyWrap);

    adminAnalytics();

    // 1) Failure shows "Try again" + red hint; retry loads people, appends HTML, runs times(), returns to "Load more"
    respQueue = [
      () => new Response(JSON.stringify({ error: "DB down" }), { status: 500 }),
      () =>
        new Response(
          JSON.stringify({
            result: {
              people: [{ login: "alice", name: "Alice", joined: ts, lastSeen: ts, activeDays: 3, views: 5, edits: 2, tokens: 100 }],
              more: true,
            },
          }),
          { status: 200 }
        ),
      () => new Response(JSON.stringify({ result: { people: [], more: false } }), { status: 200 }),
      () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 }),
    ];

    moreBtn.dispatch("click");
    const loadingSnap = [moreBtn.disabled, moreBtn.textContent];
    await flush(30);
    checkEq(
      bad,
      "analytics-loading-and-failure",
      [loadingSnap, moreBtn.disabled, moreBtn.textContent, hint.textContent, hint.classList.contains("error"), toolCalls[0]],
      [
        [true, "Loading…"],
        false,
        "Try again",
        "DB down",
        true,
        { name: "analytics", args: { list: "newest", offset: 2, limit: LIST_PAGE } },
      ]
    );

    // Retry succeeds with more=true
    moreBtn.dispatch("click");
    await flush(30);
    const addedTime = rows.querySelector("time[datetime]");
    checkEq(
      bad,
      "analytics-retry-appends-runs-times-and-resets-button",
      [
        moreBtn.hidden,
        moreBtn.disabled,
        moreBtn.textContent,
        hint.textContent,
        hint.classList.contains("error"),
        rows.insertedHtml[0]?.startsWith("beforeend:"),
        addedTime?.textContent,
      ],
      [false, false, "Load more", "", false, true, timeAgo(Date.parse(ts))]
    );

    // Second click sends offset = 2 + 1 = 3, more=false hides button
    moreBtn.dispatch("click");
    await flush(30);
    checkEq(
      bad,
      "analytics-done-hides-button",
      [toolCalls[2], moreBtn.hidden],
      [{ name: "analytics", args: { list: "newest", offset: 3, limit: LIST_PAGE } }, true]
    );

    // Empty list starts at LIST_PAGE; response without "people" ignored cleanly (no insertAdjacentHTML); abort stops listener
    emptyBtn.dispatch("click");
    await flush(30);
    checkEq(
      bad,
      "analytics-empty-list-uses-LIST_PAGE",
      [toolCalls[3], emptyRows.insertedHtml.length],
      [{ name: "analytics", args: { list: "active", offset: LIST_PAGE, limit: LIST_PAGE } }, 0]
    );
    env.leave();
    const beforeAbort = toolCalls.length;
    emptyBtn.dispatch("click");
    await flush();
    checkEq(bad, "analytics-signal-abort-stops-clicks", toolCalls.length - beforeAbort, 0);
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<LoadHistory, LoadHistory, { steps: ReturnType<typeof driveLoadMachine>; domFailures: string[] }>({
  id: "client.common.load-more-and-analytics",
  owns: ["client/common/load-more.ts", "client/admin/analytics.ts"],
  law: {
    id: "client.common.load-more-and-analytics.law",
    statement:
      "load-more state machine matches its reference model across all click/loaded/failed transitions, and adminAnalytics drives button/hint/DOM/times/abort state from it.",
    authority: "client/common/load-more.ts",
  },
  arbitrary: Arbitrary.schema(LoadHistorySchema),
  histories: {
    fixed: [
      {
        name: "click-fail-retry-load-done",
        history: {
          start: 20,
          events: [
            { e: "loaded", count: 3, more: true },
            { e: "failed", error: "500" },
            { e: "click" },
            { e: "click" },
            { e: "failed", error: "timeout" },
            { e: "click" },
            { e: "loaded", count: 3, more: true },
            { e: "click" },
            { e: "loaded", count: 0, more: false },
            { e: "click" },
          ],
        },
      },
    ],
    fixedSeeds: [781, 782],
    runs: 25,
  },
  model: (h) => ({ steps: driveLoadMachine(h, toyLoadStep), domFailures: [] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, obs) => {
        const steps = driveLoadMachine(h, loadStep);
        const domFailures = h.start == 20 && h.events.length == 10 ? await runAnalyticsDomCheck() : [];
        obs("out", { steps, domFailures });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: async (h, obs) => {
        obs("out", { steps: driveLoadMachine(h, toyLoadStep), domFailures: [] });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const out = trace.find((o: Observation) => o.checkpoint == "out")?.value as { steps: unknown; domFailures: string[] } | undefined;
    if (!out) return violation("client.common.load-more-and-analytics.law", "out", "missing out");
    if (out.domFailures.length)
      return violation("client.common.load-more-and-analytics.law", "out", out.domFailures.join("; "), {
        actual: out.domFailures,
        expected: [],
      });
    return differs("client.common.load-more-and-analytics.law", "out", out.steps, expected.steps, "load-more steps diverged") ?? pass;
  },
  differential: {
    against: ["real", "toy"],
    project: (t) => t.find((o) => o.checkpoint == "out")?.value,
  },
  calibrations: [
    {
      name: "catches-double-click-while-loading",
      law: "client.common.load-more-and-analytics.law",
      difference: /diverged/,
      history: "click-fail-retry-load-done",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out"
            ? { ...o, value: { ...(o.value as object), steps: [{ state: { is: "done" }, fx: [{ fx: "fetch", offset: 999 }] }] } }
            : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: client/admin/feedback.ts + client/admin/sidebar.ts + client/common/fast-click.ts
// ============================================================================

const FbSideScenarioSchema = Schema.Literals(["feedbackResolveReopen", "sidebarAndFastClick"]);
type FbSideScenario = typeof FbSideScenarioSchema.Type;

async function runFbSideScenario(scenario: FbSideScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "feedbackResolveReopen") {
    const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
    let nextResp: () => Response = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    const env = mountEnv({
      fetch: async (url, init) => {
        toolCalls.push({ name: String(url).split("/").pop()!, args: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return nextResp();
      },
    });
    try {
      const saveEl = makeSaveStateEl();
      const liNew = el("li", { data: { id: "f2", status: "unresolved", at: "200" } }, [
        el("button", { type: "button", className: "resolve", text: "Resolve" }),
      ]);
      const liMid = el("li", { data: { id: "f1", status: "resolved", at: "150" } }, [
        el("button", { type: "button", className: "resolve", text: "Reopen" }),
      ]);
      const liEq = el("li", { data: { id: "f1b", status: "unresolved", at: "150" } }, [
        el("button", { type: "button", className: "resolve", text: "Resolve" }),
      ]);
      const liOld = el("li", { data: { id: "f0", status: "resolved", at: "100" } }, [
        el("button", { type: "button", className: "resolve", text: "Reopen" }),
      ]);
      const unres = el("ol", { className: "feedback", data: { status: "unresolved" } }, [liNew, liEq]);
      const res = el("ol", { className: "feedback", data: { status: "resolved" } }, [liMid, liOld]);
      const emptyNote = el("p", { className: "changes-empty", hidden: true });
      const resolvedDetails = el("details", { className: "resolved", hidden: false }, [el("span", { className: "count", text: "2" })]);
      const orphanBtn = el("button", { type: "button", className: "resolve", text: "Orphan" });
      const all = el("div", { className: "feedback-lists" }, [unres, emptyNote, resolvedDetails, res, orphanBtn]);
      env.body.append(saveEl, all);

      adminFeedback();

      // Clicking outside button.resolve or button.resolve not inside <li> is ignored
      all.dispatch("click", { target: emptyNote });
      all.dispatch("click", { target: orphanBtn });
      await flush();
      checkEq(bad, "feedback-non-button-click-ignored", toolCalls.length, 0);

      // Failure re-enables button and exposes retry button in save-card; retry succeeds and inserts at top (at=200 > 150 > 100)
      const btnNew = liNew.querySelector("button.resolve")!;
      nextResp = () => new Response(JSON.stringify({ error: "Save failed" }), { status: 500 });
      all.dispatch("click", { target: btnNew });
      const duringClick = [btnNew.disabled, saveEl.dataset.at];
      await flush(30);
      checkEq(
        bad,
        "feedback-error-reenables-and-offers-retry",
        [
          duringClick,
          btnNew.disabled,
          saveEl.dataset.at,
          saveCardTitles(saveEl).some((t) => t == "The feedback's status is not saved"),
          !!saveEl.querySelector(".save-retry"),
        ],
        [[true, "saving"], false, "error", true, true]
      );

      nextResp = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      saveEl.querySelector(".save-retry")!.dispatch("click");
      await flush(30);
      // Resolve f1b (same at=150 as f1) -> strict < inserts AFTER f1, BEFORE f0!
      all.dispatch("click", { target: liEq.querySelector("button.resolve")! });
      await flush(30);
      await env.clock.advance(400);
      checkEq(
        bad,
        "feedback-resolve-sorts-updates-counts-and-hides-empty-unresolved",
        [
          toolCalls.at(-1),
          res.children.map((c) => c.dataset.id),
          liNew.dataset.status,
          btnNew.textContent,
          btnNew.disabled,
          saveEl.dataset.at,
          unres.hidden,
          emptyNote.hidden,
          resolvedDetails.hidden,
          resolvedDetails.querySelector(".count")!.textContent,
        ],
        [
          { name: "set_feedback", args: { id: "f1b", status: "resolved" } },
          ["f2", "f1", "f1b", "f0"],
          "resolved",
          "Reopen",
          false,
          "saved",
          true,
          false,
          false,
          "4",
        ]
      );

      // Reopen all -> resolved hides when 0!
      all.dispatch("click", { target: liMid.querySelector("button.resolve")! });
      await flush(30);
      all.dispatch("click", { target: liEq.querySelector("button.resolve")! });
      await flush(30);
      all.dispatch("click", { target: liOld.querySelector("button.resolve")! });
      await flush(30);
      all.dispatch("click", { target: btnNew });
      await flush(30);
      checkEq(
        bad,
        "feedback-reopen-all-sorts-and-hides-empty-resolved",
        [
          unres.children.map((c) => c.dataset.id),
          liNew.dataset.status,
          btnNew.textContent,
          unres.hidden,
          emptyNote.hidden,
          resolvedDetails.hidden,
          resolvedDetails.querySelector(".count")!.textContent,
        ],
        [["f2", "f1", "f1b", "f0"], "unresolved", "Resolve", false, true, true, "0"]
      );
    } finally {
      env.restore();
    }
    return bad;
  }

  // sidebarAndFastClick
  let pointHit: El | null = null;
  const env = mountEnv({
    elementFromPoint: () => pointHit,
  });
  try {
    const toggle = el("button", { id: "side-toggle", type: "button" });
    const link1 = el("a", { text: "  Access  " });
    const link2 = el("a", { text: "  Deploy  " });
    const side = el("nav", { className: "admin-side" }, [link1, link2]);
    const disabledBtn = el("button", { id: "btn-share", type: "button", disabled: true });
    const copyBtn = el("button", { className: "copy", type: "button" });
    const otherBtn = el("button", { className: "destructive", type: "button" });
    env.body.append(toggle, side, disabledBtn, copyBtn, otherBtn);

    adminSidebar();

    // 1) Initial sync (open) + double rAF adds side-ready
    checkEq(
      bad,
      "sidebar-initial-open-sync",
      [
        toggle.getAttribute("aria-expanded"),
        toggle.getAttribute("aria-label"),
        toggle.title,
        link1.title,
        env.rootEl.classList.contains("side-ready"),
      ],
      ["true", "Collapse the sidebar", "Collapse the sidebar", "", false]
    );
    env.flushRaf();
    const afterOneRaf = env.rootEl.classList.contains("side-ready");
    env.flushRaf();
    checkEq(bad, "sidebar-double-raf-adds-side-ready", [afterOneRaf, env.rootEl.classList.contains("side-ready")], [false, true]);

    // 2) Clicking toggle collapses & saves "closed" to localStorage; clicking again expands & saves "open"
    toggle.dispatch("click");
    checkEq(
      bad,
      "sidebar-toggle-closed",
      [
        env.rootEl.classList.contains("side-closed"),
        env.localStore.get("erga:admin-sidebar"),
        toggle.getAttribute("aria-expanded"),
        toggle.getAttribute("aria-label"),
        toggle.title,
        link1.title,
        link2.title,
      ],
      [true, "closed", "false", "Expand the sidebar", "Expand the sidebar", "Access", "Deploy"]
    );
    toggle.dispatch("click");
    checkEq(
      bad,
      "sidebar-toggle-open",
      [env.rootEl.classList.contains("side-closed"), env.localStore.get("erga:admin-sidebar"), link1.title],
      [false, "open", ""]
    );

    // 3) fastClick capture listeners, initial clean state, pick() guards, mouse/touch/boundary/firing checks
    const allCapture = [
      ...["pointerdown", "pointermove", "pointerup", "pointercancel", "mousedown", "click"].map(
        (t) => env.winEl.listeners.get(t)?.every((l) => l.capture) ?? false
      ),
      env.docEl.listeners.get("pointerdown")?.every((l) => l.capture) ?? false,
    ];
    // Before any pointerdown: mousedown not prevented, pointerup doesn't arm ghost suppression
    const initMd = env.winEl.dispatch("mousedown");
    env.winEl.dispatch("pointerup", { pointerId: 1 });
    const initClick = env.winEl.dispatch("click", { detail: 1 });
    checkEq(
      bad,
      "fastclick-capture-and-clean-initial-state",
      [allCapture.every(Boolean), initMd.defaultPrevented, initClick.defaultPrevented],
      [true, false, false]
    );

    const copyClicks: { detail: unknown; clientX: unknown; bubbles: unknown; cancelable: unknown; composed: unknown }[] = [];
    let nestedSuppressed = false;
    copyBtn.addEventListener("click", (e) => {
      const ev = e as unknown as Record<string, unknown>;
      copyClicks.push({ detail: ev.detail, clientX: ev.clientX, bubbles: ev.bubbles, cancelable: ev.cancelable, composed: ev.composed });
      // During synthetic dispatch (firing=true), window capture click listener MUST NOT suppress!
      nestedSuppressed = env.winEl.dispatch("click", { detail: 1 }).defaultPrevented;
      env.doc.activeElement = link1;
    });

    const detachedCopy = el("button", { className: "copy", type: "button" });
    env.docEl.dispatch("pointerdown", { target: null, button: 0, isPrimary: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: {} as unknown as El, button: 0, isPrimary: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: detachedCopy, button: 0, isPrimary: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: copyBtn, button: 2, isPrimary: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: copyBtn, button: 0, isPrimary: false, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: copyBtn, button: 0, isPrimary: true, ctrlKey: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: copyBtn, button: 0, isPrimary: true, metaKey: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: copyBtn, button: 0, isPrimary: true, shiftKey: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: copyBtn, button: 0, isPrimary: true, altKey: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: disabledBtn, button: 0, isPrimary: true, pointerType: "mouse" });
    env.docEl.dispatch("pointerdown", { target: otherBtn, button: 0, isPrimary: true, pointerType: "mouse" });
    // Unarmed pointerup does NOT suppress subsequent click
    env.winEl.dispatch("pointerup", { pointerId: 1 });
    const unarmedClick = env.winEl.dispatch("click", { detail: 1 });
    checkEq(bad, "fastclick-ignores-modified-disabled-and-nonmatch", [copyClicks.length, unarmedClick.defaultPrevented], [0, false]);

    // Primary mouse pointerdown fires immediately; exact boundary now == until (3000) IS suppressed!
    env.setPerfNow(2000);
    env.winEl.dispatch("pointerdown", { target: copyBtn });
    env.docEl.dispatch("pointerdown", { target: copyBtn, button: 0, isPrimary: true, pointerType: "mouse", clientX: 12, clientY: 34 });
    const mdEv = env.winEl.dispatch("mousedown");
    const mdEv2 = env.winEl.dispatch("mousedown");
    env.winEl.dispatch("pointerup", { pointerId: 1 });
    const kbClick = env.winEl.dispatch("click", { detail: 0 });
    env.setPerfNow(3000);
    const ghostClick = env.winEl.dispatch("click", { detail: 1 });
    const nextClick = env.winEl.dispatch("click", { detail: 1 });
    checkEq(
      bad,
      "fastclick-mouse-fires-keeps-focus-and-suppresses-ghost",
      [
        copyClicks,
        nestedSuppressed,
        mdEv.defaultPrevented,
        mdEv2.defaultPrevented,
        kbClick.defaultPrevented,
        ghostClick.defaultPrevented,
        ghostClick.immediateStopped,
        nextClick.defaultPrevented,
      ],
      [[{ detail: 1, clientX: 12, bubbles: true, cancelable: true, composed: true }], false, true, false, false, true, true, false]
    );

    // Late click (> 1000ms) is NOT suppressed; window pointerdown clears keep/armed/until
    env.setPerfNow(5000);
    env.winEl.dispatch("pointerdown", { target: copyBtn });
    env.docEl.dispatch("pointerdown", { target: copyBtn, button: 0, isPrimary: true, pointerType: "mouse", clientX: 1, clientY: 2 });
    env.winEl.dispatch("pointerup", { pointerId: 1 });
    env.setPerfNow(6001);
    const lateClick = env.winEl.dispatch("click", { detail: 1 });
    // New window pointerdown resets keep so mousedown is NOT prevented
    env.winEl.dispatch("pointerdown", { target: otherBtn });
    const resetMd = env.winEl.dispatch("mousedown");
    checkEq(
      bad,
      "fastclick-late-click-and-reset",
      [copyClicks.length, lateClick.defaultPrevented, resetMd.defaultPrevented],
      [2, false, false]
    );

    // Touch: >10px cancels, <=10px fires if connected & contains elementFromPoint; null/other/disconnected skips; pointercancel clears
    pointHit = copyBtn;
    env.winEl.dispatch("pointerdown", { target: copyBtn });
    env.docEl.dispatch("pointerdown", {
      target: copyBtn,
      button: 0,
      isPrimary: true,
      pointerType: "touch",
      pointerId: 7,
      clientX: 50,
      clientY: 50,
    });
    env.winEl.dispatch("pointermove", { pointerId: 7, clientX: 56, clientY: 55 });
    env.winEl.dispatch("pointerup", { pointerId: 7, clientX: 56, clientY: 55 });
    const afterMovedTouch = copyClicks.length;

    env.winEl.dispatch("pointerdown", { target: copyBtn });
    env.docEl.dispatch("pointerdown", {
      target: copyBtn,
      button: 0,
      isPrimary: true,
      pointerType: "touch",
      pointerId: 8,
      clientX: 50,
      clientY: 50,
    });
    env.winEl.dispatch("pointermove", { pointerId: 8, clientX: 55, clientY: 55 });
    env.winEl.dispatch("pointerup", { pointerId: 8, clientX: 55, clientY: 55 });
    const afterCleanTouch = copyClicks.length;

    // Touch pointerup over null / outside element / disconnected element must NOT fire
    for (const [pid, hit, detach] of [
      [10, null, false],
      [11, otherBtn, false],
      [12, copyBtn, true],
    ] as const) {
      pointHit = hit;
      env.winEl.dispatch("pointerdown", { target: copyBtn });
      env.docEl.dispatch("pointerdown", {
        target: copyBtn,
        button: 0,
        isPrimary: true,
        pointerType: "touch",
        pointerId: pid,
        clientX: 1,
        clientY: 1,
      });
      if (detach) copyBtn.remove();
      env.winEl.dispatch("pointerup", { pointerId: pid, clientX: 1, clientY: 1 });
      if (detach) env.body.append(copyBtn);
    }
    env.winEl.dispatch("pointerdown", { target: copyBtn });
    env.docEl.dispatch("pointerdown", {
      target: copyBtn,
      button: 0,
      isPrimary: true,
      pointerType: "touch",
      pointerId: 9,
      clientX: 10,
      clientY: 10,
    });
    env.winEl.dispatch("pointercancel");
    env.winEl.dispatch("pointerup", { pointerId: 9, clientX: 10, clientY: 10 });
    const afterCancelTouch = copyClicks.length;

    fastClick({ ownerDocument: { defaultView: null } } as unknown as Document, "button");
    checkEq(bad, "fastclick-touch-threshold-and-cancel", [afterMovedTouch, afterCleanTouch, afterCancelTouch], [2, 3, 3]);
  } finally {
    env.restore();
  }

  // Throwing localStorage does not break adminSidebar
  const throwingLs = {
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    },
    removeItem: () => {},
  } as unknown as Storage;
  const envThrow = mountEnv({ localStorage: throwingLs });
  try {
    const t = el("button", { id: "side-toggle", type: "button" });
    envThrow.body.append(t);
    adminSidebar();
    t.dispatch("click");
    checkEq(bad, "sidebar-survives-localstorage-throw", envThrow.rootEl.classList.contains("side-closed"), true);
  } finally {
    envThrow.restore();
  }
  return bad;
}

defineOracle<{ scenario: FbSideScenario }, { scenario: FbSideScenario }, null>({
  id: "client.admin.feedback-sidebar-fastclick",
  owns: ["client/admin/feedback.ts", "client/admin/sidebar.ts", "client/common/fast-click.ts"],
  law: {
    id: "client.admin.feedback-sidebar-fastclick.law",
    statement:
      "adminFeedback moves resolved/reopened items newest-first with counts, empty states, and save-mark retry; adminSidebar toggles side-closed with localStorage and double-rAF side-ready; fastClick fires mouse/pen clicks on pointerdown, touch clicks on <=10px pointerup, preserves focus on mousedown, and suppresses native ghost clicks within 1000ms.",
    authority: "client/admin/feedback.ts",
  },
  histories: {
    fixed: [
      { name: "feedback-resolve-reopen", history: { scenario: "feedbackResolveReopen" } },
      { name: "sidebar-and-fast-click", history: { scenario: "sidebarAndFastClick" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runFbSideScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length
      ? violation("client.admin.feedback-sidebar-fastclick.law", "failures", f.join("; "), { actual: f, expected: [] })
      : pass;
  },
  calibrations: [
    {
      name: "catches-touch-move-over-10px-still-firing",
      law: "client.admin.feedback-sidebar-fastclick.law",
      difference: /fastclick-touch-threshold-and-cancel/,
      history: "sidebar-and-fast-click",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["fastclick-touch-threshold-and-cancel: got [3,4,4]"] } : o)),
    },
  ],
  determinism: true,
});
