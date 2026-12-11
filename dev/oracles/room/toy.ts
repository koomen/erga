// Pure executable toy models of Erga's Document Host / Room (System 3).
// Zero IO, zero production runtime imports (`import type` only).

import type { UploadsMessage } from "../../../contracts/room/socket.ts";
import type { Wait, WaitEvent, Waits } from "../../../document/api/waits.ts";
import type { Burst, CutEffect, CutEvent, Cuts } from "../../../document/history/cuts.ts";
import type { Expiry, ExpiryEffect, ExpiryEvent } from "../../../document/life/expiry.ts";
import type { Idle, IdleDo, IdleEvent } from "../../../document/life/idle.ts";
import type { Phase, PhaseDo, PhaseEvent } from "../../../document/life/phase.ts";
import type { Role } from "../../../document/model/access.ts";
import type { Work, WorkEffect, WorkEvent } from "../../../document/room/participants.ts";
import type { Commit, Look, PathState, WriteEvent, Writes } from "../../../document/room/writes.ts";

export interface ToyAuthor {
  readonly user: string;
  readonly name: string;
  readonly kind: "person" | "agent" | "disk";
}
export interface ToyPerm {
  readonly login: string;
  readonly role: Role;
}

const TEXT_RE = /\.(html?|md|markdown|css|js|mjs|cjs|ts|json|svg|txt|xml|csv|ya?ml|toml|typ|tex)$/i;

// 1. Room session, sync, attribution, push & tree move
export class ToyRoom {
  readonly files = new Map<string, string>();
  readonly stored = new Map<string, string>();
  readonly authors = new Map<number, ToyAuthor>();
  readonly awareness = new Map<number, { user?: ToyAuthor; cursor?: string }>();
  readonly tabs = new Map<string, { author: ToyAuthor; readOnly: boolean; canEdit: () => boolean; clients: Set<number> }>();
  private dirty = new Set<string>();

  constructor(
    initial: Record<string, string>,
    readonly epoch = "toy-epoch-1"
  ) {
    for (const [p, t] of Object.entries(initial)) {
      this.files.set(p, t);
      this.stored.set(p, t);
    }
  }
  get saved(): boolean {
    return this.dirty.size === 0;
  }
  etagOf(path: string): string | null {
    const t = this.stored.get(path);
    return t == null ? null : `toy:${t.length}:${t}`;
  }
  connect(id: string, author: ToyAuthor, canEdit: () => boolean, opts: { epoch?: string | null; readOnly?: boolean } = {}): boolean {
    if (opts.epoch && opts.epoch !== this.epoch) return false;
    this.tabs.set(id, { author, readOnly: !!opts.readOnly, canEdit, clients: new Set() });
    return true;
  }
  leave(id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    for (const c of tab.clients) this.awareness.delete(c);
    this.tabs.delete(id);
  }
  tabEdit(id: string, clientId: number, path: string, op: { kind: "append" | "prepend"; text: string }): boolean {
    const tab = this.tabs.get(id);
    const cur = tab && !tab.readOnly && tab.canEdit() ? this.files.get(path) : undefined;
    if (!tab || cur == null) return false;
    this.files.set(path, op.kind === "append" ? cur + op.text : op.text + cur);
    this.dirty.add(path);
    this.authors.set(clientId, tab.author);
    return true;
  }
  tabAwareness(id: string, clientId: number, state: { user?: ToyAuthor | null; cursor?: string }): boolean {
    const tab = this.tabs.get(id);
    if (!tab) return false;
    const shown = tab.clients.has(clientId) ? undefined : this.awareness.get(clientId)?.user;
    if (shown && (shown.user !== tab.author.user || shown.kind !== tab.author.kind)) return false;
    tab.clients.add(clientId);
    this.awareness.set(clientId, {
      ...(state.user != null ? { user: tab.author } : {}),
      ...(state.cursor ? { cursor: state.cursor } : {}),
    });
    return true;
  }
  serverAs(canEdit: boolean, path: string, text: string): boolean {
    if (!canEdit) return false;
    this.files.set(path, text);
    this.dirty.add(path);
    return true;
  }
  move(from: string, to: string, canEdit: boolean): boolean {
    if (!canEdit) return false;
    if (from === to) return true;
    const cur = this.files.get(from);
    if (cur != null) {
      this.files.set(to, cur);
      this.stored.set(to, cur);
      this.files.delete(from);
      this.stored.delete(from);
      this.dirty.delete(from);
      this.dirty.delete(to);
    }
    return true;
  }
  push(path: string, text: string, ifMatch: string | null, canEdit: boolean) {
    if (!canEdit) return { ok: false as const, reason: "view" as const, etag: null };
    if (!TEXT_RE.test(path)) return { ok: false as const, reason: "binary" as const, etag: null };
    const current = this.etagOf(path);
    if (ifMatch != null && ifMatch !== current) return { ok: false as const, reason: "stale" as const, etag: current };
    const base = this.stored.get(path),
      cur = this.files.get(path);
    const merged = cur != null && base != null && cur !== base ? (text === base ? cur : `${text}|${cur}`) : text;
    this.files.set(path, merged);
    this.stored.set(path, merged);
    this.dirty.delete(path);
    return { ok: true as const, etag: this.etagOf(path)! };
  }
  flush(): void {
    for (const p of this.dirty) this.files.has(p) ? this.stored.set(p, this.files.get(p)!) : this.stored.delete(p);
    this.dirty.clear();
  }
}

// 2. Permissions & authorization
export class ToyPermissions {
  private cache: { list: ToyPerm[]; at: number } | null | undefined = undefined;
  private diskPerms: { list: ToyPerm[]; at: number } | null = null;
  permsReads = 0;
  docExists = true;
  constructor(
    public docOwner: string,
    public dirList: ToyPerm[]
  ) {}
  forget(): void {
    this.cache = undefined;
  }
  private loadCache() {
    if (this.cache === undefined) {
      this.permsReads++;
      this.cache = this.diskPerms ? { list: [...this.diskPerms.list], at: this.diskPerms.at } : null;
    }
    return this.cache;
  }
  setPermissions(list: readonly ToyPerm[], at: number): void {
    const cur = this.loadCache();
    if (cur && cur.at > at) return;
    this.cache = { list: list.map((p) => ({ login: p.login, role: p.role })), at };
    this.diskPerms = { list: [...this.cache.list], at };
  }
  private effectiveList(now: number): ToyPerm[] {
    const kept = this.loadCache();
    if (kept && now - kept.at < 300_000) return kept.list;
    const fresh = this.dirList.map((p) => ({ ...p }));
    if (fresh.length) this.setPermissions(fresh, now);
    return kept ? kept.list : fresh;
  }
  roleOf(login: string, now: number): Role | null {
    if (!this.docExists) return null;
    const list = this.effectiveList(now);
    return (
      list.find((p) => p.login === login)?.role ?? list.find((p) => p.login === "*")?.role ?? (login === this.docOwner ? "owner" : null)
    );
  }
  owner(now: number): string | null {
    return this.docExists ? (this.effectiveList(now).find((p) => p.role === "owner")?.login ?? this.docOwner) : null;
  }
  authorizePass(method: string, pathname: string, upgrade: boolean): number {
    const routeOk = (method === "GET" || method === "HEAD") && pathname.startsWith("/doc/") && !upgrade;
    return routeOk ? 200 : 403;
  }
  /** `comments`: the document's word that they may comment (all but a viewer), whatever the request said itself. */
  authorizeUser(login: string | null, now: number): { status: number; access: "edit" | "view" | null; comments: boolean } {
    if (!login) return { status: 401, access: null, comments: false };
    if (!this.docExists) return { status: 404, access: null, comments: false };
    const r = this.roleOf(login, now);
    const access = r === "owner" || r === "editor" ? "edit" : r === "commenter" || r === "viewer" ? "view" : null;
    return access ? { status: 200, access, comments: r !== "viewer" } : { status: 403, access: null, comments: false };
  }
}

// 3. Dirty-file write scheduler
export function toyNextWrites(w: Writes, e: WriteEvent): { writes: Writes; commit?: Commit } {
  const paths = new Map<string, PathState>(w.paths);
  if (e.on === "edited") {
    for (const p of e.paths) if (paths.get(p) !== "waiting") paths.set(p, "edited");
    return { writes: { ...w, paths } };
  }
  if (e.on === "waiting") {
    let added = false;
    for (const p of e.paths) {
      paths.set(p, "waiting");
      added = true;
    }
    return { writes: { ...w, paths, since: added ? 1 : w.since } };
  }
  if (e.on === "removed") return { writes: { ...w, paths: paths.set(e.path, "removed") } };
  if (e.on === "stored") return { writes: { ...w, paths: (paths.delete(e.path), paths) } };
  if (e.on === "committed") return { writes: { ...w, failures: 0 } };
  if (e.on === "failed") {
    for (const p of e.commit.write) if (!paths.has(p)) paths.set(p, "waiting");
    for (const p of e.commit.remove) if (!paths.has(p)) paths.set(p, "removed");
    return { writes: { paths, since: w.since, failures: w.failures + 1 } };
  }
  const vals = [...w.paths.values()];
  const since = vals.includes("edited") && !vals.includes("waiting") ? e.now : w.since;
  const due = e.all || e.now - since >= e.fileDelay;
  const commit: Commit = { write: [], remove: [], later: [] };
  paths.clear();
  for (const [p, st] of w.paths) {
    const look: Look = st === "removed" ? "gone" : e.look(p);
    if (look === "gone") commit.remove.push(p);
    else if (look === "text") {
      if (due) commit.write.push(p);
      else commit.later.push(p), paths.set(p, "waiting");
    }
  }
  return { writes: { ...w, paths, since: commit.later.length ? since : 0 }, commit };
}

export const toyRetryIn = (w: Writes, writeDelay: number): number =>
  w.failures ? Math.min(writeDelay * 2 ** w.failures, 60_000) : writeDelay;

// 4. Document expiry lifecycle
export const toyExpiryOf = (info: { scratch?: true; modified?: number; disk?: unknown }): Expiry =>
  info.disk ? "kept" : info.scratch ? "scratch" : info.modified ? "kept" : "unedited";

export function toyExpiryStep(state: Expiry, event: ExpiryEvent): { state: Expiry; effects: ExpiryEffect[] } {
  if (state === "deleted") return { state, effects: [] };
  if (event.type === "edit") return state === "unedited" ? { state: "kept", effects: [{ type: "deleteAlarm" }] } : { state, effects: [] };
  if (event.type === "save")
    return state === "scratch"
      ? { state: "kept", effects: [{ type: "deleteAlarm" }, { type: "saved" }] }
      : { state, effects: state === "kept" ? [{ type: "saved" }] : [] };
  if (event.type === "delete") return { state: "deleted", effects: [{ type: "destroy", why: "deleted by its owner" }] };
  if (state === "kept") return { state, effects: [] };
  if (event.setting == null) return { state, effects: [{ type: "neverExpires" }] };
  if (state === "scratch") return { state: "deleted", effects: [{ type: "destroy", why: "scratch, not saved" }] };
  return event.tabs > 0 || event.busy > 0
    ? { state, effects: [{ type: "alarmAt", at: event.now + 3_600_000 }] }
    : { state: "deleted", effects: [{ type: "destroy", why: "never edited" }] };
}

// 5. Document idle close lifecycle
export function toyIdleStep(s: Idle, e: IdleEvent, ms: number): { state: Idle; do?: IdleDo } {
  const touch = (cur: Idle, now: number): { state: Idle; do?: IdleDo } =>
    cur.at === "waiting" ? { state: { ...cur, last: now } } : { state: { ...cur, at: "waiting", last: now }, do: { do: "wait", ms } };
  const retry = (now: number): { state: Idle; do?: IdleDo } => {
    const rem = s.last + ms - now;
    return { state: { ...s, at: "waiting" }, do: { do: "wait", ms: rem > 0 ? rem : Math.min(ms, 1000) } };
  };
  const isIdle = (now: number, quiet: boolean) => s.last + ms <= now && s.busy === 0 && quiet;
  if (e.on === "activity") return touch(s, e.now);
  if (e.on === "hold") return { state: { ...s, busy: s.busy + 1 } };
  if (e.on === "release") return touch({ ...s, busy: Math.max(0, s.busy - 1) }, e.now);
  if (e.on === "timer") return s.at === "waiting" ? { state: { ...s, at: "cutting" }, do: { do: "cut" } } : { state: s };
  if (e.on === "cut") {
    if (s.at !== "cutting") return { state: s };
    if (!e.closable) return { state: { ...s, at: "resting" } };
    return isIdle(e.now, e.quiet) ? { state: { ...s, at: "flushing" }, do: { do: "flush" } } : retry(e.now);
  }
  if (s.at !== "flushing") return { state: s };
  if (!e.same) return { state: { ...s, at: "resting" } };
  return isIdle(e.now, e.quiet) && e.saved ? { state: { ...s, at: "resting" }, do: { do: "close" } } : retry(e.now);
}

// 6. Document phase lifecycle
export function toyPhaseNext<O>(phase: Phase<O>, e: PhaseEvent<O>): { phase: Phase<O>; do?: PhaseDo<O> } {
  if (e.on === "use") {
    if (phase.is === "closed") return { phase, do: { do: "load" } };
    if (phase.is === "opening") return { phase, do: { do: "await", load: phase.load } };
    if (phase.is === "open") return { phase, do: { do: "use", opened: phase.opened } };
    if (phase.is === "closing") return { phase, do: { do: "wait", done: phase.done } };
    return { phase, do: { do: "refuse" } };
  }
  if (e.on === "load") return phase.is === "closed" ? { phase: { is: "opening", load: e.load } } : { phase };
  if (e.on === "loaded") {
    if (phase.is !== "opening") return { phase };
    return { phase: e.opened ? { is: "open", opened: e.opened } : { is: "closed" } };
  }
  if (e.on === "closing") return phase.is === "open" ? { phase: { is: "closing", done: e.done } } : { phase };
  if (e.on === "closed") return phase.is === "closing" ? { phase: { is: "closed" } } : { phase };
  if (e.on === "destroy") {
    if (phase.is === "closed") return { phase, do: { do: "teardown", room: Promise.resolve(null) } };
    if (phase.is === "opening") return { phase, do: { do: "teardown", room: phase.load.catch(() => null) } };
    if (phase.is === "open") return { phase, do: { do: "teardown", room: Promise.resolve(phase.opened) } };
    if (phase.is === "closing") return { phase, do: { do: "teardown", room: phase.done.then(() => null) } };
    return { phase, do: { do: "wait", done: phase.done } };
  }
  if (e.on === "destroying") return phase.is === "destroying" ? { phase } : { phase: { is: "destroying", done: e.done } };
  return phase.is === "destroying" ? { phase: { is: "closed" } } : { phase };
}

// 7. History cuts state machine
export function toyNextCut(s: Cuts, e: CutEvent): { cuts: Cuts; effects: CutEffect[] } {
  const push = (b: Burst | null, a: string | null): Burst => {
    const base = b ?? [];
    return a && !base.includes(a) ? [...base, a] : base;
  };
  if (e.on === "edit") {
    if (s.is === "clean") return { cuts: { is: "dirty", burst: push(null, e.author) }, effects: ["uncut", "max", "idle"] };
    if (s.is === "dirty") return { cuts: { is: "dirty", burst: push(s.burst, e.author) }, effects: ["idle"] };
    return { cuts: { ...s, after: push(s.after, e.author) }, effects: s.after ? ["idle"] : ["uncut", "max", "idle"] };
  }
  if (e.on === "cut") {
    if (s.is === "cutting") return { cuts: s, effects: [] };
    return { cuts: { is: "cutting", taken: s.is === "dirty" ? s.burst : null, after: null }, effects: ["stop"] };
  }
  if (e.on === "cut-ended") {
    if (s.is !== "cutting") return { cuts: s, effects: [] };
    if (e.ok) return s.after ? { cuts: { is: "dirty", burst: s.after }, effects: [] } : { cuts: { is: "clean" }, effects: ["clean"] };
    if (!s.taken) return { cuts: s.after ? { is: "dirty", burst: s.after } : { is: "clean" }, effects: [] };
    return { cuts: { is: "dirty", burst: [...new Set([...s.taken, ...(s.after ?? [])])] }, effects: ["stop", "max", "idle"] };
  }
  return { cuts: { is: "clean" }, effects: ["stop"] };
}

// 8. Participant work state machine
export const toyWorking = (w: Work): boolean => w.calls > 0 || w.waiting;

export function toyWorkStep(w: Work, e: WorkEvent): { work: Work; effects: WorkEffect[] } {
  if (e.on === "call") {
    const effects: WorkEffect[] = [];
    if (e.turn != null && e.turn !== w.turn) effects.push("mark");
    if (w.waiting) effects.push("stop");
    return { work: { calls: w.calls + 1, waiting: false, turn: e.turn ?? w.turn }, effects };
  }
  if (e.on === "answered") {
    const calls = Math.max(0, w.calls - 1);
    return calls ? { work: { ...w, calls }, effects: [] } : { work: { ...w, calls, waiting: true }, effects: ["wait"] };
  }
  if (e.on === "idle") return w.waiting ? { work: { ...w, waiting: false }, effects: ["ended"] } : { work: w, effects: [] };
  return w.waiting ? { work: { ...w, waiting: false }, effects: ["stop", "ended"] } : { work: w, effects: [] };
}

// 9. Upload waits state machine
export function toyWaitingFor(waits: Waits, hash: string, origin: string, now: number): [string, Wait][] {
  return Object.entries(waits).filter(([, w]) => w.hash === hash && w.origin === origin && w.until > now);
}

export function toyPendingOf(waits: Waits, now: number, got: (hash: string) => number | undefined = () => undefined): UploadsMessage {
  const files: Record<string, UploadsMessage["files"][string]> = Object.create(null);
  for (const [path, w] of Object.entries(waits)) {
    if (w.until <= now) continue;
    const n = got(w.hash);
    files[path] = {
      size: w.size,
      login: w.who.login,
      name: w.name,
      ...(w.who.via ? { via: w.who.via } : {}),
      until: w.until,
      ...(n == null ? {} : { got: n }),
    };
  }
  return { type: "uploads", files };
}

export function toyWaitsStep(waits: Waits, event: WaitEvent): { waits: Waits; put: [string, Wait][] } {
  const current: Record<string, Wait> = Object.create(null);
  for (const [p, w] of Object.entries(waits)) if (w.until > event.now) current[p] = w;
  if (event.on === "write") {
    const until = event.now + 15 * 60_000;
    for (const [p, { hash, size }] of Object.entries(event.files)) current[p] = { ...event.by, hash, size, until };
    return { waits: current, put: [] };
  }
  if (event.on === "remove") {
    delete current[event.path];
    return { waits: current, put: [] };
  }
  const put = toyWaitingFor(current, event.hash, event.origin, event.now);
  for (const [p] of put) delete current[p];
  return { waits: current, put };
}
