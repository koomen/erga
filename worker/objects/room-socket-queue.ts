// Per-socket FIFO serialization, 3 s throttled revocation checks, and revocation tombstones for DocumentObject room
// WebSockets (worker/objects/document.ts). No Cloudflare runtime types here so unit tests exercise it directly.
// The check runs when a socket sends (`message`) and before the room sends it new content (`sending`): a tab that only
// reads sends nothing, and without the second it got every edit after its person was removed. No timer: an idle room
// asks nothing.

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
  /** A check on its way, by key: a second ask meanwhile waits for it instead of asking again. */
  private asking = new Map<string, Promise<boolean>>();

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
    if (grant && !(await this.deps.grantLive(who, grant, now).catch(() => true))) {
      this.checkedAt.delete(key);
      this.deps.onRevoked(who, grant);
      return false;
    }
    if (!(await this.deps.userAllowed(who).catch(() => true))) {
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
