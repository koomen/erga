// Effect 4 Oracles for server/admin/ core pages, layout, settings, access, users, sign-in, and routes.
// Owned targets: server/admin/{index,parts,layout,settings,users,access,auth,routes}.ts.

import { Arbitrary, Schema } from "effect";
import * as adminIndex from "../../../server/admin/index.ts";
import { ADMIN_PAGES, adminLayout, adminPage, isAdminPath } from "../../../server/admin/layout.ts";
import { avatarHtml, setAt, shown } from "../../../server/admin/parts.ts";
import {
  deploySection,
  lockedBadge,
  OWN,
  PAGE_SETTINGS,
  setLine,
  settingLiveRows,
  settingRow,
  settingRows,
  settingsSection,
} from "../../../server/admin/settings.ts";
import type { ConfigEntry, DeploySecretEntry } from "../../../server/directory/index.ts";
import { toWeb } from "../../../server/http.ts";
import type { Session } from "../../../server/platform.ts";
import { SYSTEM } from "../../../shared/attribution.ts";
import { colorFor } from "../../../shared/author.ts";
import { server } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type OracleTarget, pass } from "../index.ts";
import {
  AccessUsersProbeSchema,
  AuthPageProbeSchema,
  checkAccessAndUsers,
  checkAuthPage,
  type CheckResult,
} from "./admin-access-users-auth.ts";
import { checkRoutesAndGate, RoutesGateProbeSchema } from "./admin-routes-and-gate.ts";
import { disposeServer } from "./fixtures.ts";

const ok = (): CheckResult => ({ ok: true });
const fail = (err: string): CheckResult => ({ ok: false, err });

// ============================================================================
// Oracle 1: Parts, Layout, Index barrel, and Settings controls
// ============================================================================

const CORE_UI_SCENARIOS = [
  "index_and_parts",
  "layout_sidebar_and_escaping",
  "setting_controls_all_kinds",
  "settings_live_rows_and_deploy_secrets",
] as const;

const CoreUiProbeSchema = Schema.Struct({
  scenario: Schema.Literals([...CORE_UI_SCENARIOS]),
});
type CoreUiProbe = typeof CoreUiProbeSchema.Type;

function mustContain(haystack: string, needles: readonly string[], label: string): CheckResult | null {
  for (const n of needles) {
    if (!haystack.includes(n)) return fail(`${label}: missing ${JSON.stringify(n)}`);
  }
  return null;
}

function mustNotContain(haystack: string, needles: readonly string[], label: string): CheckResult | null {
  for (const n of needles) {
    if (haystack.includes(n)) return fail(`${label}: unexpected ${JSON.stringify(n)}`);
  }
  return null;
}

async function checkCoreUi(p: CoreUiProbe): Promise<CheckResult> {
  if (p.scenario == "index_and_parts") {
    // 1. server/admin/index.ts barrel exports
    for (const name of [
      "ADMIN_PAGES",
      "adminGate",
      "isAdminPath",
      "adminRoutes",
      "aboutOf",
      "aboutRead",
      "accessRows",
      "ACTIVE_DAYS",
      "analytics",
      "analyticsList",
      "isSpan",
      "SPANS",
      "agentsEmbeddedRows",
      "agentsLlmModelsRows",
      "agentsLlmOnRows",
      "agentsLlmRows",
      "agentsRows",
      "agentsServiceRows",
      "authRows",
      "authSettingsRows",
      "adminDocumentsRows",
      "adminSitesRows",
      "feedbackRows",
      "deployerNow",
      "machineAuto",
      "changesRows",
      "pageLlmUsage",
      "usersRows",
    ] as const) {
      if (!(name in adminIndex) || (adminIndex as Record<string, unknown>)[name] === undefined)
        return fail(`server/admin/index.ts missing export ${name}`);
    }

    // 2. parts.ts: shown, setAt, avatarHtml
    if (shown(null) != "never") return fail(`shown(null) = ${shown(null)}`);
    if (shown(true) != "on" || shown(false) != "off") return fail("shown(boolean) mismatch");
    if (shown("hello") != "“hello”") return fail(`shown(string) = ${shown("hello")}`);
    if (shown(42) != "42" || shown([1, 2]) != "[1,2]") return fail("shown(number/json) mismatch");

    const ts = Date.UTC(2026, 9, 5, 14, 3, 59);
    if (setAt(ts) != "2026-10-05 14:03 UTC") return fail(`setAt mismatch: ${setAt(ts)}`);

    const sysDot = `<span class="avatar system" aria-hidden="true">•</span>`;
    if (avatarHtml("") != sysDot || avatarHtml(SYSTEM) != sysDot) return fail("avatarHtml empty/SYSTEM mismatch");

    const noPic = avatarHtml("Ada");
    if (noPic != `<span class="avatar" style="--c: ${colorFor("ada")}" aria-hidden="true">A</span>`)
      return fail(`avatarHtml noPic mismatch: ${noPic}`);

    const withPic = avatarHtml("Bob", `https://example.com/a.png?x="1"&y=2`);
    const expectedPic = `<span class="avatar" style="--c: ${colorFor("bob")}" aria-hidden="true">B<img src="https://example.com/a.png?x=&quot;1&quot;&amp;y=2" alt="" loading="lazy" draggable="false" referrerpolicy="no-referrer" data-erga-fallback></span>`;
    if (withPic != expectedPic) return fail(`avatarHtml withPic mismatch: ${withPic}`);

    return ok();
  }

  if (p.scenario == "layout_sidebar_and_escaping") {
    // isAdminPath boundary
    for (const [path, want] of [
      ["/admin", true],
      ["/admin/", true],
      ["/admin/auth", true],
      ["/admin/deploy/view", true],
      ["/administrator", false],
      ["/admin2", false],
      ["/", false],
      ["/documents/admin", false],
    ] as [string, boolean][]) {
      if (isAdminPath(path) != want) return fail(`isAdminPath(${path}) expected ${want}`);
    }

    // ADMIN_PAGES exact 9 entries in sidebar order
    const wantPages = [
      { label: "Analytics", path: "/admin" },
      { label: "Sign-in", path: "/admin/auth" },
      { label: "Access", path: "/admin/access" },
      { label: "Documents", path: "/admin/documents" },
      { label: "Agents and models", path: "/admin/agents" },
      { label: "Feedback", path: "/admin/feedback" },
      { label: "Deploy", path: "/admin/deploy" },
      { label: "Changelog", path: "/admin/changes" },
      { label: "About", path: "/admin/about" },
    ];
    if (JSON.stringify(ADMIN_PAGES) != JSON.stringify(wantPages)) return fail("ADMIN_PAGES order/labels mismatch");

    const session: Session = { login: "Ada", name: "Ada", admin: true, as: "ada" };
    const htmlWithLede = adminLayout({
      session,
      title: `Sign-in <Test>`,
      here: "auth",
      lede: `Short "lede" & more`,
      body: `<div id="inner">Body</div>`,
    });
    const err1 =
      mustContain(
        htmlWithLede,
        [
          `id="erga-admin-style"`,
          `id="btn-share" aria-label="Connect an agent" data-tip="Connect an agent"`,
          `id="admin-side" aria-label="Admin"`,
          `id="side-toggle" aria-controls="admin-side" aria-expanded="true" aria-label="Collapse the sidebar"`,
          `<a href="/admin/auth?user=ada" aria-current="page">`,
          `<a href="/admin?user=ada">`,
          `<main class="admin-main" id="admin-panes" data-section="auth" data-me="ada">`,
          `<h2 id="page-head">Sign-in &lt;Test&gt;</h2><p class="lede">Short &quot;lede&quot; &amp; more</p>`,
          `<div id="inner">Body</div>`,
        ],
        "adminLayout with lede"
      ) ?? mustNotContain(htmlWithLede, [`<a href="/admin?user=ada" aria-current="page">`], "adminLayout active link");
    if (err1) return err1;

    // Without `here` or `lede`, and custom status on adminPage
    const resp = toWeb(adminPage({ session: { login: "bob", name: "Bob", admin: true }, title: "Custom", body: "<p>x</p>" }, 422));
    if (resp.status != 422) return fail(`adminPage custom status expected 422, got ${resp.status}`);
    if (resp.headers.get("cache-control") != "no-store") return fail("adminPage missing Cache-Control: no-store");
    const htmlPlain = await resp.text();
    const sideMatch = htmlPlain.match(/<nav class="admin-side"[\s\S]*?<\/nav>/);
    const err2 =
      mustContain(htmlPlain, [`data-section="" data-me="bob"`, `<h2 id="page-head">Custom</h2></header>`], "adminLayout plain") ??
      mustNotContain(htmlPlain, [`<p class="lede">`], "adminLayout plain") ??
      (!sideMatch || sideMatch[0].includes(`aria-current="page"`) ? fail("adminLayout plain sidebar should have no aria-current") : null);
    if (err2) return err2;

    return ok();
  }

  if (p.scenario == "setting_controls_all_kinds") {
    // Verify PAGE_SETTINGS and OWN invariants
    if (PAGE_SETTINGS.auth.join(",") != "sign_in_days,sign_in_recheck_hours") return fail("PAGE_SETTINGS.auth mismatch");
    if (!OWN.includes("public_sharing") || !OWN.includes("usernames")) return fail("OWN missing core keys");

    const base: ConfigEntry = {
      key: "feedback",
      label: "Feedback",
      description: "Let users send feedback",
      value: true,
      default: false,
      source: "set",
      locked: false,
      updated: Date.UTC(2026, 9, 5, 14, 3),
      updatedBy: "ada",
      updatedVia: "their agent",
    };

    // 1. Boolean switch (on, source=set -> NO Reset button because control=="switch")
    const swOn = settingRow(base, false, 0);
    const errSw =
      mustContain(
        swOn,
        [
          `data-key="feedback" data-control="switch" data-live="setting:feedback" data-sort="0"`,
          `id="set-feedback" aria-label="Feedback" data-kind="switch" checked`,
          `<span class="state" aria-hidden="true">On</span>`,
          `Set 2026-10-05 14:03 UTC by ada, via their agent`,
        ],
        "switch on"
      ) ?? mustNotContain(swOn, [`class="reset"`, `>Locked</span>`], "switch on");
    if (errSw) return errSw;

    // Locked boolean switch (off, locked source -> no setLine, Locked badge, disabled)
    const swOff = settingRow({ ...base, value: false, source: "locked", locked: true }, false, 1);
    const errSwOff =
      mustContain(
        swOff,
        [
          `title="Fixed by the deploy · default off">Locked</span>`,
          `disabled data-kind="switch"><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">Off</span>`,
        ],
        "switch off locked"
      ) ?? mustNotContain(swOff, [`<p class="set">`, ` checked`], "switch off locked");
    if (errSwOff) return errSwOff;

    // 2. Choice select (control="switch", no Reset button)
    const choice = settingRow(
      {
        key: "embedded_agent",
        label: "Sidebar agent",
        description: "Mode",
        value: "service",
        default: "off",
        choices: ["off", "built-in", "service"],
        source: "set",
        locked: false,
        updated: null,
        updatedBy: null,
      },
      false,
      2
    );
    const errChoice =
      mustContain(
        choice,
        [
          `data-control="switch"`,
          `<select class="mode" name="value" id="set-embedded_agent" aria-label="Sidebar agent" data-kind="choice">`,
          `<option value="off">off</option><option value="built-in">built-in</option><option value="service" selected>service</option>`,
          `<span title="default “off”">Set</span>`,
        ],
        "choice select"
      ) ?? mustNotContain(choice, [`class="reset"`], "choice select");
    if (errChoice) return errChoice;

    // 3. Text input (control="typed", with Reset button when set & !locked, placeholder & null value handling)
    const textSet = settingRow(
      {
        key: "agent_service_url",
        label: undefined,
        description: undefined,
        value: null,
        default: "",
        placeholder: "https://agent.example.com",
        source: "set",
        locked: false,
        updated: Date.UTC(2026, 9, 5, 14, 3),
        updatedBy: null,
      },
      false,
      3
    );
    const errText =
      mustContain(
        textSet,
        [
          `data-control="typed"`,
          `<label class="key" for="set-agent_service_url" title="agent_service_url">agent_service_url</label>`,
          `type="text" name="value" id="set-agent_service_url" aria-label="agent_service_url" data-kind="text" placeholder="https://agent.example.com"`,
          `value=""`,
          `<span title="default “”">Set 2026-10-05 14:03 UTC</span> · <button type="button" class="reset" title="Back to “”">Reset</button>`,
        ],
        "text input"
      ) ?? mustNotContain(textSet, [`<p class="desc">`], "text input");
    if (errText) return errText;

    // 4. Number-or-never: _hours (After / Never) when null (hidden, default 24 fallback, not required) vs non-null (required)
    const hrsNull = settingRow(
      {
        key: "delete_docs_after_hours",
        label: "Delete unused",
        description: "Hours",
        value: null,
        default: null,
        source: "default",
        locked: false,
        updated: null,
        updatedBy: null,
      },
      true,
      0
    );
    const errHrsNull =
      mustContain(
        hrsNull,
        [
          `aria-label="Delete unused: after, or never"`,
          `<option value="after">After</option><option value="never" selected>Never</option>`,
          `<span class="amount" hidden>`,
          `data-kind="number-or-never"`,
          `value="24"><span class="unit">hours</span>`,
        ],
        "hours never null"
      ) ?? mustNotContain(hrsNull, [` required>`], "hours never null");
    if (errHrsNull) return errHrsNull;

    const hrsVal = settingRow(
      {
        key: "max_items_tokens",
        label: "Daily cap",
        description: "Tokens",
        value: 500,
        default: 1000,
        source: "set",
        locked: false,
        updated: Date.UTC(2026, 9, 5, 14, 3),
        updatedBy: "ada",
      },
      true,
      1
    );
    const errHrsVal = mustContain(
      hrsVal,
      [
        `aria-label="Daily cap: at most, or no limit"`,
        `<option value="after" selected>At most</option><option value="never">No limit</option>`,
        `<span class="amount"><input`,
        `value="500" required><span class="unit">tokens</span>`,
        `class="reset" title="Back to 1000"`,
      ],
      "tokens never active"
    );
    if (errHrsVal) return errHrsVal;

    // Locked number-or-never -> both mode select & input disabled, NO Reset button
    const hrsLocked = settingRow(
      { key: "plain_limit", label: "Plain", value: 10, default: 20, source: "set", locked: true, updated: null, updatedBy: null },
      true,
      2
    );
    const errHrsLocked =
      mustContain(hrsLocked, [`or no limit" disabled>`, `disabled data-kind="number-or-never"`], "locked never") ??
      mustNotContain(hrsLocked, [`class="reset"`, `<span class="unit">`], "locked never");
    if (errHrsLocked) return errHrsLocked;

    // 5. Plain number: _usd (step="0.01", unit="US$"), _days (step="1", unit="days"), _mb ("MB"), _gb ("GB"), unitless
    const defMeta = { source: "default" as const, locked: false, updated: null, updatedBy: null };
    const usdRow = settingRow({ key: "document_llm_daily_usd", label: "Daily spend", value: 2.5, default: 5, ...defMeta }, false, 0);
    const daysRow = settingRow({ key: "sign_in_days", label: "Sign in", value: 14, default: 30, ...defMeta }, false, 1);
    const mbRow = settingRow({ key: "max_file_mb", label: "Max file", value: 10, default: 25, ...defMeta }, false, 2);
    const gbRow = settingRow({ key: "max_project_gb", label: "Max project", value: 1, default: 2, ...defMeta }, false, 3);
    const plainNum = settingRow({ key: "count", label: "Count", value: 3, default: 5, ...defMeta }, false, 4);
    const errNum =
      mustContain(usdRow, [`step="0.01" min="0"`, `data-kind="number"`, `value="2.5" required><span class="unit">US$</span>`], "usd") ??
      mustContain(daysRow, [`step="1" min="0"`, `value="14" required><span class="unit">days</span>`], "days") ??
      mustContain(mbRow, [`<span class="unit">MB</span>`], "mb") ??
      mustContain(gbRow, [`<span class="unit">GB</span>`], "gb") ??
      mustNotContain(plainNum, [`<span class="unit">`], "unitless");
    if (errNum) return errNum;

    // Direct lockedBadge & setLine checks
    if (lockedBadge({ ...base, locked: false }) != "") return fail("lockedBadge unlocked must be empty");
    if (setLine({ ...base, source: "default" }) != "") return fail("setLine default must be empty");

    return ok();
  }

  // settings_live_rows_and_deploy_secrets
  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
    const session: Session = { login: "ada", name: "Ada", admin: true };

    // settingRows & takesNever: delete_docs_after_hours takes never, max_file_mb does not, unknown key skipped
    const rows = await settingRows(s.platform, session, ["delete_docs_after_hours", "max_file_mb", "nonexistent_key"]);
    if (rows.length != 2) return fail(`settingRows expected 2 rows, got ${rows.length}`);
    if (rows[0].key != "setting:delete_docs_after_hours" || rows[0].place != 0 || !rows[0].html.includes(`data-kind="number-or-never"`))
      return fail("delete_docs_after_hours did not detect takesNever=true");
    if (rows[1].key != "setting:max_file_mb" || rows[1].place != 1 || !rows[1].html.includes(`data-kind="number"`))
      return fail("max_file_mb did not detect takesNever=false");

    // settingsSection with more, hidden, first
    const secHtml = await settingsSection(s.platform, session, PAGE_SETTINGS.auth, "auth-settings", {
      more: "extra-cls",
      hidden: true,
      first: `<li class="first-item">First</li>`,
    });
    const errSec = mustContain(
      secHtml,
      [
        `<ol class="rows settings extra-cls" data-settings data-live-kind="setting" data-live-view="auth-settings" data-live-order="asc"`,
        ` hidden>`,
        `<li class="first-item">First</li>`,
        `data-live="setting:sign_in_days" data-sort="0"`,
        `data-live="setting:sign_in_recheck_hours" data-sort="1"`,
      ],
      "settingsSection"
    );
    if (errSec) return errSec;

    // settingLiveRows: early empty return when no key matches `of`, else exact subset with sort places
    const none = await settingLiveRows(s.platform, session, ["setting:feedback"], PAGE_SETTINGS.auth);
    if (Object.keys(none).length != 0) return fail("settingLiveRows non-matching keys should return {}");
    const some = await settingLiveRows(s.platform, session, ["setting:sign_in_recheck_hours", "setting:feedback"], PAGE_SETTINGS.auth);
    if (Object.keys(some).join(",") != "setting:sign_in_recheck_hours" || some["setting:sign_in_recheck_hours"]?.sort != 1)
      return fail("settingLiveRows matching subset mismatch");

    // deploySection: filters by envs, renders Set, Not set, and standIn title
    const deployed: DeploySecretEntry[] = [
      { env: "SESSION_SECRET", service: "Erga", why: "auth", description: "Signs sessions", set: true, standIn: false },
      { env: "SECRETS_KEY", service: "Erga", why: "auth", description: "Encrypts <keys>", set: false, standIn: true },
      { env: "GITHUB_CLIENT_SECRET", service: "GitHub", why: "auth", description: "GitHub secret", set: false, standIn: false },
      { env: "UNRELATED_ENV", service: "Other", why: "other", description: "Should be excluded", set: true, standIn: false },
    ];
    const depHtml = deploySection(deployed, ["SESSION_SECRET", "SECRETS_KEY", "GITHUB_CLIENT_SECRET"]);
    const errDep =
      mustContain(
        depHtml,
        [
          `<section class="deploy-secrets" aria-label="Set by the deploy">`,
          `data-env="SESSION_SECRET"`,
          `<span class="badge ok">Set</span>`,
          `data-env="SECRETS_KEY"`,
          `Encrypts &lt;keys&gt;`,
          `<span class="badge" title="The session secret stands in">Not set</span>`,
          `data-env="GITHUB_CLIENT_SECRET"`,
          `<span class="badge">Not set</span>`,
        ],
        "deploySection"
      ) ?? mustNotContain(depHtml, [`UNRELATED_ENV`, `Should be excluded`], "deploySection");
    if (errDep) return errDep;

    return ok();
  } finally {
    await disposeServer(s);
  }
}

function makeTarget<T>(name: string, fn: (input: T) => Promise<CheckResult>): OracleTarget<T> {
  return {
    name,
    kind: "real",
    drive: async (input, observe) => {
      observe("res", await fn(input));
    },
  };
}

defineOracle({
  id: "api.admin.parts-layout-settings",
  owns: ["server/admin/index.ts", "server/admin/parts.ts", "server/admin/layout.ts", "server/admin/settings.ts"],
  law: {
    id: "admin-core-ui",
    statement:
      "Admin parts format values/timestamps/avatars safely, adminLayout/adminPage render escaped chrome with no-store and exact isAdminPath/ADMIN_PAGES boundaries, and settingRow/settingsSection/settingLiveRows/deploySection render every setting control kind, unit, lock, reset, and deploy-secret badge accurately.",
    authority: "server/admin/settings.ts",
  },
  arbitrary: Arbitrary.schema(CoreUiProbeSchema),
  histories: {
    fixedSeeds: [0],
    runs: 4,
    constructed: CORE_UI_SCENARIOS.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: () => ({ scenario }),
    })),
  },
  states: [...CORE_UI_SCENARIOS],
  model: () => ({ ok: true as const }),
  reached: (p) => new Set([p.scenario]),
  targets: [makeTarget("real-admin-core-ui", checkCoreUi)],
  check: (_p, trace, expected) => differs("admin-core-ui", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-setting-control-mismatch",
      law: "admin-core-ui",
      history: "setting_controls_all_kinds",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false, err: "mutated" } })),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Access & Users pages and live row updates
// ============================================================================

const ACCESS_USERS_SCENARIOS = [
  "oauth_users_and_access",
  "single_admin_and_bootstrap",
  "gate_mode_access_and_rows",
  "live_rows_forget_and_filter",
] as const;

defineOracle({
  id: "api.admin.access-and-users",
  owns: ["server/admin/access.ts", "server/admin/users.ts"],
  law: {
    id: "admin-access-users",
    statement:
      "Access and Users pages render only explicit-role users and invited people, enforce DEV_LOGIN and last-admin locks, switch wording/controls between OAuth and gate modes, and forget cached rules/config before building live rows.",
    authority: "server/admin/access.ts",
  },
  arbitrary: Arbitrary.schema(AccessUsersProbeSchema),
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
  targets: [makeTarget("real-admin-access-users", checkAccessAndUsers)],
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
  "deploy_view_and_csrf_methods",
] as const;

defineOracle({
  id: "api.admin.routes-and-gate",
  owns: ["server/admin/routes.ts", "server/admin/layout.ts"],
  law: {
    id: "admin-routes-gate",
    statement:
      "adminGate and adminRoutes restrict every /admin GET and secret-setting POST to real browser admins (never unauthenticated callers, non-admins, or admin-scoped agent tokens), enforce same-origin CSRF on POST, map typed refusals without leaking secrets or defects, and serve all admin pages and /admin/deploy/view.",
    authority: "server/admin/routes.ts",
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
