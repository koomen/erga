// Pure executable toy model for Erga Storage & Data (System 7): file/blob/journal store,
// directory slugs/history/permissions/access rules, and site redirects. Zero IO, zero runtime prod imports.

import type { Role } from "../../../document/model/access.ts";
import type { RuleKind } from "../../../server/directory/access.ts";
import type { Grant } from "../../../server/directory/model.ts";

// 1. File, Blob & Journal Store ------------------------------------------------

export const makeToyStore = () => ({
  files: new Map<string, { blob: boolean; data: string }>(),
  folders: new Set<string>(),
  blobs: new Set<string>(),
  touches: 0,
  snap: null as string | null,
  log: [] as string[],
  unwritten: [] as string[],
  orphanSnap: false,
});
export type ToyStore = ReturnType<typeof makeToyStore>;

export function toyFileStep(
  s: ToyStore,
  a:
    | { t: "write"; path: string; data: string; asBlob: boolean }
    | { t: "copy"; from: string; to: string }
    | { t: "remove" | "mkdir" | "rmdir"; path: string }
): boolean {
  if (a.t === "write") {
    if (a.asBlob) s.blobs.add(a.data);
    s.files.set(a.path, { blob: a.asBlob, data: a.data });
  } else if (a.t === "copy") {
    const src = s.files.get(a.from);
    if (!src) return false;
    s.files.set(a.to, { ...src });
  } else if (a.t === "remove") {
    if (!s.files.delete(a.path)) return false;
  } else if (a.t === "mkdir") {
    a.path.split("/").forEach((_, i, parts) => s.folders.add(parts.slice(0, i + 1).join("/")));
  } else {
    for (const p of [...s.files.keys()]) if (p.startsWith(`${a.path}/`)) s.files.delete(p);
    for (const d of [...s.folders]) if (d === a.path || d.startsWith(`${a.path}/`)) s.folders.delete(d);
  }
  s.touches++;
  return true;
}

export function toyJournalStep(s: ToyStore, kind: "commit" | "compact" | "crash", payload: string | null, unwritten?: readonly string[]) {
  if (kind === "crash") return void (s.orphanSnap = true);
  if (kind === "commit") {
    if (payload !== null) s.log.push(payload);
    s.unwritten = [...(unwritten ?? [])].sort();
  } else [s.snap, s.log] = [payload ?? "", []];
  s.orphanSnap = false;
}
export function toyJournalWants(
  s: ToyStore,
  when: "log" | "cut" | "always",
  lim: { logEntries: number; logBytes: number; cutEntries: number; cutBytes: number }
): boolean {
  if (when === "always") return true;
  if (!s.log.length) return false;
  const bytes = s.log.reduce((n, u) => n + u.length, 0);
  const snap = s.snap?.length ?? 0;
  return when === "log"
    ? s.log.length >= lim.logEntries || bytes >= Math.max(lim.logBytes, snap)
    : s.log.length >= lim.cutEntries || bytes >= Math.max(lim.cutBytes, snap / 4);
}
export const toyJournalLoad = (s: ToyStore) =>
  s.snap === null && !s.log.length && !s.unwritten.length && !s.orphanSnap
    ? null
    : { updates: [...(s.snap !== null ? [s.snap] : []), ...s.log], unwritten: [...s.unwritten] };
export function toyByteRange(header: string, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) return Number(m[2]) === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - Number(m[2])), end: size - 1 };
  const start = Number(m[1]);
  const end = !m[2] ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start >= size || end < start ? "unsatisfiable" : { start, end };
}
export function toyServeBlob(content: string | null, method: "GET" | "HEAD", ifNoneMatch: boolean, range: string | null) {
  const size = content?.length ?? 0;
  if (ifNoneMatch) return { status: 304, body: "", contentRange: null, contentLength: null };
  const r = range ? toyByteRange(range, size) : null;
  if (r === "unsatisfiable") return { status: 416, body: "", contentRange: `bytes */${size}`, contentLength: null };
  if (content === null) return { status: 404, body: "Not found", contentRange: null, contentLength: null };
  const body = method === "HEAD" ? "" : r ? content.slice(r.start, r.end + 1) : content;
  return r
    ? { status: 206, body, contentRange: `bytes ${r.start}-${r.end}/${size}`, contentLength: r.end - r.start + 1 }
    : { status: 200, body, contentRange: null, contentLength: size };
}

// 2. Directory: Slugs, History, Access Rules & Sharing -------------------------

const RESERVED = new Set(
  "d docs documents new scratch auth setup tokens api bridge fonts doc t delete rename page.js frame.js style.css assets static settings admin login logout help about share members".split(
    " "
  )
);
const ROLE_RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
const slugify = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
export const makeToyDir = () => ({
  docs: new Map<string, { id: string; owner: string; slug: string; title: string; slugSet: boolean }>(),
  history: new Map<string, string>(),
  perms: new Map<string, Map<string, Role>>(),
  /** The accounts. `access`: an admin listed them (the people's list). `groups`: what their providers said they are in. */
  users: new Map<string, { admin: boolean; access: boolean; groups: string[] }>(),
  /** Who can sign in as a user: the one rule that is set, and only it lets a user in. */
  signIn: "people" as ToySignIn,
  /** The one group (`kind:value`), or null: its members sign in while the rule is `group`, and it decides nothing else. */
  group: null as string | null,
  /** Single sign-on: the organization's sign-in decides who is in, and the rule is not asked. */
  sso: false,
  publicSharing: false,
  /** The addresses accounts' sign-ins verified: address → login ("": more than one account's). */
  emails: new Map<string, string>(),
  /** The addresses an admin added people by, who wait for their first sign-in: each with the role it gets. */
  invited: new Map<string, "admin" | "user">(),
});
export type ToyDir = ReturnType<typeof makeToyDir>;
export type ToySignIn = "anyone" | "group" | "people";
export const toySharing = (d: ToyDir) => d.publicSharing;
/**
 * Whether not everyone may sign in (a group, the list or single sign-on decides): only then is a share with everyone
 * ("*") made, and only then it counts. Whether users may share by link (toySharing) says nothing of it.
 */
export const toyOrg = (d: ToyDir) => d.sso || d.signIn !== "anyone";
/** The rule that is in effect: with single sign-on, anyone the organization admits. */
export const toySignIn = (d: ToyDir): ToySignIn => (d.sso ? "anyone" : d.signIn);
/**
 * Whether the one rule lets a user in: anyone; the listed people only (a member of the group who is not listed stays
 * out); or the group's members only (a listed person outside it stays out, and with no group set, nobody comes in).
 */
const toyRuleAdmits = (d: ToyDir, who: { listed: boolean; groups: readonly string[] }): boolean => {
  const rule = toySignIn(d);
  return rule === "anyone" || (rule === "people" ? who.listed : d.group !== null && who.groups.includes(d.group));
};
/** Whether an account may sign in: an admin always; a user by the one rule (its groups say nothing once they are old). */
export function toyMaySignIn(d: ToyDir, login: string): boolean {
  const u = d.users.get(login.toLowerCase());
  if (!u) return false;
  return u.admin || toyRuleAdmits(d, { listed: u.access, groups: u.groups });
}
function freeSlug(d: ToyDir, owner: string, id: string, base: string, explicit: boolean): string | null {
  const taken = new Set([...d.docs.values()].filter((x) => x.owner === owner && x.id !== id).flatMap((x) => [x.slug, x.id]));
  if (explicit) return RESERVED.has(base) || taken.has(base) ? null : base;
  if (!taken.has(base) && !RESERVED.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}
export function toyDirAdd(d: ToyDir, id: string, owner: string, title: string, slug?: string) {
  const ex = d.docs.get(id);
  if (ex) return { doc: { ...ex }, added: false };
  const clash = [...d.docs.values()].find((x) => x.owner === owner && x.slug === id.toLowerCase());
  if (clash) return { doc: { ...clash }, added: false };
  const s = freeSlug(d, owner, id, slugify(slug ?? title) || "untitled", false)!;
  d.history.delete(`${owner}/${s}`);
  const doc = { id, owner, slug: s, title: title.trim() || "Untitled", slugSet: slug !== undefined };
  d.docs.set(id, doc);
  d.perms.set(id, new Map([[owner, "owner"]]));
  return { doc: { ...doc }, added: true };
}
export function toyDirRename(d: ToyDir, id: string, title: string | undefined, slugIn: string | null | undefined) {
  const doc = d.docs.get(id);
  if (!doc) return null;
  const nextTitle = title !== undefined ? title.trim() || "Untitled" : doc.title;
  const explicit = typeof slugIn === "string" && slugIn.trim().length > 0;
  const raw = explicit ? slugify(slugIn) : slugIn !== undefined || !doc.slugSet ? slugify(nextTitle) || "untitled" : doc.slug;
  if (!raw || (explicit && RESERVED.has(raw))) return null;
  const slug = raw === doc.slug ? doc.slug : freeSlug(d, doc.owner, id, raw, explicit);
  if (!slug) return null;
  if (slug !== doc.slug) {
    d.history.set(`${doc.owner}/${doc.slug}`, id);
    d.history.delete(`${doc.owner}/${slug}`);
  }
  return Object.assign(doc, { title: nextTitle, slug, slugSet: explicit ? true : slugIn !== undefined ? false : doc.slugSet });
}
export function toyDirRole(d: ToyDir, who: { login: string; onlyDoc?: string } | null, id: string): Role | null {
  if (!who || (who.onlyDoc != null && who.onlyDoc !== id)) return null;
  const pm = d.perms.get(id);
  if (!pm) return null;
  const own = pm.get(who.login) ?? null;
  // Everyone's share is for whoever is signed in, while not everyone may sign in; kept, and counting nothing, else.
  const any = toyOrg(d) ? (pm.get("*") ?? null) : null;
  return own && any ? (ROLE_RANK[own] >= ROLE_RANK[any] ? own : any) : (own ?? any);
}
/**
 * Whether someone with no account yet may join at their first sign-in, by the groups their provider vouches for now
 * and the address an admin may have added them by (which counts only while their provider verifies it): an invited
 * admin always; a user by the one rule, where the listed are the invited.
 */
export function toyMayJoin(d: ToyDir, email: string, groups: readonly string[], verified: boolean): boolean {
  const invitedAs = toyInvitedAs(d, email, verified);
  return invitedAs === "admin" || toyRuleAdmits(d, { listed: invitedAs !== undefined, groups });
}
/**
 * The role an admin added this person with, if their sign-in is the one invited: it verifies the address. (A sign-in
 * that the rule refuses takes nothing: the address waits on, for a sign-in that verifies it.)
 */
export const toyInvitedAs = (d: ToyDir, email: string, verified: boolean) => (verified ? d.invited.get(email) : undefined);
/**
 * Whether a share may wait under an address with no account yet (never asked while anyone signs in), as its first
 * sign-in would come in: an admin added it as an admin; else an admin listed it, while the listed people sign in; or
 * the group is the Workspace of its domain, while the group's members do.
 */
const toyAddressJoins = (d: ToyDir, email: string) =>
  toySignIn(d) === "people"
    ? d.invited.has(email)
    : d.invited.get(email) === "admin" || d.group === `workspace:${email.slice(email.indexOf("@") + 1)}`;
/**
 * Dee signs in, where she may join: her account the first time (with the role an admin added her with, whose wait
 * ends), and then each time the shares that waited under her address, only while her provider verifies it (an
 * unverified address, or a noreply one, claims nothing).
 */
export function toyJoin(d: ToyDir, login: string, email: string, groups: string[], verified: boolean): boolean {
  if (!d.users.has(login)) {
    if (!toyMayJoin(d, email, groups, verified)) return false;
    const role = toyInvitedAs(d, email, verified);
    if (role) d.invited.delete(email);
    d.users.set(login, { admin: role === "admin", access: role === "user", groups });
  } else {
    // An account whose sign-in verifies an invited address takes the invite as a new account would: where it lets
    // them in, its role is theirs (an admin stays one), and the wait ends.
    const role = toyInvitedAs(d, email, verified);
    const u = d.users.get(login)!;
    if (role && (role === "admin" || toyRuleAdmits(d, { listed: true, groups }))) {
      d.invited.delete(email);
      d.users.set(login, role === "admin" ? { ...u, admin: true } : { ...u, access: true });
    }
  }
  if (!verified) {
    if (d.emails.get(email) === login) d.emails.delete(email);
    return true;
  }
  d.emails.set(email, login);
  for (const pm of d.perms.values()) {
    const waited = pm.get(email);
    if (waited === undefined) continue;
    pm.delete(email);
    if (!pm.has(login)) pm.set(login, waited);
  }
  return true;
}
/**
 * Why a share is refused: a typed name that is neither, an address two accounts have, a username nobody has, someone
 * who can't sign in (to an admin, with the offer to let them in, while the listed people sign in: with a group, no
 * list lets someone else in, so there is no offer); or another refusal.
 */
export type ShareWhy = "invalid" | "ambiguous" | "no-user" | "no-access" | "no-access-offer" | "other";
/**
 * A share of a username or an email (its account's, or waiting under the address where it may join), or "*": everyone
 * who can sign in, refused while anyone may (taking one away is never refused).
 */
export function toyDirShare(
  d: ToyDir,
  who: { login: string; onlyDoc?: string },
  id: string,
  typed: string,
  role: Grant | null,
  add = false
): true | ShareWhy {
  const doc = d.docs.get(id);
  if (!doc || toyDirRole(d, who, id) !== "owner") return "other";
  const t = typed.trim().toLowerCase();
  let target = t;
  if (t !== "*") {
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t);
    if (!email && !/^[a-z0-9][a-z0-9-]{0,38}$/.test(t)) return "invalid";
    const login = email ? d.emails.get(t) : t;
    if (login === "") return "ambiguous";
    if (role !== null && toySignIn(d) !== "anyone") {
      const user = login !== undefined && d.users.has(login);
      if (user ? !toyMaySignIn(d, login!) : !(email && toyAddressJoins(d, t))) {
        if (!user && !email) return "no-user";
        if (toySignIn(d) === "group") return "no-access";
        // An admin lets them in, as the Access page's Add user does: an account gets access; an address waits.
        const admin = !!d.users.get(who.login)?.admin;
        if (!add) return admin ? "no-access-offer" : "no-access";
        if (!admin) return "other";
        if (user) d.users.get(login!)!.access = true;
        else d.invited.set(t, "user");
      }
    }
    target = login ?? t;
  }
  if (target === doc.owner) return "other";
  if (target === "*" && role !== null && !toyOrg(d)) return "other";
  if (role === null) d.perms.get(id)!.delete(target);
  else d.perms.get(id)!.set(target, role);
  return true;
}
export function toyDirRemove(d: ToyDir, id: string): void {
  d.docs.delete(id);
  d.perms.delete(id);
  for (const [k, v] of [...d.history]) if (v === id) d.history.delete(k);
}
export function toyDirLocate(d: ToyDir, owner: string, seg: string): { id: string; via: "slug" | "id" | "history" } | null {
  for (const x of d.docs.values()) if (x.owner === owner && x.slug === seg) return { id: x.id, via: "slug" };
  for (const x of d.docs.values()) if (x.owner === owner && x.id === seg) return { id: x.id, via: "id" };
  const h = d.history.get(`${owner}/${seg}`);
  return h && d.docs.has(h) ? { id: h, via: "history" } : null;
}
/** Sets the one group: it takes the place of the group before it. */
export const toySetGroup = (d: ToyDir, kind: RuleKind, value: string) => void (d.group = `${kind}:${value.toLowerCase()}`);
/** Takes the group away: while the rule is `group`, only admins sign in. */
export const toyClearGroup = (d: ToyDir) => void (d.group = null);
export function toyRedirect(rules: readonly { from: string; to: string; status: number }[], path: string, search: string) {
  for (const r of rules) {
    const stem = r.from.endsWith("*") ? r.from.slice(0, -1) : null;
    if (stem !== null && !path.startsWith(stem)) continue;
    if (stem === null && path !== r.from && path !== `${r.from}/`) continue;
    const to = stem !== null ? r.to.replace(":splat", () => path.slice(stem.length)) : r.to;
    return { to: to.includes("?") ? to : to + search, status: r.status };
  }
  return null;
}

// 3. Access Requests -----------------------------------------------------------

export const makeToyRequests = (maxOpen = 10) => ({
  maxOpen,
  // key: `${docId}/${login}` -> "open" | "declined"
  rows: new Map<string, { doc: string; login: string; state: "open" | "declined"; seq: number }>(),
  seq: 0,
});
export type ToyRequests = ReturnType<typeof makeToyRequests>;

export function toyReqAsk(r: ToyRequests, doc: string, login: string): { ok: boolean } {
  const who = login.toLowerCase();
  const k = `${doc}/${who}`;
  if (r.rows.has(k)) return { ok: true };
  let open = 0;
  for (const row of r.rows.values()) if (row.login === who && row.state === "open") open++;
  if (open >= r.maxOpen) return { ok: false };
  r.rows.set(k, { doc, login: who, state: "open", seq: ++r.seq });
  return { ok: true };
}
export const toyReqState = (r: ToyRequests, doc: string, login: string): "asked" | null =>
  r.rows.has(`${doc}/${login.toLowerCase()}`) ? "asked" : null;
export function toyReqAnswered(r: ToyRequests, doc: string, login: string, shared: boolean): void {
  const k = `${doc}/${login.toLowerCase()}`;
  if (shared) r.rows.delete(k);
  else {
    const row = r.rows.get(k);
    if (row && row.state === "open") row.state = "declined";
  }
}
export function toyReqWaiting(r: ToyRequests, docsByOwner: ReadonlyMap<string, string>, owner: string, docId?: string): string[] {
  const o = owner.toLowerCase();
  return [...r.rows.values()]
    .filter((row) => row.state === "open" && docsByOwner.get(row.doc) === o && (!docId || row.doc === docId))
    .map((row) => `${row.doc}:${row.login}`)
    .sort();
}

// 4. ServerConfig Settings -----------------------------------------------------

export const makeToyConfig = (defaults: Record<string, unknown>, locked: Record<string, unknown> = {}) => ({
  defaults: { ...defaults },
  locked: { ...locked },
  stored: new Map<string, unknown>(),
  versions: [] as { key: string; from: unknown; to: unknown; reset?: boolean }[],
});
export type ToyConfig = ReturnType<typeof makeToyConfig>;

export function toyConfigGet(c: ToyConfig, key: string): { value: unknown; source: "default" | "set" | "locked" } {
  if (Object.hasOwn(c.locked, key)) return { value: c.locked[key], source: "locked" };
  if (c.stored.has(key)) return { value: c.stored.get(key), source: "set" };
  return { value: c.defaults[key], source: "default" };
}
export function toyConfigSet(c: ToyConfig, key: string, value: unknown): boolean {
  if (Object.hasOwn(c.locked, key)) return false;
  const from = c.stored.has(key) ? c.stored.get(key) : c.defaults[key];
  c.stored.set(key, value);
  if (JSON.stringify(from) !== JSON.stringify(value)) c.versions.push({ key, from, to: value });
  return true;
}
export function toyConfigReset(c: ToyConfig, key: string): boolean {
  if (Object.hasOwn(c.locked, key)) return false;
  const from = c.stored.has(key) ? c.stored.get(key) : c.defaults[key];
  const to = c.defaults[key];
  c.stored.delete(key);
  if (JSON.stringify(from) !== JSON.stringify(to)) c.versions.push({ key, from, to, reset: true });
  return true;
}

// 5. Document LLM Usage & Budget -----------------------------------------------

const TOY_DAY = 86_400_000;
const TOY_HOUR = 3_600_000;
const TOY_KEEP = 32 * TOY_DAY;
const TOY_PRICES: Record<string, { input: number; output: number }> = {
  haiku: { input: 0.1, output: 0.5 },
  sonnet: { input: 2, output: 10 },
  opus: { input: 4, output: 20 },
};
const TOY_HIGHEST = { input: 16, output: 80 };
export const toyCostOf = (model: string, input: number, output: number) => {
  const p = Object.hasOwn(TOY_PRICES, model) ? TOY_PRICES[model]! : TOY_HIGHEST;
  return (input * p.input + output * p.output) / 1_000_000;
};
export const toyDayStart = (now: number) => Math.floor(now / TOY_DAY) * TOY_DAY;

export const makeToyPageLlm = () => ({
  calls: [] as {
    id: string;
    login: string;
    docId: string;
    model: string;
    at: number;
    input: number;
    output: number;
    state: "started" | "finished" | "failed";
  }[],
  nextId: 0,
});
export type ToyPageLlm = ReturnType<typeof makeToyPageLlm>;

export function toyPageLlmStart(
  s: ToyPageLlm,
  call: { login: string; docId: string; model: string; now: number; reserved: { input: number; output: number }; budget: number }
): string | null {
  s.calls = s.calls.filter((c) => c.at >= call.now - TOY_KEEP);
  const since = toyDayStart(call.now);
  const spent = s.calls.filter((c) => c.at >= since).reduce((sum, c) => sum + toyCostOf(c.model, c.input, c.output), 0);
  if (!(spent < call.budget)) return null;
  const id = `c${++s.nextId}`;
  s.calls.push({
    id,
    login: call.login.toLowerCase(),
    docId: call.docId,
    model: call.model,
    at: call.now,
    input: call.reserved.input,
    output: call.reserved.output,
    state: "started",
  });
  return id;
}
export function toyPageLlmWrite(
  s: ToyPageLlm,
  id: string,
  next: { state: "finished"; used: { input: number; output: number } } | { state: "failed"; counted: { input: number; output: number } }
) {
  const c = s.calls.find((x) => x.id === id);
  if (!c || c.state !== "started") return;
  c.state = next.state;
  const t = next.state === "finished" ? next.used : next.counted;
  c.input = t.input;
  c.output = t.output;
}
export function toyPageLlmUsed(s: ToyPageLlm, now: number, login?: string) {
  const since = now - TOY_HOUR;
  const low = login?.toLowerCase();
  const hit = s.calls.filter((c) => c.at > since && (!low || c.login === low));
  return { requests: hit.length, tokens: hit.reduce((n, c) => n + c.input + c.output, 0) };
}
export function toyPageLlmGuests(s: ToyPageLlm, now: number) {
  const since = now - TOY_HOUR;
  const hit = s.calls.filter((c) => c.at > since && c.login.startsWith("ip:"));
  return { requests: hit.length, tokens: hit.reduce((n, c) => n + c.input + c.output, 0) };
}
