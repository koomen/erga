// Oracles for three admin pages, each kept because it holds a fix:
//   - `client.admin.users-page` (client/admin/users.ts): no second prompt when a role goes back to admin after a refusal.
//   - `client.admin.deploy-page` (./admin-agents-deploy.ts).
//   - `client.admin.settings-page` (./admin-settings-feedback.ts).

import { Schema } from "effect";
// Trap: tsc -p . reads the client's files only through imports like these. The client's files that the oracles load
// read window.ergaView, window.ergaAgentPanel and window.ergaAgent, which these three files declare: without the
// lines the typecheck fails.
import type {} from "../../../client/admin/admin.ts";
import type {} from "../../../client/agent/person-agent.ts";
import type {} from "../../../client/inline/agent-toggle.ts";
import adminUsers from "../../../client/admin/users.ts";
import { timeAgo } from "../../../shared/time.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import "./admin-agents-deploy.ts";
import "./admin-settings-feedback.ts";
import { BASE_NOW, checkEq, type El, el, flush, makeSaveStateEl, mountEnv, saveCardTitles } from "./admin-dom-harness.ts";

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
