// Per-socket FIFO serialization, 3 s throttled revocation checks, and revocation tombstones for DocumentObject room
// WebSockets (worker/objects/document.ts). No Cloudflare runtime types here so unit tests exercise it directly.

export const ROOM_CHECK_MS = 3_000;

export interface RoomTab {
  readonly grant?: string;
  readonly who?: { readonly login: string };
}

export interface RoomSocketQueueDeps {
  grantLive: (login: string, grantId: string, now: number) => Promise<boolean>;
  userAllowed: (login: string) => Promise<boolean>;
  onRevoked: (login: string, grantId?: string) => void;
  now?: () => number;
}

export class RoomSocketQueue<S extends object> {
  private checkedAt = new Map<string, number>();
  private queues = new WeakMap<S, Promise<void>>();
  private revoked = new WeakSet<S>();

  constructor(private readonly deps: RoomSocketQueueDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Marks sockets evicted synchronously and clears cached check timestamps for `login` (or `grant`). */
  markEvicted(login: string, grant: string | undefined, sockets: Iterable<S>): void {
    const who = login.toLowerCase();
    for (const ws of sockets) this.revoked.add(ws);
    for (const k of [...this.checkedAt.keys()]) {
      if (grant != null ? k == `g:${who}:${grant}` : k == `u:${who}` || k.startsWith(`g:${who}:`)) this.checkedAt.delete(k);
    }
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

  private async stillAllowed(ws: S, tab: RoomTab | null): Promise<boolean> {
    if (this.revoked.has(ws)) return false;
    if (!tab?.who) return true;
    const who = tab.who.login.toLowerCase();
    const key = tab.grant ? `g:${who}:${tab.grant}` : `u:${who}`;
    const now = this.now();
    if (now - (this.checkedAt.get(key) ?? 0) < ROOM_CHECK_MS) return true;
    if (tab.grant && !(await this.deps.grantLive(who, tab.grant, now).catch(() => true))) {
      this.revoked.add(ws);
      this.checkedAt.delete(key);
      this.deps.onRevoked(who, tab.grant);
      return false;
    }
    if (!(await this.deps.userAllowed(who).catch(() => true))) {
      this.revoked.add(ws);
      this.checkedAt.delete(key);
      this.deps.onRevoked(who);
      return false;
    }
    // Push evict() may have revoked this socket while D1 was in flight: never re-populate checkedAt or re-join the room.
    if (this.revoked.has(ws)) return false;
    if (this.checkedAt.size > 1_000) this.checkedAt.clear();
    this.checkedAt.set(key, now);
    return true;
  }
}
