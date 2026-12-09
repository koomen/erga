// Oracles for the admin pages module (`client/admin/{access,auth,users,changes}.ts`), `client/common/admin-save.ts`,
// and `client/inline/times.ts`:
//   1. `client.admin.save-changes-times`: shared `saveMark()` lifecycle (`window.ergaSave` reuse + `onLeave` clear),
//      `adminChanges()` live-list wiring + `.changes-empty` toggle, and `times()` relative timestamp formatting.
//   2. `client.admin.access-page`: `/admin/access` anyone_sign_in & public_sharing switches (428 `proceeds` cancel/proceed,
//      gated vs ungated confirm prompts), add-rule form kind/placeholder/list/submit, remove-rule confirm & live re-wiring.
//   3. `client.admin.users-page`: `/admin/access` users section (add-user provider placeholder/note/user/person refresh,
//      role autosave with self-demotion confirmation — including NOT prompting when reverting back to admin after refusal —
//      invite removal confirm fallback, and live re-wiring + `times()`).
//   4. `client.admin.auth-page` (imported from `./admin-auth-page.ts`).

import { Schema } from "effect";
import adminAccess from "../../../client/admin/access.ts";
import adminChanges from "../../../client/admin/changes.ts";
import adminUsers from "../../../client/admin/users.ts";
import { saveMark } from "../../../client/common/admin-save.ts";
import times from "../../../client/inline/times.ts";
import { timeAgo } from "../../../shared/time.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import "./admin-agents-deploy.ts";
import "./admin-auth-page.ts";
import "./admin-settings-feedback.ts";
import "./admin-shell-page.ts";
import { BASE_NOW, checkEq, type El, el, flush, makeSaveStateEl, mountEnv, saveCardTitles } from "./admin-dom-harness.ts";

// ============================================================================
// Law 1: client/common/admin-save.ts + client/admin/changes.ts + client/inline/times.ts
// ============================================================================

const SaveChangesScenarioSchema = Schema.Literals(["saveMarkLifecycle", "changesAndTimes"]);
type SaveChangesScenario = typeof SaveChangesScenarioSchema.Type;

async function runSaveChangesScenario(scenario: SaveChangesScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "saveMarkLifecycle") {
    const env = mountEnv();
    try {
      const saveEl = makeSaveStateEl();
      env.body.append(saveEl);
      const m1 = saveMark();
      const m2 = saveMark();
      checkEq(bad, "reuses-window-ergaSave", m1 === m2 && env.win.ergaSave === m1, true);
      m1.set("k1", "error", { title: "Bad", detail: "Denied" });
      checkEq(bad, "shows-error-before-leave", [saveEl.dataset.at, saveEl.classList.contains("gone")], ["error", false]);
      env.leave();
      checkEq(bad, "clears-mark-on-leave", [saveEl.dataset.at, saveEl.classList.contains("gone")], ["saved", true]);
    } finally {
      env.restore();
    }

    const envNoView = mountEnv({ withView: false });
    try {
      const saveEl = makeSaveStateEl();
      envNoView.body.append(saveEl);
      const m = saveMark();
      m.set("k2", "saving");
      checkEq(bad, "works-without-ergaView", saveEl.dataset.at, "saving");
    } finally {
      envNoView.restore();
    }
    return bad;
  }

  const envEmpty = mountEnv();
  try {
    adminChanges();
    checkEq(bad, "missing-changes-list-no-ws", envEmpty.ws(), null);
  } finally {
    envEmpty.restore();
  }

  const tsRecent = new Date(BASE_NOW - 120_000).toISOString();
  const tsOld = new Date(BASE_NOW - 86_400_000 * 3).toISOString();
  const templates = new Map<string, () => El>([
    [
      "@change:1",
      () =>
        el("li", { data: { live: "change:1", sort: "1" } }, [
          el("time", { dateTime: tsRecent, text: "raw-1" }),
          el("time", { dateTime: tsOld, text: "raw-2" }),
        ]),
    ],
  ]);
  const rowFetches: string[] = [];
  let rowMode: "add" | "del" = "add";
  const env = mountEnv({
    templates,
    fetch: async (url) => {
      rowFetches.push(String(url));
      const rows = rowMode == "add" ? { "change:1": { html: "@change:1", sort: 1 } } : { "change:1": null };
      return new Response(JSON.stringify({ rows }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  try {
    const emptyNote = el("p", { className: "changes-empty", hidden: false });
    const list = el("ol", {
      className: "changes",
      data: { liveKind: "change", liveView: "changes", liveOrder: "desc", liveAt: String(BASE_NOW) },
    });
    env.body.append(emptyNote, list);
    adminChanges();

    const standalone = el("time", { dateTime: tsOld, text: "init" });
    env.body.append(standalone);
    times();
    checkEq(
      bad,
      "times-formats-text-and-title",
      [standalone.textContent, standalone.title],
      [timeAgo(Date.parse(tsOld)), new Date(tsOld).toLocaleString()]
    );

    env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "change:1", v: 1 }] }) });
    await flush();
    const rowTimes = list.querySelectorAll("time[datetime]");
    checkEq(
      bad,
      "changes-live-add-wires-times-and-hides-empty",
      [list.children.length, emptyNote.hidden, rowTimes[0]?.textContent, rowTimes[1]?.textContent],
      [1, true, timeAgo(Date.parse(tsRecent)), timeAgo(Date.parse(tsOld))]
    );

    rowMode = "del";
    env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "change:1", v: 2 }] }) });
    await flush();
    checkEq(bad, "changes-live-remove-shows-empty", [list.children.length, emptyNote.hidden, rowFetches.length], [0, false, 2]);
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<{ scenario: SaveChangesScenario }, { scenario: SaveChangesScenario }, null>({
  id: "client.admin.save-changes-times",
  owns: ["client/common/admin-save.ts", "client/admin/changes.ts", "client/inline/times.ts"],
  law: {
    id: "client.admin.save-changes-times.law",
    statement:
      "saveMark() shares window.ergaSave and clears it on view leave; adminChanges() no-ops without ol.changes[data-live-kind], toggles .changes-empty on live changes, and formats <time datetime> via times().",
    authority: "client/common/admin-save.ts",
  },
  histories: {
    fixed: [
      { name: "save-mark-lifecycle", history: { scenario: "saveMarkLifecycle" } },
      { name: "changes-and-times", history: { scenario: "changesAndTimes" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runSaveChangesScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin.save-changes-times.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-empty-state-not-toggled",
      law: "client.admin.save-changes-times.law",
      difference: /changes-live-add-wires-times-and-hides-empty/,
      history: "changes-and-times",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["changes-live-add-wires-times-and-hides-empty: got [1,false]"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/admin/access.ts
// ============================================================================

const AccessScenarioSchema = Schema.Literals(["switchesAndProceeds", "rulesFormAndRemove"]);
type AccessScenario = typeof AccessScenarioSchema.Type;

function makeAccessSwitchRow(live: string, checked: boolean, opts: { gated?: boolean; withState?: boolean } = {}): El {
  const kids: El[] = [el("input", { type: "checkbox", checked, data: opts.gated ? { gated: "1" } : undefined })];
  if (opts.withState !== false) kids.push(el("span", { className: "state", text: checked ? "On" : "Off" }));
  return el("li", { className: "setting", data: { live, sort: live == "setting:anyone_sign_in" ? "0" : "1" } }, kids);
}

function makeRuleRow(id: string, live: string, sort: string): El {
  return el("li", { data: { id, live, sort } }, [el("button", { type: "button", className: "act remove-rule" })]);
}

async function runAccessScenario(scenario: AccessScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "switchesAndProceeds") {
    const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
    const confirmAnswers: boolean[] = [false, true, true];
    let modalDecision: "cancel" | "proceed" = "cancel";
    let nextToolErr: { status: number; error: string } | null = null;
    const templates = new Map<string, () => El>([
      ["@setting:anyone", () => makeAccessSwitchRow("setting:anyone_sign_in", true)],
      ["@setting:public", () => makeAccessSwitchRow("setting:public_sharing", true, { gated: true, withState: false })],
    ]);

    const env = mountEnv({
      templates,
      confirm: () => confirmAnswers.shift() ?? true,
      onShowModal: (d) => queueMicrotask(() => d.close(modalDecision == "proceed" ? "proceed" : "")),
      fetch: async (url, init) => {
        const s = String(url);
        if (s.startsWith("/api/news/rows")) {
          const rows: Record<string, { html: string; sort: number }> = {};
          if (s.includes("anyone_sign_in")) rows["setting:anyone_sign_in"] = { html: "@setting:anyone", sort: 0 };
          if (s.includes("public_sharing")) rows["setting:public_sharing"] = { html: "@setting:public", sort: 1 };
          return new Response(JSON.stringify({ rows }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        toolCalls.push({ name: s.split("/").pop()!, args: body });
        if (nextToolErr) {
          const e = nextToolErr;
          if (!body.proceed) {
            if (e.status != 428) nextToolErr = null;
            return new Response(JSON.stringify({ error: e.error }), { status: e.status });
          }
          nextToolErr = null;
        }
        return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      },
    });
    try {
      const saveEl = makeSaveStateEl();
      const publicHint = el("p", { id: "public-hint" });
      const rulesHint = el("p", { id: "rules-hint" });
      const rulesList = el("ol", {
        className: "rules",
        data: { liveKind: "rule", liveView: "access", liveOrder: "asc", liveAt: String(BASE_NOW) },
      });
      const anyoneRow = makeAccessSwitchRow("setting:anyone_sign_in", false);
      const publicRow = makeAccessSwitchRow("setting:public_sharing", false);
      const everyoneOl = el("ol", { data: { liveKind: "setting", liveView: "access", liveOrder: "asc", liveAt: String(BASE_NOW) } }, [
        anyoneRow,
        publicRow,
      ]);
      env.body.append(saveEl, publicHint, rulesHint, rulesList, el("section", { className: "everyone" }, [everyoneOl]));

      adminAccess();

      const anyoneBox = anyoneRow.querySelector("input")!;
      const anyoneState = anyoneRow.querySelector(".state")!;

      // 1) Anyone switch: 428 -> Cancel reverts checkbox & label, clears error
      nextToolErr = { status: 428, error: "Usernames will stop using handles." };
      modalDecision = "cancel";
      anyoneBox.checked = true;
      anyoneBox.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "anyone-428-cancel-on-reverts-false",
        [anyoneBox.checked, anyoneState.textContent, publicHint.textContent === "", anyoneBox.hasAttribute("aria-invalid"), toolCalls[0]],
        [false, "Off", true, false, { name: "set_access", args: { action: "anyone", on: true } }]
      );

      // 2) Anyone switch: 428 -> Proceed retries with proceed: true and keeps checked
      nextToolErr = { status: 428, error: "Usernames will stop using handles." };
      modalDecision = "proceed";
      anyoneBox.checked = true;
      anyoneBox.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "anyone-428-proceed-saves",
        [anyoneBox.checked, anyoneState.textContent, publicHint.textContent === "", toolCalls[1], toolCalls[2]],
        [
          true,
          "On",
          true,
          { name: "set_access", args: { action: "anyone", on: true } },
          { name: "set_access", args: { action: "anyone", on: true, proceed: true } },
        ]
      );

      // 3) Anyone switch: 428 -> Cancel when turning OFF reverts back to checked=true!
      nextToolErr = { status: 428, error: "Warn off" };
      modalDecision = "cancel";
      anyoneBox.checked = false;
      anyoneBox.dispatch("change");
      await flush(30);
      checkEq(bad, "anyone-428-cancel-off-reverts-true", [anyoneBox.checked, anyoneState.textContent], [true, "On"]);

      // 4) Anyone switch: non-428 error shows red publicHint, aria-invalid, and "Anyone can sign in" save-card label
      nextToolErr = { status: 400, error: "Blocked by policy" };
      anyoneBox.checked = false;
      anyoneBox.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "anyone-error-shows-hint-label-and-invalid",
        [
          anyoneBox.checked,
          anyoneState.textContent,
          publicHint.textContent,
          publicHint.classList.contains("error"),
          anyoneBox.hasAttribute("aria-invalid"),
          saveCardTitles(saveEl).some((t) => t.includes("Anyone can sign in")),
        ],
        [false, "Off", "Blocked by policy", true, true, true]
      );

      // 5) Live replacement of anyone_sign_in clears access:anyone error via mark.set("access:anyone", "saved")
      anyoneRow.removeAttribute("data-unsaved");
      env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "setting:anyone_sign_in", v: 1 }] }) });
      await flush(30);
      checkEq(bad, "live-anyone-rewire-resets-save-mark", saveEl.dataset.at, "saved");

      // 6) Public switch ungated: confirm Cancel reverts to false without tool call
      const pubBox = publicRow.querySelector("input")!;
      const pubState = publicRow.querySelector(".state")!;
      const callsBeforePub = toolCalls.length;
      pubBox.checked = true;
      pubBox.dispatch("change");
      await flush();
      checkEq(
        bad,
        "public-ungated-cancel-reverts",
        [pubBox.checked, pubState.textContent, toolCalls.length - callsBeforePub, env.confirms[0]?.includes("share content publicly")],
        [false, "Off", 0, true]
      );

      // 7) Public switch ungated: confirm OK shows "On", calls set_access; error sets "Public sharing" save-card label + publicHint
      nextToolErr = { status: 403, error: "Public sharing locked" };
      pubBox.checked = true;
      pubBox.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "public-error-shows-on-label-and-invalid",
        [
          pubBox.checked,
          pubState.textContent,
          publicHint.textContent,
          publicHint.classList.contains("error"),
          pubBox.hasAttribute("aria-invalid"),
          saveCardTitles(saveEl).some((t) => t.includes("Public sharing")),
          toolCalls.at(-1),
        ],
        [true, "On", "Public sharing locked", true, true, true, { name: "set_access", args: { action: "public", on: true } }]
      );

      // 8) Live replacement of public_sharing (with data-gated="1" and NO .state span) clears access:public mark & uses gated prompt
      publicRow.removeAttribute("data-unsaved");
      env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "setting:public_sharing", v: 2 }] }) });
      await flush(30);
      checkEq(bad, "live-public-rewire-resets-save-mark", saveEl.dataset.at, "saved");

      const gatedRow = everyoneOl.querySelector('[data-live="setting:public_sharing"]')!;
      const gatedBox = gatedRow.querySelector("input")!;
      const confirmsBeforeOff = env.confirms.length;
      gatedBox.checked = false;
      gatedBox.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "public-off-no-confirm-and-clears-hint-to-empty",
        [env.confirms.length - confirmsBeforeOff, gatedBox.checked, publicHint.textContent === "", gatedBox.hasAttribute("aria-invalid")],
        [0, false, true, false]
      );

      gatedBox.checked = true;
      gatedBox.dispatch("change");
      await flush(30);
      checkEq(
        bad,
        "public-gated-live-row-prompt",
        [
          env.confirms.at(-1)?.includes("share by link"),
          env.confirms.at(-1)?.includes("aren't signed in"),
          gatedBox.checked,
          toolCalls.at(-1),
        ],
        [true, false, true, { name: "set_access", args: { action: "public", on: true } }]
      );
    } finally {
      env.restore();
    }
    return bad;
  }

  // rulesFormAndRemove
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  const rowRequests: string[] = [];
  let modalDecision: "cancel" | "proceed" = "proceed";
  let nextResp: () => Response = () =>
    new Response(JSON.stringify({ result: { kind: "workspace", value: "example.com" } }), { status: 200 });
  const confirmQueue: boolean[] = [false, true, true, true];
  const templates = new Map<string, () => El>([["@rule:new", () => makeRuleRow("99", "rule:github_org:acme", "1:acme")]]);

  const env = mountEnv({
    templates,
    confirm: () => confirmQueue.shift() ?? true,
    onShowModal: (d) => queueMicrotask(() => d.close(modalDecision == "proceed" ? "proceed" : "")),
    fetch: async (url, init) => {
      const s = String(url);
      if (s.startsWith("/api/news/rows")) {
        rowRequests.push(s);
        return new Response(JSON.stringify({ rows: { "rule:github_org:acme": { html: "@rule:new", sort: "1:acme" } } }), { status: 200 });
      }
      toolCalls.push({ name: s.split("/").pop()!, args: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return nextResp();
    },
  });
  try {
    const publicHint = el("p", { id: "public-hint" });
    const rulesHint = el("p", { id: "rules-hint" });
    const kindSel = el("select", { name: "kind", value: "workspace" }, [
      el("option", { value: "workspace", data: { placeholder: "example.com" } }),
      el("option", { value: "github_org", data: { placeholder: "my-org" } }),
      el("option", { value: "custom" }),
    ]);
    const valInput = el("input", { name: "value", value: "", placeholder: "example.com", attrs: { list: "suggest-workspace" } });
    const ruleForm = el("form", { className: "add-rule" }, [kindSel, valInput]);
    const initialRule = makeRuleRow("7", "rule:workspace:old.example.com", "0:old.example.com");
    const rulesList = el(
      "ol",
      {
        className: "rules",
        data: { liveKind: "rule", liveView: "access", liveOrder: "asc", liveAt: String(BASE_NOW) },
      },
      [initialRule]
    );
    const everyoneOl = el("ol", { data: { liveKind: "setting", liveView: "access", liveOrder: "asc", liveAt: String(BASE_NOW) } });
    env.body.append(makeSaveStateEl(), publicHint, rulesHint, ruleForm, rulesList, el("section", { className: "everyone" }, [everyoneOl]));

    adminAccess();

    kindSel.value = "github_org";
    kindSel.dispatch("change");
    const afterOrg = [valInput.placeholder, valInput.getAttribute("list")];
    kindSel.value = "custom";
    kindSel.dispatch("change");
    const afterCustom = [valInput.placeholder, valInput.getAttribute("list")];
    kindSel.value = "workspace";
    kindSel.dispatch("change");
    checkEq(
      bad,
      "kind-select-updates-placeholder-and-list",
      [afterOrg, afterCustom],
      [
        ["my-org", "suggest-github_org"],
        ["", "suggest-custom"],
      ]
    );

    // Submit add-rule: synchronous "Adding…", 428 Cancel keeps input & does not refresh
    valInput.value = "  example.com  ";
    modalDecision = "cancel";
    nextResp = () => new Response(JSON.stringify({ error: "Usernames change" }), { status: 428 });
    const ev1 = ruleForm.dispatch("submit");
    const addingText = rulesHint.textContent;
    await flush(30);
    checkEq(
      bad,
      "add-rule-428-cancel-keeps-input",
      [addingText, ev1.defaultPrevented, valInput.value, rulesHint.textContent, rowRequests.length, toolCalls[0]],
      ["Adding…", true, "  example.com  ", "", 0, { name: "set_access", args: { action: "add", kind: "workspace", value: "example.com" } }]
    );

    // Non-rule result (missing "kind") does not clear value or refresh
    nextResp = () => new Response(JSON.stringify({ result: { note: "already exists" } }), { status: 200 });
    ruleForm.dispatch("submit");
    await flush(30);
    checkEq(bad, "add-rule-without-kind-no-refresh", [valInput.value, rowRequests.length], ["  example.com  ", 0]);

    // Happy path clears value & refreshes rule:<kind>:<value>
    nextResp = () => new Response(JSON.stringify({ result: { kind: "workspace", value: "example.com" } }), { status: 200 });
    ruleForm.dispatch("submit");
    await flush(30);
    checkEq(
      bad,
      "add-rule-happy-clears-and-refreshes",
      [valInput.value, rulesHint.textContent, rowRequests.at(-1)?.includes("rule%3Aworkspace%3Aexample.com")],
      ["", "", true]
    );

    // Server error sets red rulesHint
    valInput.value = "bad";
    nextResp = () => new Response(JSON.stringify({ error: "Invalid domain" }), { status: 400 });
    ruleForm.dispatch("submit");
    await flush(30);
    checkEq(bad, "add-rule-error-sets-hint", [rulesHint.textContent, rulesHint.classList.contains("error")], ["Invalid domain", true]);

    // Remove rule: confirm Cancel does nothing
    const rmBtn = initialRule.querySelector(".remove-rule")!;
    const callsBeforeRm = toolCalls.length;
    rmBtn.dispatch("click");
    await flush();
    checkEq(
      bad,
      "remove-rule-confirm-cancel",
      [toolCalls.length - callsBeforeRm, env.confirms[0]?.includes("Remove this rule")],
      [0, true]
    );

    // Remove rule: 428 Cancel no refresh; OK refreshes li.dataset.live; error shows red hint
    const rowsBeforeRm = rowRequests.length;
    modalDecision = "cancel";
    nextResp = () => new Response(JSON.stringify({ error: "Warn" }), { status: 428 });
    rmBtn.dispatch("click");
    await flush(30);
    checkEq(
      bad,
      "remove-rule-428-cancel-no-refresh",
      [rowRequests.length - rowsBeforeRm, toolCalls.at(-1)],
      [0, { name: "set_access", args: { action: "remove", id: 7 } }]
    );

    nextResp = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    rmBtn.dispatch("click");
    await flush(30);
    checkEq(bad, "remove-rule-ok-refreshes-live-key", [rowRequests.at(-1)?.includes("rule%3Aworkspace%3Aold.example.com")], [true]);

    nextResp = () => new Response(JSON.stringify({ error: "Cannot remove" }), { status: 500 });
    rmBtn.dispatch("click");
    await flush(30);
    checkEq(bad, "remove-rule-error-sets-hint", [rulesHint.textContent, rulesHint.classList.contains("error")], ["Cannot remove", true]);

    // Live-inserted rule row is wired automatically
    env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "rule:github_org:acme", v: 1 }] }) });
    await flush(30);
    const liveRule = rulesList.querySelector('[data-live="rule:github_org:acme"]')!;
    nextResp = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    liveRule.querySelector(".remove-rule")!.dispatch("click");
    await flush(30);
    checkEq(bad, "live-inserted-rule-row-wired", toolCalls.at(-1), { name: "set_access", args: { action: "remove", id: 99 } });
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<{ scenario: AccessScenario }, { scenario: AccessScenario }, null>({
  id: "client.admin.access-page",
  owns: ["client/admin/access.ts"],
  law: {
    id: "client.admin.access-page.law",
    statement:
      "adminAccess wires anyone_sign_in and public_sharing switches with 428 proceeds and gated/ungated confirm prompts, handles add-rule kind/placeholder/list/submit and remove-rule confirm/error, and re-wires rows delivered by liveList.",
    authority: "client/admin/access.ts",
  },
  histories: {
    fixed: [
      { name: "switches-and-proceeds", history: { scenario: "switchesAndProceeds" } },
      { name: "rules-form-and-remove", history: { scenario: "rulesFormAndRemove" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runAccessScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin.access-page.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-public-cancel-still-saving",
      law: "client.admin.access-page.law",
      difference: /public-ungated-cancel-reverts/,
      history: "switches-and-proceeds",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["public-ungated-cancel-reverts: got [true]"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: client/admin/users.ts
// ============================================================================

const UsersScenarioSchema = Schema.Literals(["addAndRemoveUsers", "roleAutosaveAndSelfDemote"]);
type UsersScenario = typeof UsersScenarioSchema.Type;

function makeUserRow(opts: {
  login?: string;
  person?: string;
  role: string;
  title?: string;
  withRemove?: boolean;
  withAriaLabel?: boolean;
  dateTime?: string;
}): El {
  const live = opts.login ? `user:${opts.login}` : `person:${opts.person}`;
  const sel = el(
    "select",
    {
      className: "role",
      value: opts.role,
      attrs: opts.withAriaLabel === false ? undefined : { "aria-label": `Role for ${opts.login ?? opts.person}` },
    },
    [el("option", { value: "admin" }), el("option", { value: "user" })]
  );
  const kids: El[] = [];
  if (opts.title !== undefined) kids.push(el("span", { className: "title", text: opts.title }));
  if (opts.dateTime) kids.push(el("time", { dateTime: opts.dateTime, text: "raw" }));
  kids.push(sel);
  if (opts.withRemove) kids.push(el("button", { type: "button", className: "act remove" }));
  return el(
    "li",
    { data: { ...(opts.login ? { login: opts.login } : { person: opts.person! }), live, sort: opts.login ?? `~${opts.person}` } },
    kids
  );
}

async function runUsersScenario(scenario: UsersScenario): Promise<string[]> {
  const bad: string[] = [];
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  const rowKeys: string[] = [];
  let nextResp: () => Response = () => new Response(JSON.stringify({ result: {} }), { status: 200 });
  const confirmQueue: boolean[] = [];
  const tsSeen = new Date(BASE_NOW - 300_000).toISOString();
  const templates = new Map<string, () => El>([
    ["@user:carol", () => makeUserRow({ login: "carol", role: "user", title: "carol", dateTime: tsSeen })],
    ["@person:42", () => makeUserRow({ person: "42", role: "user", title: "dave@example.com", withRemove: true })],
  ]);

  const env = mountEnv({
    templates,
    confirm: () => confirmQueue.shift() ?? true,
    fetch: async (url, init) => {
      const s = String(url);
      if (s.startsWith("/api/news/rows")) {
        const k = new URL(s, "https://example.com").searchParams.get("keys") ?? "";
        rowKeys.push(k);
        const rows: Record<string, { html: string; sort: string }> = {};
        if (k.includes("user:carol")) rows["user:carol"] = { html: "@user:carol", sort: "carol" };
        if (k.includes("person:42") && scenario == "roleAutosaveAndSelfDemote") rows["person:42"] = { html: "@person:42", sort: "~42" };
        return new Response(JSON.stringify({ rows }), { status: 200 });
      }
      toolCalls.push({ name: s.split("/").pop()!, args: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return nextResp();
    },
  });

  try {
    const saveEl = makeSaveStateEl();
    const hint = el("p", { id: "users-hint" });
    const provSel = el("select", { name: "provider", value: "github" }, [
      el("option", { value: "github", data: { placeholder: "a GitHub login" } }),
      el("option", { value: "google", data: { placeholder: "someone@example.com" } }),
      el("option", { value: "other" }),
    ]);
    const handleIn = el("input", { name: "handle", value: "", placeholder: "a GitHub login" });
    const roleIn = el("select", { name: "role", value: "user" }, [el("option", { value: "user" }), el("option", { value: "admin" })]);
    const addForm = el("form", { className: "add-user" }, [provSel, handleIn, roleIn]);

    const meRow = makeUserRow({ login: "alice", role: "admin", title: "alice" });
    const bobRow = makeUserRow({ login: "bob", role: "admin", title: "bob" });
    const inviteNamed = makeUserRow({ person: "42", role: "user", title: "dave@example.com", withRemove: true });
    const inviteUnnamed = makeUserRow({ person: "43", role: "user", withRemove: true, withAriaLabel: false });
    const list = el(
      "ol",
      {
        className: "users",
        data: { liveKind: "user person", liveView: "users", liveOrder: "asc", liveAt: String(BASE_NOW) },
      },
      [meRow, bobRow, inviteNamed, inviteUnnamed]
    );

    env.body.append(saveEl, hint, addForm, list);
    adminUsers({ me: "alice" });

    if (scenario == "addAndRemoveUsers") {
      provSel.value = "google";
      provSel.dispatch("change");
      const phGoogle = handleIn.placeholder;
      provSel.value = "other";
      provSel.dispatch("change");
      const phOther = handleIn.placeholder;
      provSel.value = "github";
      provSel.dispatch("change");
      checkEq(bad, "provider-placeholder-updates", [phGoogle, phOther], ["someone@example.com", ""]);

      // Add user returning note: synchronous "Adding…", non-error note, keeps handle, no refresh
      handleIn.value = "  bob  ";
      nextResp = () => new Response(JSON.stringify({ result: { note: "Already a user." } }), { status: 200 });
      const ev = addForm.dispatch("submit");
      const addingText = hint.textContent;
      await flush(30);
      checkEq(
        bad,
        "add-user-note-keeps-handle-and-no-refresh",
        [addingText, ev.defaultPrevented, hint.textContent, hint.classList.contains("error"), handleIn.value, rowKeys.length, toolCalls[0]],
        [
          "Adding…",
          true,
          "Already a user.",
          false,
          "  bob  ",
          0,
          { name: "set_user", args: { action: "add", provider: "github", handle: "bob", role: "user" } },
        ]
      );

      // Add user returning existing user: exact keys="user:carol" (no bogus person:undefined!)
      nextResp = () => new Response(JSON.stringify({ result: { user: { login: "carol" } } }), { status: 200 });
      addForm.dispatch("submit");
      await flush(30);
      checkEq(
        bad,
        "add-user-existing-refreshes-only-user-and-clears-handle",
        [hint.textContent, handleIn.value, rowKeys.at(-1)],
        ["", "", "user:carol"]
      );

      // Add user returning waiting person: exact keys="person:55" (no bogus user:undefined!)
      handleIn.value = "new@example.com";
      nextResp = () => new Response(JSON.stringify({ result: { person: { person: 55 } } }), { status: 200 });
      addForm.dispatch("submit");
      await flush(30);
      checkEq(bad, "add-user-person-refreshes-only-person", [handleIn.value, rowKeys.at(-1)], ["", "person:55"]);

      // Add user returning non-object person field does not crash or refresh bogus key
      const keysBeforePrim = rowKeys.length;
      handleIn.value = "prim";
      nextResp = () => new Response(JSON.stringify({ result: { person: "not-object" } }), { status: 200 });
      addForm.dispatch("submit");
      await flush(30);
      checkEq(bad, "add-user-non-object-person-ignored", [handleIn.value, rowKeys.length - keysBeforePrim], ["", 0]);

      // Add user error shows red hint & keeps handle
      handleIn.value = "bad";
      nextResp = () => new Response(JSON.stringify({ error: "Not found" }), { status: 400 });
      addForm.dispatch("submit");
      await flush(30);
      checkEq(
        bad,
        "add-user-error-sets-red-hint",
        [hint.textContent, hint.classList.contains("error"), handleIn.value],
        ["Not found", true, "bad"]
      );

      // Remove invite: Cancel no-ops; OK refreshes exact person:42; unnamed falls back to "this person"
      confirmQueue.push(false, true, true);
      const callsBeforeRm = toolCalls.length;
      inviteNamed.querySelector(".remove")!.dispatch("click");
      await flush();
      checkEq(
        bad,
        "remove-invite-cancel-no-call",
        [toolCalls.length - callsBeforeRm, env.confirms.at(-1)?.includes("dave@example.com")],
        [0, true]
      );

      nextResp = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      inviteNamed.querySelector(".remove")!.dispatch("click");
      const removingText = hint.textContent;
      await flush(30);
      checkEq(
        bad,
        "remove-invite-ok-refreshes-and-keeps-handle",
        [removingText, toolCalls.at(-1), rowKeys.at(-1), handleIn.value],
        ["Removing…", { name: "set_user", args: { action: "remove", person: 42 } }, "person:42", "bad"]
      );

      inviteUnnamed.querySelector(".remove")!.dispatch("click");
      await flush(30);
      checkEq(
        bad,
        "remove-invite-unnamed-fallback-prompt",
        [env.confirms.at(-1)?.includes("this person"), toolCalls.at(-1)],
        [true, { name: "set_user", args: { action: "remove", person: 43 } }]
      );

      const carolRow = list.querySelector('[data-live="user:carol"]')!;
      const carolTime = carolRow.querySelector("time[datetime]")!;
      checkEq(bad, "live-user-row-runs-times", carolTime.textContent, timeAgo(Date.parse(tsSeen)));
      return bad;
    }

    // roleAutosaveAndSelfDemote
    const meRole = meRow.querySelector("select.role")!;
    const bobRole = bobRow.querySelector("select.role")!;
    const inviteRole = inviteNamed.querySelector("select.role")!;
    const unnamedRole = inviteUnnamed.querySelector("select.role")!;

    // 1) Other admin role change with empty note ("") succeeds cleanly, no confirm, refreshes exact "user:bob"
    nextResp = () => new Response(JSON.stringify({ result: { note: "" } }), { status: 200 });
    bobRole.value = "user";
    bobRole.dispatch("change");
    await flush(30);
    checkEq(
      bad,
      "other-admin-demote-no-confirm-and-empty-note-ok",
      [env.confirms.length, toolCalls[0], rowKeys.at(-1), bobRole.hasAttribute("aria-invalid"), saveEl.dataset.at],
      [0, { name: "set_user", args: { action: "role", login: "bob", role: "user" } }, "user:bob", false, "saving"]
    );
    await env.clock.advance(400);

    // 2) Waiting person role change with non-empty note: treated as refusal, shows red hint & save-card label, NO refresh
    const keysBeforeRefuse = rowKeys.length;
    nextResp = () => new Response(JSON.stringify({ result: { note: "Invite already accepted." } }), { status: 200 });
    inviteRole.value = "admin";
    inviteRole.dispatch("change");
    await flush(30);
    checkEq(
      bad,
      "person-role-note-is-refusal-with-label-no-refresh",
      [
        toolCalls[1],
        hint.textContent,
        hint.classList.contains("error"),
        inviteRole.hasAttribute("aria-invalid"),
        saveCardTitles(saveEl).some((t) => t.includes("Role for 42")),
        rowKeys.length - keysBeforeRefuse,
      ],
      [{ name: "set_user", args: { action: "role", person: 42, role: "admin" } }, "Invite already accepted.", true, true, true, 0]
    );

    // Live replacement of person:42 clears its error via mark.set(live, "saved")
    inviteNamed.removeAttribute("data-unsaved");
    env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "person:42", v: 1 }] }) });
    await flush(30);
    checkEq(bad, "live-person-rewire-resets-save-mark", saveEl.dataset.at, "saved");

    // 3) Row without aria-label falls back to "Role" in save-card on refusal
    nextResp = () => new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
    unnamedRole.value = "admin";
    unnamedRole.dispatch("change");
    await flush(30);
    checkEq(
      bad,
      "role-missing-aria-label-uses-fallback",
      saveCardTitles(saveEl).some((t) => t.includes("Role")),
      true
    );
    unnamedRole.value = "user";
    unnamedRole.dispatch("change");
    await flush(30);

    // 4) Self-demotion: Cancel reverts role to "admin" without calling set_user
    confirmQueue.push(false);
    const callsBeforeSelf = toolCalls.length;
    meRole.value = "user";
    meRole.dispatch("change");
    await flush(30);
    checkEq(
      bad,
      "self-demote-cancel-reverts",
      [meRole.value, toolCalls.length - callsBeforeSelf, env.confirms.at(-1)?.includes("Stop being an admin")],
      ["admin", 0, true]
    );

    // 5) Self-demotion confirmed but refused by server (e.g. last admin): role stays "user", error shown.
    //    Reverting own dropdown BACK to "admin" MUST NOT ask "Stop being an admin?" and MUST clear error!
    confirmQueue.push(true);
    nextResp = () => new Response(JSON.stringify({ error: "You are the last admin." }), { status: 400 });
    meRole.value = "user";
    meRole.dispatch("change");
    await flush(30);
    checkEq(
      bad,
      "self-demote-refused-keeps-choice-and-shows-error",
      [meRole.value, hint.textContent, meRole.hasAttribute("aria-invalid")],
      ["user", "You are the last admin.", true]
    );

    const confirmsBeforeRevert = env.confirms.length;
    const callsBeforeRevert = toolCalls.length;
    meRole.value = "admin";
    meRole.dispatch("change");
    await flush(30);
    checkEq(
      bad,
      "revert-self-back-to-admin-no-confirm",
      [
        env.confirms.length - confirmsBeforeRevert,
        toolCalls.length - callsBeforeRevert,
        meRole.value,
        hint.textContent,
        meRole.hasAttribute("aria-invalid"),
      ],
      [0, 0, "admin", "", false]
    );
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<{ scenario: UsersScenario }, { scenario: UsersScenario }, null>({
  id: "client.admin.users-page",
  owns: ["client/admin/users.ts"],
  law: {
    id: "client.admin.users-page.law",
    statement:
      "adminUsers updates provider placeholders, routes add/remove/role set_user actions (handling note refusals, user/person refreshes, and invite confirm fallbacks), prompts self-demotion only when leaving admin (never when reverting back to admin), and wires live rows with times().",
    authority: "client/admin/users.ts",
  },
  histories: {
    fixed: [
      { name: "add-and-remove-users", history: { scenario: "addAndRemoveUsers" } },
      { name: "role-autosave-and-self-demote", history: { scenario: "roleAutosaveAndSelfDemote" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runUsersScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin.users-page.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-revert-to-admin-prompting-stop-being-admin",
      law: "client.admin.users-page.law",
      difference: /revert-self-back-to-admin-no-confirm/,
      history: "role-autosave-and-self-demote",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["revert-self-back-to-admin-no-confirm: got [1,0]"] } : o)),
    },
  ],
  determinism: true,
});
