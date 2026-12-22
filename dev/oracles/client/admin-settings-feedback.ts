// Oracle for client/admin/settings.ts (`client.admin.settings-page`). It holds the fix of the choice select that
// crashed on a change and saved "never" as null.
// Imported by dev/oracles/client/admin-laws.ts.

import { Schema } from "effect";
import adminSettings from "../../../client/admin/settings.ts";
import { timeAgo } from "../../../shared/time.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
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
          [el("option", { value: "builtin" }), el("option", { value: "quartermaster" }), el("option", { value: "never" })]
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
      choiceSel.value = "quartermaster";
      let choiceErr: string | null = null;
      try {
        choiceSel.dispatch("change");
      } catch (e) {
        choiceErr = (e as Error).message;
      }
      await flush(30);
      checkEq(
        bad,
        "choice-select-no-crash-and-saves-quartermaster",
        [choiceErr, toolCalls.at(-1)],
        [null, { name: "set_setting", args: { key: "embedded_agent", value: "quartermaster" } }]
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
      difference: /choice-select-no-crash-and-saves-quartermaster/,
      history: "controls-and-choice-bug",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "failures"
            ? { ...o, value: ['choice-select-no-crash-and-saves-quartermaster: got ["null is not an object"]'] }
            : o
        ),
    },
  ],
  determinism: true,
});
