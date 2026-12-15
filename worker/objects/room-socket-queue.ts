// Per-socket FIFO serialization, 3 s throttled revocation checks, and revocation tombstones for DocumentObject room
// WebSockets (worker/objects/document.ts). No Cloudflare runtime types here so unit tests exercise it directly.
// The check runs when a socket sends (`message`) and before the room sends it new content (`sending`): a tab that only
// reads sends nothing, and without the second it got every edit after its person was removed. No timer: an idle room
// asks nothing.
// The queue remembers whom it refused (a person, or one token of theirs): the page of a refused tab comes back (4403
// reloads it), and the app lets it in on what one of its isolates remembers, a yes up to 10 s old. Such a person's
// request is let in again only on a fresh yes (`admits`), asked then. The refusals are kept in the object's storage
// (`refusals`): an object that sleeps and wakes, or restarts, within the isolates' memory still refuses. Each lasts
// REFUSED_MS, the isolates' 10 s with a margin: after it, what the app says is fresh.
// A check the directory doesn't answer (an error) fails closed: the person's tabs close to come back (`onUnsure`,
// 1013), and are let in again as the app and this queue decide then. Not a pause: the room doesn't keep what it
// would have sent, so a paused reader would miss edits; a tab that comes back gets the document whole. Not a refusal:
// a reader who may read loses nothing but the reconnect. In `admits`, an error is a no.

export const ROOM_CHECK_MS = 3_000;
/** How long the room refuses someone it refused without asking again: more than an isolate remembers a yes (10 s). */
export const REFUSED_MS = 30_000;

/** Where the refusals are kept: the document object's storage, or memory (tests). Key: "u:<login>" or "g:<login>:<grant>". */
export interface Refusals {
  all(): [key: string, at: number][];
  put(key: string, at: number): void;
  drop(key: string): void;
}

/** Refusals kept in memory only. */
export function memoryRefusals(): Refusals {
  const m = new Map<string, number>();
  return { all: () => [...m], put: (k, at) => void m.set(k, at), drop: (k) => void m.delete(k) };
}

export interface RoomTab {
  readonly grant?: string;
  readonly who?: { readonly login: string };
}

export interface RoomSocketQueueDeps {
  grantLive: (login: string, grantId: string, now: number) => Promise<boolean>;
  userAllowed: (login: string) => Promise<boolean>;
  onRevoked: (login: string, grantId?: string) => void;
  /** The directory didn't answer for them: close their tabs (or the token's), to come back, with no refusal kept. */
  onUnsure: (login: string, grantId?: string) => void;
  refusals: Refusals;
  now?: () => number;
  /** A check that took CHECK_SLOW_MS or more is logged, with each part's time (the socket's messages wait for it). */
  log?: (line: string) => void;
}

/** A room check this long is logged (RoomSocketQueueDeps.log). */
const CHECK_SLOW_MS = 250;

export class RoomSocketQueue<S extends object> {
  private checkedAt = new Map<string, number>();
  private queues = new WeakMap<S, Promise<void>>();
  private revoked = new WeakSet<S>();
  /** A check on its way, by key: a second ask meanwhile waits for it instead of asking again. */
  private asking = new Map<string, Promise<boolean>>();

  constructor(private readonly deps: RoomSocketQueueDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Marks sockets evicted synchronously and clears cached check timestamps for `login` (or `grant`). */
  markEvicted(login: string, grant: string | undefined, sockets: Iterable<S>): void {
    const who = login.toLowerCase();
    this.deps.refusals.put(grant != null ? `g:${who}:${grant}` : `u:${who}`, this.now());
    for (const ws of sockets) this.revoked.add(ws);
    for (const k of [...this.checkedAt.keys()]) {
      if (grant != null ? k == `g:${who}:${grant}` : k == `u:${who}` || k.startsWith(`g:${who}:`)) this.checkedAt.delete(k);
    }
  }

  /**
   * Whether a request of `login` (with the token `grant`) may come in, as the app let it: yes, unless the room refused
   * them, the person or this token. Then the directory is asked now, and a yes ends the refusal.
   */
  async admits(login: string, grant?: string): Promise<boolean> {
    const who = login.toLowerCase();
    const person = `u:${who}`,
      token = grant ? `g:${who}:${grant}` : null;
    const now = this.now();
    // (Those past REFUSED_MS go: the app's yes is fresh by then.)
    const refused = new Set<string>();
    for (const [k, at] of this.deps.refusals.all())
      if (now - at < REFUSED_MS) refused.add(k);
      else this.deps.refusals.drop(k);
    if (!refused.has(person) && !(token && refused.has(token))) return true;
    const yes =
      (!grant || (await this.deps.grantLive(who, grant, now).catch(() => false))) && (await this.deps.userAllowed(who).catch(() => false));
    if (!yes) return false;
    this.deps.refusals.drop(person);
    if (token) this.deps.refusals.drop(token);
    this.checkedAt.set(token ?? person, now);
    return true;
  }

  /** Runs `work` strictly in FIFO arrival order for `ws` (used by message, close, and error handlers). */
  enqueue(ws: S, work: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(ws) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work);
    this.queues.set(ws, next);
    return next;
  }

  /** Queues a room message in FIFO order, enforcing the 3 s throttled check and revocation tombstones. */
  message(ws: S, tabOf: () => RoomTab | null, handle: () => Promise<void>): Promise<void> {
    if (this.revoked.has(ws)) return Promise.resolve();
    return this.enqueue(ws, async () => {
      if (!(await this.stillAllowed(ws, tabOf()))) return;
      await handle();
    });
  }

  /**
   * The room is about to send `ws` new content: the same check, started and not waited for (what goes while it's asked
   * is within the bound). False once the socket is refused: nothing more goes to it.
   */
  sending(ws: S, tab: RoomTab | null): boolean {
    if (this.revoked.has(ws)) return false;
    void this.stillAllowed(ws, tab);
    return true;
  }

  private async stillAllowed(ws: S, tab: RoomTab | null): Promise<boolean> {
    if (this.revoked.has(ws)) return false;
    if (!tab?.who) return true;
    const who = tab.who.login.toLowerCase();
    const key = tab.grant ? `g:${who}:${tab.grant}` : `u:${who}`;
    const now = this.now();
    if (now - (this.checkedAt.get(key) ?? 0) < ROOM_CHECK_MS) return true;
    let asking = this.asking.get(key);
    if (!asking) {
      asking = this.ask(ws, who, tab.grant, key, now).finally(() => this.asking.delete(key));
      this.asking.set(key, asking);
    }
    if (await asking) return !this.revoked.has(ws);
    this.revoked.add(ws);
    return false;
  }

  /** The directory's answer for the person (and the grant): false, refused (stillAllowed marks the socket). */
  private async ask(ws: S, who: string, grant: string | undefined, key: string, now: number): Promise<boolean> {
    const times: [part: string, ms: number][] = [];
    const timed = async <T>(part: string, ask: () => Promise<T>): Promise<T> => {
      const from = this.now();
      try {
        return await ask();
      } finally {
        times.push([part, this.now() - from]);
      }
    };
    const answer = async () => {
      if (grant && !(await timed("token", () => this.deps.grantLive(who, grant, now)))) return "token";
      return (await timed("person", () => this.deps.userAllowed(who))) ? "yes" : "person";
    };
    const said = await answer().catch(() => "unsure" as const);
    const ms = times.reduce((n, [, t]) => n + t, 0);
    if (ms >= CHECK_SLOW_MS) this.deps.log?.(`  room check ${ms} ms (${times.map(([p, t]) => `${p} ${t} ms`).join(", ")}): ${said}`);
    if (said != "yes") {
      this.checkedAt.delete(key);
      if (said == "unsure") this.deps.onUnsure(who, grant);
      else this.deps.onRevoked(who, said == "token" ? grant : undefined);
      return false;
    }
    // Push evict() may have revoked this socket while D1 was in flight: never re-populate checkedAt or re-join the room.
    if (this.revoked.has(ws)) return false;
    if (this.checkedAt.size > 1_000) this.checkedAt.clear();
    this.checkedAt.set(key, now);
    return true;
  }
}
