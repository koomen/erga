// The verify suite's prerequisites (`bun erga verify`): what a person sets up one time on this machine and in the
// accounts, before a run can deploy. Each one has a check in code, which says done or not done, and what to do: a
// command, a link, or a file to write.
//
//   probe    asks the machine and the accounts (IO): the token, the logins, the zones, what the accounts hold
//            (dedicated.ts), the browsers. It only reads, with two exceptions that make nothing: where the zones and
//            the account are the suite's to use, the token is asked to make an Access application with no values
//            (Cloudflare refuses the empty request after it checked the permission); and a Safari that takes
//            automation opens one empty window for a moment
//   decide   pure: the facts in, each prerequisite's state out (tests/unit/deploy/verify-suite.test.ts)
//
// Trap: a new zone of the Free plan adds the Web Analytics script to each page from its first minutes, while the API
// says that its Web Analytics is off and lists no site for it (seen 2026-11-19): the check `analytics` passes, and
// invariant 4 fails in Chromium and Firefox. Setting the zone's `rum` setting to "off" one time ended it in a minute:
// PATCH /zones/<zone>/settings/rum {"value": "off"}.

import { existsSync } from "node:fs";
import { chromium, firefox, webkit } from "playwright-core";
import { type Cloudflare } from "../hosts/cloudflare/deployer/cloudflare-api.ts";
import { DeployError } from "../deployer/http.ts";
import { ROOT, sh } from "../root.ts";
import { dedicatedEnv, type Local, tokenPath } from "./config.ts";
import { cloudflare, cloudflareHeld, tokenNow } from "./dedicated.ts";
import { cloudflareStrangers, type Held } from "./safe.ts";

export type Id =
  | "config"
  | "token"
  | "wrangler"
  | "cloudflare"
  | "zones"
  | "workers-dev"
  | "analytics"
  | "access"
  | "browsers"
  | "safari-version"
  | "safari-automation"
  | "safari-preview";

export interface Prereq {
  id: Id;
  title: string;
  done: boolean;
  /** What the check saw. */
  detail: string;
  /** What to do, when it is not done: a command, a link, or a file to write. */
  todo: string;
}

/** A zone of the account, as Cloudflare's API says it; null: the token sees none of that name. */
export interface Zone {
  id: string;
  account: string;
  active: boolean;
  /** Universal SSL is on: a Custom Domain's certificate needs it. null: not read. */
  ssl: boolean | null;
  /** Web Analytics adds its script to the zone's pages (automatic setup). null: not read. */
  analytics: boolean | null;
}

export interface Facts {
  local: Local;
  /** Why there is no Cloudflare API token for the suite ("": there is one). */
  token: string;
  /** What `wrangler whoami` printed with that token; "": it did not run. */
  wrangler: string;
  /** By the zone's name: the two Cloudflare test zones. */
  zones: Record<string, Zone | null>;
  /** The account's workers.dev subdomain. */
  subdomain: string | null;
  /** Whether the token may edit Access applications; null: not known. */
  access: boolean | null;
  /** What the account holds (dedicated.ts): the suite runs only where all of it is its own. */
  held: Held;
  /** Playwright's browsers that are installed. */
  browsers: Record<"chromium" | "firefox" | "webkit", boolean>;
  /** Safari: its version, why it takes no automation ("": it does), and whether Technology Preview is installed. */
  safari: { version: string; automation: string; preview: boolean };
  /** The system's version (macOS). */
  system: string;
}

/**
 * Safari's first version that keeps a partitioned cookie in a frame on another site, which the gate's hand-off needs:
 * and the system's (macOS, iOS) first version too. Safari 26 on macOS 15 keeps none: the system's network code decides.
 */
export const SAFARI = [26, 2];
const atLeast = (version: string, [major, minor]: number[]) => {
  const [a = 0, b = 0] = version.split(".").map(Number);
  return a > major || (a == major && b >= minor);
};
/** Whether a Safari of this version, on a system of this version, keeps a cookie that a frame on another site sets. */
export const framesKeepCookies = (safari: string, system: string) => atLeast(safari, SAFARI) && atLeast(system, SAFARI);

/** The settings file, as a person writes it. */
const EXAMPLE =
  '{"cloudflare": {"account": "<account ID>", "shell": "<zone>", "content": "<zone on another site>", "team": "<Zero Trust team>"}, "refuse": []}';

/** Each prerequisite's state, from the facts. */
export function decide(f: Facts): Prereq[] {
  const l = f.local;
  const c = l.cloudflare;
  const names = [c.shell, c.content].filter(Boolean);
  const zones = names.map((n) => ({ name: n, z: f.zones[n] ?? null }));
  /** A page of Cloudflare's dashboard: it puts the person's own account (and zone) in the address. */
  const dash = (path: string) => `https://dash.cloudflare.com/?to=/:account/${path}`;
  const signedIn = /You are logged in/.test(f.wrangler);
  const zoneWrong = zones.flatMap(({ name, z }) =>
    !z
      ? [`the token sees no zone ${name}`]
      : [...(z.active ? [] : [`${name} is not active`]), ...(z.ssl === false ? [`Universal SSL is off on ${name}`] : [])]
  );
  const counted = zones.filter((z) => z.z?.analytics === true).map((z) => z.name);
  const analyticsRead = zones.length > 0 && zones.every((z) => z.z && z.z.analytics != null);
  const missing = (["chromium", "firefox", "webkit"] as const).filter((b) => !f.browsers[b]);
  const foreign = f.token || !c.account ? [] : cloudflareStrangers(l, f.held.cloudflare);
  const row = (id: Id, title: string, done: boolean, detail: string, todo: string): Prereq => ({
    id,
    title,
    done,
    detail,
    todo: done ? "" : todo,
  });
  return [
    row(
      "config",
      "The suite's account and its own test zones are named",
      !l.problem,
      l.problem ??
        `Cloudflare ...${c.account.slice(-6)}${c.shared ? " (shared: it holds other work, which the suite never touches)" : ""}: shells under ${c.shell}, other-site content under ${c.content}${c.team ? `, the team ${c.team}` : ""}.`,
      `Write .erga/verify.json in the main clone, with a Cloudflare account that the suite alone uses (or, with "shared": true, an account that holds other work, and two zones that hold none): ${EXAMPLE}`
    ),
    row(
      "token",
      c.login == "cf" ? "The cf CLI's login, as the suite's Cloudflare API token" : "An API token of the suite's Cloudflare account",
      !f.token,
      f.token ||
        (c.login == "cf"
          ? "The cf CLI is signed in on this machine. Its login reaches more than a run needs: the suite's rule is asked before each call."
          : "The token is in .erga/verify-cloudflare.token, a file of this user's only."),
      c.login == "cf"
        ? "bunx cf auth login"
        : `In the account, make an API token for that account only (https://dash.cloudflare.com/profile/api-tokens), with: Account: Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Access: Apps and Policies Edit, Access: Organizations, Identity Providers, and Groups Edit, Account Settings Read; Zone (the two test zones): Zone Read, DNS Edit, Workers Routes Edit, SSL and Certificates Edit. Save it as one line in ${tokenPath("<the main clone>/.erga")}, then: chmod 600 that file.`
    ),
    row(
      "wrangler",
      "wrangler takes the suite's token",
      signedIn,
      f.token ? "Not asked: there is no token." : signedIn ? "wrangler is signed in with the token." : "wrangler does not take the token.",
      c.login == "cf"
        ? "bunx cf auth login"
        : "Make the token again, with Workers Scripts Edit and Account Settings Read (see the row above)."
    ),
    row(
      "cloudflare",
      c.shared
        ? "The two test zones hold only what the suite makes (a shared account)"
        : "The Cloudflare account, its zones and its team hold only what the suite makes",
      !f.token && !!c.account && !l.problem && !foreign.length,
      f.token || l.problem
        ? "Not read: the settings or the token are missing."
        : foreign.length
          ? foreign.join(" ")
          : c.shared
            ? `The token reaches only ...${c.account.slice(-6)}. The DNS records, routes and Custom Domains of ${names.join(" and ")} are all the suite's. The account holds other work: the suite makes, changes and deletes only what is named erga-verify-..., under those two zones.`
            : `The token reaches only ...${c.account.slice(-6)}. Its Workers, the DNS records and routes of ${names.join(" and ")}${c.team ? `, and the team ${c.team}'s Access applications` : ""} are all the suite's.`,
      c.shared
        ? "Move anything that the suite did not make out of the two test zones (.erga/verify.json): a test zone holds only the runs' hosts."
        : "Name a Cloudflare account that the suite alone uses (.erga/verify.json), with a token for that account only. Move anything else out of it: the suite never runs beside other work."
    ),
    row(
      "zones",
      "The test zones are active, with Universal SSL",
      zones.length > 0 && !zoneWrong.length,
      zones.length
        ? zoneWrong.length
          ? `${zoneWrong.join("; ")}.`
          : `${names.join(" and ")}: active, and each host gets a certificate.`
        : "No test zone is named.",
      zones.length
        ? `Add each zone to the dedicated account, set its name servers at its registrar, and turn on Universal SSL: ${dash(":zone/ssl-tls/edge-certificates")}`
        : "Name the test zones first."
    ),
    row(
      "workers-dev",
      "A workers.dev subdomain, for the test issuer",
      !!f.subdomain,
      f.subdomain
        ? `The test issuer answers on ${f.subdomain}.workers.dev.`
        : "The account has no workers.dev subdomain, or the token can't read it.",
      dash("workers-and-pages")
    ),
    row(
      "analytics",
      "Cloudflare Web Analytics adds no script on the test zones",
      analyticsRead && !counted.length,
      !analyticsRead
        ? "Not read: the token sees no zone, or can't read Web Analytics."
        : counted.length
          ? `Automatic setup is on for ${counted.join(" and ")}: it adds a script to each page, and invariant 4 fails.`
          : "No automatic setup on the test zones.",
      `For ${counted.join(" and ") || "each test zone"}: Manage site, then turn off automatic setup, at ${dash("web-analytics/sites")}`
    ),
    row(
      "access",
      "The account has a Zero Trust team that the suite may use, and the token edits its Access (setting 4)",
      !!c.team && f.access === true && f.held.cloudflare.team == c.team,
      !c.team
        ? c.shared
          ? "No team is named. The account is shared: its Zero Trust team holds other work."
          : "No team is named."
        : f.held.cloudflare.team != c.team
          ? `The account's team is ${f.held.cloudflare.team || "not set up, or not read"}, not ${c.team}.`
          : f.access === true
            ? `The team ${c.team}${c.shared ? " (shared: the suite makes and deletes only its own applications and identity provider there)" : ""}: the token may make Access applications and policies.`
            : f.access === false
              ? "The token may not edit Access."
              : "Not asked: there is no token, or the zones and the account are not the suite's to use yet.",
      c.shared && !c.team
        ? "Setting 4 needs a dedicated account, with a Zero Trust team of its own (an account has one team only). Or, when the owner of this account's team allows it: put the team's name in .erga/verify.json as \"team\". The suite then makes and deletes only applications and an identity provider named erga-verify-... in that team, and changes nothing else of it."
        : `In the account, set up Zero Trust (${dash("access")}): choose the team's name, and put it in .erga/verify.json as "team". The token needs Access: Apps and Policies Edit, and Access: Organizations, Identity Providers, and Groups Edit.`
    ),
    row(
      "browsers",
      "Playwright's Chromium, Firefox and WebKit",
      !missing.length,
      missing.length ? `Not installed: ${missing.join(", ")}.` : "All three are installed.",
      `bunx playwright-core install ${missing.join(" ")}`
    ),
    row(
      "safari-version",
      `Safari ${SAFARI.join(".")} or later, on macOS ${SAFARI.join(".")} or later`,
      framesKeepCookies(f.safari.version, f.system),
      f.safari.version
        ? `Safari ${f.safari.version} on macOS ${f.system || "?"}${framesKeepCookies(f.safari.version, f.system) ? "." : ": it keeps no cookie of a frame on another site. A run in it checks the gate's page for an unsupported browser, not an open document."}`
        : "Safari is not installed.",
      `System Settings > General > Software Update: macOS ${SAFARI.join(".")} or later, with its Safari. (Safari ${SAFARI.join(".")} alone, on an older macOS, is not enough.)`
    ),
    row(
      "safari-automation",
      "Safari takes automation (safaridriver)",
      !!f.safari.version && !f.safari.automation,
      f.safari.automation || "safaridriver makes a session.",
      "Safari > Settings > Developer > Allow remote automation. Then: sudo safaridriver --enable"
    ),
    row(
      "safari-preview",
      "Safari Technology Preview",
      f.safari.preview,
      f.safari.preview ? "Installed." : "Not installed. No run uses it yet.",
      "https://developer.apple.com/safari/technology-preview/"
    ),
  ];
}

// ---------------------------------------------------------------- the probe (IO)

/** Why safaridriver makes no session ("": it makes one, which ends at once). */
async function safariAutomation(): Promise<string> {
  if (!existsSync("/usr/bin/safaridriver")) return "This machine has no safaridriver.";
  const port = 4990 + Math.floor(Math.random() * 1000);
  const driver = Bun.spawn(["/usr/bin/safaridriver", "-p", String(port)], { stdout: "ignore", stderr: "ignore" });
  try {
    for (let i = 0; i < 40; i++) {
      const up = await fetch(`http://127.0.0.1:${port}/status`).then(
        (r) => r.ok,
        () => false
      );
      if (up) break;
      await Bun.sleep(100);
    }
    const r = await fetch(`http://127.0.0.1:${port}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: "safari" } } }),
      signal: AbortSignal.timeout(30_000),
    });
    const j = (await r.json().catch(() => null)) as { value?: { sessionId?: string; message?: string } } | null;
    const id = j?.value?.sessionId;
    if (id) await fetch(`http://127.0.0.1:${port}/session/${id}`, { method: "DELETE" }).catch(() => null);
    return id ? "" : (j?.value?.message ?? `safaridriver answered ${r.status}.`).replace(/^Could not create a session: /, "");
  } catch (e) {
    return `safaridriver gave no answer: ${(e as Error).message}`;
  } finally {
    driver.kill();
  }
}

/** The machine and the account, as they are now. `token`: why there is no Cloudflare token for the suite ("": there is one). */
export async function probe(local: Local, token: string): Promise<{ facts: Facts; cf: Cloudflare | null }> {
  // (The suite's rule is asked before each call: dedicated.ts, `cloudflare`.)
  const cf = !token && !local.problem ? ((await cloudflare().catch(() => null))?.cf ?? null) : null;
  const acc = `/accounts/${local.cloudflare.account}`;
  const zone = async (name: string): Promise<Zone | null> => {
    const found =
      (await cf!
        .call<{ id: string; name: string; status: string; account: { id: string } }[]>("GET", `/zones?name=${name}`, `read zone ${name}`)
        .catch(() => null)) ?? [];
    const z = found.find((x) => x.name == name);
    if (!z) return null;
    const ssl = await cf!
      .call<{ enabled?: boolean }>("GET", `/zones/${z.id}/ssl/universal/settings`, `read SSL settings for ${name}`)
      .catch(() => null);
    return { id: z.id, account: z.account.id, active: z.status == "active", ssl: ssl?.enabled ?? null, analytics: null };
  };
  const names = [local.cloudflare.shell, local.cloudflare.content].filter(Boolean);
  const held = await cloudflareHeld(local, cf);
  // Only where the zones and the account are the suite's to use, and the settings name a team, is the token asked this.
  const own = !!cf && !!local.cloudflare.team && !cloudflareStrangers(local, held).length;
  const [zoneList, sites, subdomain, access, wrangler, automation] = await Promise.all([
    Promise.all(names.map(async (n) => [n, cf ? await zone(n) : null] as const)),
    cf
      ? cf
          .call<{ auto_install?: boolean; ruleset?: { zone_tag?: string; enabled?: boolean } }[]>(
            "GET",
            `${acc}/rum/site_info/list?per_page=200`,
            "read Web Analytics sites"
          )
          .catch(() => undefined)
      : undefined,
    cf ? cf.call<{ subdomain?: string }>("GET", `${acc}/workers/subdomain`, "read the workers.dev subdomain").catch(() => null) : null,
    // An empty request says it: 403 with no permission, 400/422 (no values) with it. It makes nothing.
    own
      ? cf!.call("POST", `${acc}/access/apps`, "check Access permission", {}).then(
          () => false,
          (e) => e instanceof DeployError && (e.status == 400 || e.status == 422)
        )
      : null,
    (async () => {
      if (!cf) return "";
      const r = sh(["bunx", "wrangler", "whoami"], {
        cwd: ROOT,
        env: { ...process.env, ...dedicatedEnv(local), CLOUDFLARE_API_TOKEN: tokenNow() },
      });
      return r.ok ? `${r.out}\n${r.err}` : "";
    })(),
    process.platform == "darwin" ? safariAutomation() : "Safari runs only on a Mac.",
  ]);
  const zones: Record<string, Zone | null> = Object.fromEntries(zoneList);
  if (sites !== undefined)
    for (const z of Object.values(zones))
      if (z) z.analytics = (sites ?? []).some((s) => s.ruleset?.zone_tag == z.id && s.auto_install === true && s.ruleset.enabled !== false);
  const installed = (path: () => string) => {
    try {
      return existsSync(path());
    } catch {
      return false;
    }
  };
  const facts: Facts = {
    local,
    token,
    wrangler,
    zones,
    subdomain: subdomain?.subdomain ?? null,
    access,
    held: { cloudflare: held },
    browsers: {
      chromium: installed(() => chromium.executablePath()),
      firefox: installed(() => firefox.executablePath()),
      webkit: installed(() => webkit.executablePath()),
    },
    safari: {
      version: sh(["defaults", "read", "/Applications/Safari.app/Contents/Info", "CFBundleShortVersionString"]).out,
      automation,
      preview: existsSync("/Applications/Safari Technology Preview.app"),
    },
    system: sh(["sw_vers", "-productVersion"]).out,
  };
  return { facts, cf };
}
