// Oracles for three admin pages:
//   - `client.admin.users-page` (client/admin/users.ts): `/admin/access` people, two lists (the listed people, the
//     admins), each with its own form (Add user: role user; Add admin: role admin) and a Remove on each row (an
//     invite; a listed user; an admin, who becomes a user).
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
import { BASE_NOW, checkEq, type El, el, flush, makeSaveStateEl, mountEnv } from "./admin-dom-harness.ts";

// ============================================================================
// client/admin/users.ts
// ============================================================================

const UsersScenarioSchema = Schema.Literals(["addToEachList", "removeFromEachList"]);
type UsersScenario = typeof UsersScenarioSchema.Type;

function makeUserRow(opts: { login?: string; person?: string; title?: string; dateTime?: string }): El {
  const live = opts.login ? `user:${opts.login}` : `person:${opts.person}`;
  const kids: El[] = [];
  if (opts.title !== undefined) kids.push(el("span", { className: "title", text: opts.title }));
  if (opts.dateTime) kids.push(el("time", { dateTime: opts.dateTime, text: "raw" }));
  kids.push(el("button", { type: "button", className: "act remove" }));
  return el(
    "li",
    { data: { ...(opts.login ? { login: opts.login } : { person: opts.person! }), live, sort: opts.login ?? `~${opts.person}` } },
    kids
  );
}

/** One list of the Access page's people, with the form that adds to it (server/admin/users.ts): the listed people, or the admins. */
function makeUsersSection(of: "people" | "admins", rows: El[]) {
  const provSel = el("select", { name: "provider", value: "github" }, [
    el("option", { value: "github", data: { placeholder: "a GitHub login" } }),
    el("option", { value: "google", data: { placeholder: "someone@example.com" } }),
    el("option", { value: "other" }),
  ]);
  const handleIn = el("input", { name: "handle", value: "", placeholder: "a GitHub login" });
  const addForm = el("form", { className: "add-user", data: { role: of == "admins" ? "admin" : "user" } }, [provSel, handleIn]);
  const hint = el("p", { className: "hint" });
  const list = el(
    "ol",
    { className: "users", data: { liveKind: "user person", liveView: of, liveOrder: "asc", liveAt: String(BASE_NOW) } },
    rows
  );
  const section = el(of == "admins" ? "section" : "div", { className: of == "admins" ? "users-section admins" : "users-section" }, [
    addForm,
    hint,
    list,
  ]);
  /** Who has a row in the list (in a fixed order: a row's place is live-rows' own law). */
  const logins = () => list.children.map((li) => li.dataset.login ?? `#${li.dataset.person}`).sort();
  return { section, provSel, handleIn, addForm, hint, list, logins };
}

async function runUsersScenario(scenario: UsersScenario): Promise<string[]> {
  const bad: string[] = [];
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  /** Each ask for rows, as "<view> <keys>". */
  const rowAsks: string[] = [];
  let nextResp: () => Response = () => new Response(JSON.stringify({ result: {} }), { status: 200 });
  const confirmQueue: boolean[] = [];
  const tsSeen = new Date(BASE_NOW - 300_000).toISOString();
  /** The rows the server has, by list: a key that is not there answers null (the row goes). */
  const rowsNow: Record<"people" | "admins", Record<string, string>> = { people: {}, admins: {} };
  const templates = new Map<string, () => El>([
    ["@user:carol", () => makeUserRow({ login: "carol", title: "carol", dateTime: tsSeen })],
    ["@user:bob", () => makeUserRow({ login: "bob", title: "bob" })],
    ["@user:erin", () => makeUserRow({ login: "erin", title: "erin" })],
    ["@person:55", () => makeUserRow({ person: "55", title: "new@example.com" })],
    ["@person:56", () => makeUserRow({ person: "56", title: "admin@example.com" })],
  ]);

  const env = mountEnv({
    templates,
    confirm: () => confirmQueue.shift() ?? true,
    fetch: async (url, init) => {
      const s = String(url);
      if (s.startsWith("/api/news/rows")) {
        const q = new URL(s, "https://example.com").searchParams;
        const view = q.get("view") as "people" | "admins";
        const keys = (q.get("keys") ?? "").split(",");
        rowAsks.push(`${view} ${keys.join(",")}`);
        const rows = Object.fromEntries(
          keys.map((k) => [k, rowsNow[view][k] ? { html: rowsNow[view][k], sort: k.replace(/^user:/, "").replace(/^person:/, "~") } : null])
        );
        return new Response(JSON.stringify({ rows }), { status: 200 });
      }
      toolCalls.push({ name: s.split("/").pop()!, args: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return nextResp();
    },
  });

  try {
    const carolRow = makeUserRow({ login: "carol", title: "carol" });
    const inviteNamed = makeUserRow({ person: "42", title: "dave@example.com" });
    const inviteUnnamed = makeUserRow({ person: "43" });
    const meRow = makeUserRow({ login: "alice", title: "alice" });
    const bobRow = makeUserRow({ login: "bob", title: "bob" });
    const inviteAdmin = makeUserRow({ person: "44", title: "frank@example.com" });
    const people = makeUsersSection("people", [carolRow, inviteNamed, inviteUnnamed]);
    const admins = makeUsersSection("admins", [meRow, bobRow, inviteAdmin]);
    env.body.append(makeSaveStateEl(), people.section, admins.section);
    adminUsers({ me: "alice" });
    const hints = () => [
      people.hint.textContent,
      people.hint.classList.contains("error"),
      admins.hint.textContent,
      admins.hint.classList.contains("error"),
    ];

    if (scenario == "addToEachList") {
      // Each form's provider shows its own placeholder
      people.provSel.value = "google";
      people.provSel.dispatch("change");
      const phGoogle = [people.handleIn.placeholder, admins.handleIn.placeholder];
      people.provSel.value = "other";
      people.provSel.dispatch("change");
      const phOther = people.handleIn.placeholder;
      people.provSel.value = "github";
      people.provSel.dispatch("change");
      admins.provSel.value = "google";
      admins.provSel.dispatch("change");
      checkEq(
        bad,
        "provider-placeholder-updates-in-its-own-form",
        [phGoogle, phOther, people.handleIn.placeholder, admins.handleIn.placeholder],
        [["someone@example.com", "a GitHub login"], "", "a GitHub login", "someone@example.com"]
      );
      admins.provSel.value = "github";
      admins.provSel.dispatch("change");

      // Add user (the people's form) adds with the role user: synchronous "Adding…" under that form; the server's note shows, not as an error
      people.handleIn.value = "  alice  ";
      nextResp = () => new Response(JSON.stringify({ result: { note: "alice is already an admin." } }), { status: 200 });
      const ev = people.addForm.dispatch("submit");
      const addingText = hints();
      await flush(30);
      checkEq(
        bad,
        "add-user-sends-role-user-and-shows-note",
        [addingText, ev.defaultPrevented, hints(), rowAsks.length, toolCalls],
        [
          ["Adding…", false, "", false],
          true,
          ["alice is already an admin.", false, "", false],
          0,
          [{ name: "set_user", args: { action: "add", provider: "github", handle: "alice", role: "user" } }],
        ]
      );

      // Add user returning an account: each list asks for its row ("user:erin", no bogus person:undefined), and it comes into the people's list
      rowsNow.people["user:erin"] = "@user:erin";
      people.handleIn.value = "erin";
      nextResp = () => new Response(JSON.stringify({ result: { user: { login: "erin" } } }), { status: 200 });
      people.addForm.dispatch("submit");
      await flush(40);
      checkEq(
        bad,
        "add-user-existing-refreshes-only-user-and-clears-handle",
        [hints(), people.handleIn.value, rowAsks, people.logins(), admins.logins()],
        [["", false, "", false], "", ["people user:erin", "admins user:erin"], ["#42", "#43", "carol", "erin"], ["#44", "alice", "bob"]]
      );

      // Add user returning a waiting person: exact keys "person:55" (no bogus user:undefined), and the invite comes into the people's list
      rowsNow.people["person:55"] = "@person:55";
      people.handleIn.value = "new@example.com";
      nextResp = () => new Response(JSON.stringify({ result: { person: { person: 55 } } }), { status: 200 });
      people.addForm.dispatch("submit");
      await flush(40);
      checkEq(
        bad,
        "add-user-person-refreshes-only-person",
        [people.handleIn.value, rowAsks.slice(2), people.logins()],
        ["", ["people person:55", "admins person:55"], ["#42", "#43", "#55", "carol", "erin"]]
      );

      // Add user returning non-object person field does not crash or refresh bogus key
      const asksBeforePrim = rowAsks.length;
      people.handleIn.value = "prim";
      nextResp = () => new Response(JSON.stringify({ result: { person: "not-object" } }), { status: 200 });
      people.addForm.dispatch("submit");
      await flush(30);
      checkEq(bad, "add-user-non-object-person-ignored", [people.handleIn.value, rowAsks.length - asksBeforePrim], ["", 0]);

      // Add user error shows red hint under its own form & keeps handle
      people.handleIn.value = "bad";
      nextResp = () => new Response(JSON.stringify({ error: "Not found" }), { status: 400 });
      people.addForm.dispatch("submit");
      await flush(30);
      checkEq(bad, "add-user-error-sets-red-hint", [hints(), people.handleIn.value], [["Not found", true, "", false], "bad"]);

      // Add admin (the admins' form) adds with the role admin, says so under its own form, and the row comes into the admins' list
      rowsNow.admins["person:56"] = "@person:56";
      const callsBeforeAdmin = toolCalls.length;
      admins.handleIn.value = " admin@example.com ";
      admins.provSel.value = "google";
      nextResp = () => new Response(JSON.stringify({ result: { person: { person: 56 } } }), { status: 200 });
      const evAdmin = admins.addForm.dispatch("submit");
      const addingAdmin = hints();
      await flush(40);
      checkEq(
        bad,
        "add-admin-sends-role-admin",
        [
          addingAdmin,
          evAdmin.defaultPrevented,
          toolCalls.slice(callsBeforeAdmin),
          hints(),
          admins.handleIn.value,
          people.handleIn.value,
          admins.logins(),
          people.logins(),
        ],
        [
          ["Not found", true, "Adding…", false],
          true,
          [{ name: "set_user", args: { action: "add", provider: "google", handle: "admin@example.com", role: "admin" } }],
          ["Not found", true, "", false],
          "",
          "bad",
          ["#44", "#56", "alice", "bob"],
          ["#42", "#43", "#55", "carol", "erin"],
        ]
      );
      // An account made an admin leaves the people's list and comes into the admins'
      delete rowsNow.people["user:erin"];
      rowsNow.admins["user:erin"] = "@user:erin";
      admins.handleIn.value = "erin";
      nextResp = () => new Response(JSON.stringify({ result: { user: { login: "erin" } } }), { status: 200 });
      admins.addForm.dispatch("submit");
      await flush(40);
      checkEq(
        bad,
        "add-admin-moves-a-listed-user",
        [people.logins(), admins.logins()],
        [
          ["#42", "#43", "#55", "carol"],
          ["#44", "#56", "alice", "bob", "erin"],
        ]
      );
      return bad;
    }

    // removeFromEachList
    const remove = async (row: El) => {
      row.querySelector(".remove")!.dispatch("click");
      await flush(40);
    };
    const ok = () => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });

    // Remove on an invite: Cancel no-ops; OK sends remove with the person, and the row goes
    confirmQueue.push(false, true, true);
    await remove(inviteNamed);
    checkEq(
      bad,
      "remove-invite-cancel-no-call",
      [toolCalls.length, env.confirms.at(-1)?.includes("Remove the invite of dave@example.com"), people.logins()],
      [0, true, ["#42", "#43", "carol"]]
    );

    nextResp = ok;
    people.handleIn.value = "typed";
    inviteNamed.querySelector(".remove")!.dispatch("click");
    const removingText = hints();
    await flush(40);
    checkEq(
      bad,
      "remove-invite-ok-sends-person-and-row-goes",
      [removingText, toolCalls, rowAsks, people.logins(), people.handleIn.value, hints()],
      [
        ["Removing…", false, "", false],
        [{ name: "set_user", args: { action: "remove", person: 42 } }],
        ["people person:42", "admins person:42"],
        ["#43", "carol"],
        "typed",
        ["", false, "", false],
      ]
    );

    await remove(inviteUnnamed);
    checkEq(
      bad,
      "remove-invite-unnamed-fallback-prompt",
      [env.confirms.at(-1)?.includes("this person"), toolCalls.at(-1)],
      [true, { name: "set_user", args: { action: "remove", person: 43 } }]
    );

    // (An invited admin's Remove deletes the invite too, and says so under the admins' form.)
    confirmQueue.push(true);
    await remove(inviteAdmin);
    checkEq(
      bad,
      "remove-invited-admin-sends-person",
      [env.confirms.at(-1)?.includes("Remove the invite of frank@example.com"), toolCalls.at(-1), admins.logins()],
      [true, { name: "set_user", args: { action: "remove", person: 44 } }, ["alice", "bob"]]
    );

    // Remove on a listed user: Cancel no-ops; OK sends remove with the login (never a role), and the row goes
    confirmQueue.push(false, true);
    const callsBeforeUser = toolCalls.length;
    await remove(carolRow);
    checkEq(
      bad,
      "remove-listed-user-cancel-no-call",
      [toolCalls.length - callsBeforeUser, env.confirms.at(-1), people.logins()],
      [0, "Remove carol from the list? While only these people can sign in, they can't any more.", ["carol"]]
    );
    await remove(carolRow);
    checkEq(
      bad,
      "remove-listed-user-sends-login-and-row-goes",
      [toolCalls.slice(callsBeforeUser), rowAsks.at(-2), rowAsks.at(-1), people.logins()],
      [[{ name: "set_user", args: { action: "remove", login: "carol" } }], "people user:carol", "admins user:carol", []]
    );

    // Remove on another admin: no question; the role becomes user, and the person goes from the admins to the listed people
    rowsNow.people["user:bob"] = "@user:bob";
    const confirmsBeforeBob = env.confirms.length;
    const callsBeforeBob = toolCalls.length;
    await remove(bobRow);
    checkEq(
      bad,
      "remove-admin-sends-role-user-and-moves-row",
      [env.confirms.length - confirmsBeforeBob, toolCalls.slice(callsBeforeBob), admins.logins(), people.logins()],
      [0, [{ name: "set_user", args: { action: "role", login: "bob", role: "user" } }], ["alice"], ["bob"]]
    );
    // (There, the row's Remove is a listed user's.)
    confirmQueue.push(true);
    delete rowsNow.people["user:bob"];
    await remove(people.list.querySelector('[data-live="user:bob"]')!);
    checkEq(
      bad,
      "moved-row-is-wired-as-a-listed-user",
      [env.confirms.at(-1)?.includes("Remove bob from the list?"), toolCalls.at(-1), people.logins()],
      [true, { name: "set_user", args: { action: "remove", login: "bob" } }, []]
    );

    // Remove on one's own admin row asks first: Cancel no-ops
    confirmQueue.push(false);
    const callsBeforeSelf = toolCalls.length;
    await remove(meRow);
    checkEq(
      bad,
      "self-demote-cancel-no-call",
      [toolCalls.length - callsBeforeSelf, env.confirms.at(-1)?.includes("Stop being an admin"), admins.logins()],
      [0, true, ["alice"]]
    );
    // Confirmed but refused by the server (the last admin): the row stays, with the reason under the admins' form
    confirmQueue.push(true);
    rowsNow.admins["user:alice"] = "@user:alice";
    nextResp = () => new Response(JSON.stringify({ error: "You are the last admin." }), { status: 403 });
    const asksBeforeRefused = rowAsks.length;
    await remove(meRow);
    checkEq(
      bad,
      "self-demote-refused-keeps-row-and-shows-error",
      [toolCalls.at(-1), hints(), admins.logins(), rowAsks.length - asksBeforeRefused],
      [
        { name: "set_user", args: { action: "role", login: "alice", role: "user" } },
        ["", false, "You are the last admin.", true],
        ["alice"],
        0,
      ]
    );

    // A row that comes in live is wired, and its times are shown
    rowsNow.people["user:carol"] = "@user:carol";
    env.ws()!.onmessage!({ data: JSON.stringify({ changed: [{ key: "user:carol", v: 1 }] }) });
    await flush(40);
    const liveCarol = people.list.querySelector('[data-live="user:carol"]')!;
    checkEq(bad, "live-user-row-runs-times", liveCarol.querySelector("time[datetime]")!.textContent, timeAgo(Date.parse(tsSeen)));
    confirmQueue.push(true);
    nextResp = ok;
    delete rowsNow.people["user:carol"];
    await remove(liveCarol);
    checkEq(
      bad,
      "live-inserted-row-wired",
      [toolCalls.at(-1), people.logins()],
      [{ name: "set_user", args: { action: "remove", login: "carol" } }, []]
    );
    // No row ever makes someone an admin: that is the admins' form alone
    checkEq(
      bad,
      "rows-never-send-role-admin",
      toolCalls.some((c) => c.args.role == "admin" || c.args.action == "add"),
      false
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
      "adminUsers wires each list of the Access page with its own form and hint: Add user adds with the role user and Add admin with the role admin (provider placeholders, notes, user/person refreshes, errors under the form that made them); a row's Remove deletes an invite by its person, takes a listed user off the list by their login, and makes an admin a user (asking first only for oneself), each after its own confirm; rows move between the lists as the server has them, and rows that come in live are wired with times().",
    authority: "client/admin/users.ts",
  },
  histories: {
    fixed: [
      { name: "add-to-each-list", history: { scenario: "addToEachList" } },
      { name: "remove-from-each-list", history: { scenario: "removeFromEachList" } },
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
      name: "catches-admin-removed-with-remove-login",
      law: "client.admin.users-page.law",
      difference: /remove-admin-sends-role-user-and-moves-row/,
      history: "remove-from-each-list",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "failures" ? { ...o, value: ['remove-admin-sends-role-user-and-moves-row: got [0,[{"action":"remove"}]]'] } : o
        ),
    },
    {
      name: "catches-add-admin-sending-role-user",
      law: "client.admin.users-page.law",
      difference: /add-admin-sends-role-admin/,
      history: "add-to-each-list",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ['add-admin-sends-role-admin: got [{"role":"user"}]'] } : o)),
    },
  ],
  determinism: true,
});
