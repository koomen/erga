// Effect 4 Oracles for the admin's gate and its access, users and sign-in pages.
// Owned targets: server/admin/{users,access,auth,routes,layout}.ts.
// The checks are in ./admin-access-users-auth.ts, ./admin-auth-page-checks.ts, ./admin-access-signin-checks.ts and
// ./admin-routes-and-gate.ts.
//
// Survivors: 136 of the 161 faults that gaps.ts plants in server/admin/routes.ts are caught, and 5 more hang the run.
//   - Each row's `action`, the sentence that says what a person does there (12): wording. No page and no answer has
//     it: only tests/rules/agent-actions.test.ts reads it, to name the row in a failure.
//   - The service's key "erga/AdminCall" (1): a name. The handler asks for the service by the key it was put under,
//     whatever the key says.
//   - `searchParams.get("days") ?? 30` without the `?? 30` (1): no ?days is then 0, which is no span, so 30 days.
//   - `deployView ? null : routeFor(...)` as always routeFor (1): ROUTES has no row at /admin/deploy/view.
//   - A HEAD of /admin/deploy/view made a GET (5): the API's handler answers a HEAD as its GET with no body, so the
//     status and the headers are the same when the HEAD goes to it as it came; and a request made with the method ""
//     is a GET.
//
// Survivors: 62 of the 73 faults that gaps.ts plants in server/admin/layout.ts are caught.
//   - `url.pathname + url.search` (1): the tool counts a `+` only between numbers, so it never runs this fault. The
//     law holds the redirect's address with its query.
//   - The frame's own HTML (10): the crumb "Admin" and its link, the list of crumbs, the heading's tag, the save mark,
//     the stylesheet's and the script's names and how the script loads, the lede, and `data-section` of a page with no
//     section (each of the nine pages has one). Not held: these laws say who gets an admin page, and that the sidebar
//     links each page under its name and marks it, not how its bars look.
//
// Survivors: 138 of the 143 faults that gaps.ts plants in server/admin/access.ts are caught.
//   - The Organization name's row made with `never` true (1): only a number's control reads it (settingRow), and the
//     name is text.
//   - The newline between two options, two datalists or two choices (3): whitespace between elements.
//   - `config.entry("signed_out_links", { fresh: true })` not fresh (1): the line before it reads public_sharing fresh,
//     which brings this isolate's memory of every setting up to date.

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, type OracleTarget, pass } from "../index.ts";
import { checkAccessAndUsers, type CheckResult } from "./admin-access-users-auth.ts";
import { AuthPageProbeSchema, checkAuthPage } from "./admin-auth-page-checks.ts";
import { checkSignInChoice } from "./admin-access-signin-checks.ts";
import { checkRoutesAndGate, RoutesGateProbeSchema } from "./admin-routes-and-gate.ts";

function makeTarget<T>(name: string, fn: (input: T) => Promise<CheckResult>): OracleTarget<T> {
  return {
    name,
    kind: "real",
    drive: async (input, observe) => {
      observe("res", await fn(input));
    },
  };
}

// ============================================================================
// Oracle 2: Access & Users pages and live row updates
// ============================================================================

const ACCESS_USERS_SCENARIOS = [
  "oauth_users_and_access",
  "single_admin_and_bootstrap",
  "gate_mode_access_and_rows",
  "live_rows_forget_and_filter",
  "sign_in_choice_markup",
] as const;
const AccessProbe = Schema.Struct({ scenario: Schema.Literals(ACCESS_USERS_SCENARIOS) });

defineOracle({
  id: "api.admin.access-and-users",
  owns: ["server/admin/access.ts", "server/admin/users.ts"],
  law: {
    id: "admin-access-users",
    statement:
      "The Access page renders Sign-in as one choice (anyone, the one group with its field, the listed people) or, with single sign-on, one row; lists the listed users, the invited users and the admins under the people option and only the admins and invited admins under Admins, each row with Remove and no role control; enforces DEV_LOGIN and last-admin locks; switches wording/controls between OAuth and gate modes; and forgets cached rules/config before building the live sign-in state and each list's live rows.",
    authority: "server/admin/access.ts",
  },
  arbitrary: Arbitrary.schema(AccessProbe),
  histories: {
    fixedSeeds: [0],
    runs: 4,
    constructed: ACCESS_USERS_SCENARIOS.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: () => ({ scenario }),
    })),
  },
  states: [...ACCESS_USERS_SCENARIOS],
  model: () => ({ ok: true as const }),
  reached: (p) => new Set([p.scenario]),
  targets: [
    makeTarget<typeof AccessProbe.Type>("real-admin-access-users", (p) =>
      p.scenario == "sign_in_choice_markup" ? checkSignInChoice() : checkAccessAndUsers({ scenario: p.scenario })
    ),
  ],
  check: (_p, trace, expected) => differs("admin-access-users", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-access-row-regression",
      law: "admin-access-users",
      history: "gate_mode_access_and_rows",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false, err: "mutated" } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Sign-in (/admin/auth) page, provider cards, OIDC issuer, live rows
// ============================================================================

const AUTH_PAGE_SCENARIOS = [
  "usernames_radio_rules",
  "oauth_cards_page_pending_off",
  "oauth_cards_deploy_uneditable_dev",
  "gate_mode_and_oidc_issuer",
  "auth_live_rows",
] as const;

defineOracle({
  id: "api.admin.auth-page",
  owns: ["server/admin/auth.ts"],
  law: {
    id: "admin-auth-page",
    statement:
      "Sign-in page masks secrets to last-4 only, locks the last active provider switch, reflects pending/off/dev/canStore states, hides provider and OIDC cards in gate mode, enforces usernames radio rules, and refreshes live rows with admin authorization and rules.forget().",
    authority: "server/admin/auth.ts",
  },
  arbitrary: Arbitrary.schema(AuthPageProbeSchema),
  histories: {
    fixedSeeds: [0],
    runs: 5,
    constructed: AUTH_PAGE_SCENARIOS.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: () => ({ scenario }),
    })),
  },
  states: [...AUTH_PAGE_SCENARIOS],
  model: () => ({ ok: true as const }),
  reached: (p) => new Set([p.scenario]),
  targets: [makeTarget("real-admin-auth-page", checkAuthPage)],
  check: (_p, trace, expected) => differs("admin-auth-page", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-auth-card-regression",
      law: "admin-auth-page",
      history: "oauth_cards_page_pending_off",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false, err: "mutated" } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 4: Admin routes, adminGate security boundary, CSRF, secret POSTs
// ============================================================================

const ROUTES_GATE_SCENARIOS = [
  "security_matrix_gate_and_routes",
  "get_all_admin_pages_and_params",
  "post_credentials_and_refusals",
  "post_auth_and_deploy_token",
  "agent_has_each_page_as_a_tool",
  "deploy_view_and_csrf_methods",
] as const;

defineOracle({
  id: "api.admin.routes-and-gate",
  owns: ["server/admin/routes.ts", "server/admin/layout.ts", "server/admin/changes.ts"],
  law: {
    id: "admin-routes-gate",
    statement:
      "adminGate and adminRoutes restrict every /admin GET and secret-setting POST to real browser admins (never unauthenticated callers, non-admins, or admin-scoped agent tokens), enforce same-origin CSRF on POST, map typed refusals without leaking secrets or defects, and serve all admin pages (each marks itself alone in the sidebar, which links every page under the name of its heading) and /admin/deploy/view. Each page's row names a tool that the admin's agent runs and that refuses a document token and a user who is no admin; a row that sets a secret names none, and refuses the admin's agent. The changelog identifies an app activated without a test sign-in. The gate is /admin's alone: a user who is no admin still opens their own pages.",
    authority: "server/admin/routes.ts and server/admin/changes.ts",
  },
  arbitrary: Arbitrary.schema(RoutesGateProbeSchema),
  histories: {
    fixedSeeds: [0],
    runs: 5,
    constructed: ROUTES_GATE_SCENARIOS.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: () => ({ scenario }),
    })),
  },
  states: [...ROUTES_GATE_SCENARIOS],
  model: () => ({ ok: true as const }),
  reached: (p) => new Set([p.scenario]),
  targets: [makeTarget("real-admin-routes-gate", checkRoutesAndGate)],
  check: (_p, trace, expected) => differs("admin-routes-gate", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-admin-gate-bypass",
      law: "admin-routes-gate",
      history: "security_matrix_gate_and_routes",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false, err: "mutated" } })),
    },
  ],
  determinism: true,
});
