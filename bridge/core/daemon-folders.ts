// The bridge's folders: each Erga document that is mounted here (YjsDiskSync, one for all its agents), the saved ones
// that a start brings back, and those that failed to come back (mount-retry.ts).
//
// Only an unmount removes a mount's folder, after a last sync, to ~/.erga/trash/; a stop, a crash or a lost connection
// leaves it. A mount whose folder is gone, replaced or unreadable is lost (yjs-sync.ts, `rooted`): its sync stops and
// says so, and nothing is removed: no file in the document, no folder, no record of the last sync.

import { CLIENT_NAME, getAccessToken, normalizeOrigin } from "./auth.ts";
import type { ErgaDaemon } from "./daemon.ts";
import { removeMountedFolder, resolveDocument } from "./daemon-io.ts";
import type { MountedDoc, PersistedMount, UnmountResult } from "./daemon-types.ts";
import { managedBaseDir, managedDocDir } from "./doc-paths.ts";
import { stamp } from "./folder-files.ts";
import { writeMountDiskGuides, writeParentDiskGuides } from "./guides.ts";
import { type Failing, type RetryEvent, retryStep } from "./mount-retry.ts";
import type { SyncProblem } from "./problems.ts";
import { YjsDiskSync } from "./yjs-sync.ts";

const mountKey = (origin: string, docId: string) => `${origin}\n${docId}`;
/** How many saved mounts a start restores at once. */
const MOUNTS_AT_ONCE = 3;

export const urlOf = (m: MountedDoc) => `${m.origin}/${m.owner}/${m.slug}`;

export class Folders {
  private mounts = new Map<string, MountedDoc>();
  private opening = new Map<string, Promise<MountedDoc>>();
  /** The saved mounts that a start still restores: they stay in bindings.json meanwhile (a restart then loses none). */
  private restoring: PersistedMount[] = [];
  /** The saved mounts that failed to come back (mount-retry.ts), by mountKey: each is tried again, and stays saved. */
  private failing = new Map<string, { mount: PersistedMount; state: Failing; timer?: ReturnType<typeof setTimeout> }>();

  constructor(private readonly d: ErgaDaemon) {}

  at(origin: string, docId: string): MountedDoc | undefined {
    return this.mounts.get(mountKey(origin, docId));
  }

  find(is: (m: MountedDoc) => boolean): MountedDoc | undefined {
    return [...this.mounts.values()].find(is);
  }

  status() {
    return {
      mounts: [...this.mounts.values()].map((m) => ({
        origin: m.origin,
        docId: m.docId,
        url: urlOf(m),
        dir: m.dir,
        title: m.title,
        template: m.template,
        textEditor: m.textEditor,
        merged: m.sync.merged,
        kept: m.sync.kept,
      })),
      failing: [...this.failing.values()].map((f) => ({ origin: f.mount.origin, docId: f.mount.docId, ...f.state })),
    };
  }

  /** What a restart brings back: the mounts, and those that are not back yet. */
  saved(): PersistedMount[] {
    return [
      ...[...this.mounts.values()].map((m) => ({ origin: m.origin, docId: m.docId })),
      ...[...this.restoring, ...[...this.failing.values()].map((f) => f.mount)].filter(
        (r, i, all) => !this.mounts.has(mountKey(r.origin, r.docId)) && all.indexOf(r) == i
      ),
    ];
  }

  /** An event of a saved mount that did not come back (mount-retry.ts): its new state, and what that asks for. */
  private retry(m: PersistedMount, ev: RetryEvent): void {
    if (this.d.stopped) return;
    const key = mountKey(m.origin, m.docId);
    const was = this.failing.get(key);
    clearTimeout(was?.timer);
    const { state, effects } = retryStep(was?.state ?? null, ev, this.d.opts.mountRetryMs);
    const now: { mount: PersistedMount; state: Failing; timer?: ReturnType<typeof setTimeout> } | undefined = state
      ? { mount: m, state }
      : undefined;
    if (now) this.failing.set(key, now);
    else this.failing.delete(key);
    for (const f of effects) {
      if (f.do == "retry") {
        this.d.event("mount_retry", undefined, { doc: m.docId, tries: state!.tries, waitMs: f.after, why: state!.why });
        now!.timer = setTimeout(() => {
          if (this.d.stopped) return;
          void this.mount(m.origin, `/d/${m.docId}`, { interactive: false }).then(
            () => this.retry(m, { on: "mounted" }),
            (error) => this.retry(m, { on: "failed", error, at: Date.now() })
          );
        }, f.after);
      } else if (f.do == "tell") {
        for (const c of this.d.agents.on(m.origin, m.docId)) c.client.sendEvent(m.docId, { t: "error", text: f.text });
      } else {
        this.d.event("mount_gone", undefined, { doc: m.docId, status: f.status });
        this.restoring = this.restoring.filter((r) => r != m);
        this.d.save();
      }
    }
  }

  /** The document's folder here, synced: the one that is mounted already, else a new one. */
  async mount(origin: string, docRef: string, opts: { interactive?: boolean } = {}): Promise<MountedDoc> {
    const t0 = performance.now();
    const meta = await resolveDocument(origin, CLIENT_NAME, docRef, { interactive: opts.interactive ?? false });
    const key = mountKey(origin, meta.id);
    const existing = this.mounts.get(key);
    if (existing) return existing;
    let pending = this.opening.get(key);
    if (!pending) {
      pending = (async () => {
        const dir = managedDocDir(this.d.home, origin, meta.owner, meta.slug);
        const base = managedBaseDir(this.d.home, origin, meta.owner, meta.slug);
        writeParentDiskGuides(this.d.home);
        const url = `${origin}/${meta.owner}/${meta.slug}`;
        const storedTemplate = meta.starterTemplate ?? null;
        const sync = new YjsDiskSync({
          origin,
          docId: meta.id,
          dir,
          base,
          token: async () => {
            const t = await getAccessToken(origin, CLIENT_NAME, { interactive: opts.interactive ?? false, log: this.d.log });
            if (!t) throw new Error(`No token for ${origin}`);
            return t;
          },
          log: this.d.log,
          watch: this.d.opts.watch,
          problemHoldMs: this.d.opts.problemHoldMs,
          pollEveryMs: this.d.opts.pollEveryMs,
          onProblem: (problem) => void this.problem(origin, meta.id, problem),
          onOutdated: () => this.d.updates.outdated(),
          onCodeProblem: (notice) => void this.d.agents.notice(origin, meta.id, notice),
          onText: (rel) => {
            if (rel != "index.html" && rel != "AGENTS.md") return;
            const cur = this.mounts.get(key);
            const next = writeMountDiskGuides({ title: cur?.title ?? meta.title, url, dir, template: storedTemplate });
            if (cur) {
              cur.template = next.template;
              cur.textEditor = next.textEditor;
            }
          },
        });
        await sync.start().catch((e) => {
          this.d.event("mount_failed", undefined, {
            doc: meta.id,
            ms: Math.round(performance.now() - t0),
            why: String(e instanceof Error ? e.message : e).slice(0, 200),
          });
          throw e;
        });
        this.d.event("mount", undefined, { doc: meta.id, ms: Math.round(performance.now() - t0), ...sync.took });
        if (this.d.stopped) {
          await sync.stop({ exiting: this.d.exiting }).catch(() => {});
          throw new Error("Daemon stopped");
        }
        if (sync.merged.length || sync.kept.length) {
          this.d.event("mount_offline", undefined, { doc: meta.id, merged: sync.merged.length, kept: sync.kept.length });
        }
        const kind = writeMountDiskGuides({ title: meta.title, url, dir, template: storedTemplate });
        const m: MountedDoc = {
          origin,
          docId: meta.id,
          owner: meta.owner,
          slug: meta.slug,
          title: meta.title,
          dir,
          template: kind.template,
          textEditor: kind.textEditor,
          base,
          sync,
        };
        this.mounts.set(key, m);
        return m;
      })().finally(() => this.opening.delete(key));
      this.opening.set(key, pending);
    }
    return pending;
  }

  /**
   * What a mount's sync did not do (yjs-sync.ts): the log and the panel say so. A lost mount is no unmount: it leaves
   * the list and its agents end (they work in the folder), and nothing is removed.
   */
  private async problem(origin: string, docId: string, problem: SyncProblem): Promise<void> {
    this.d.event(problem.kind, undefined, { doc: docId });
    const agents = this.d.agents.on(origin, docId);
    for (const c of agents) c.client.sendEvent(docId, { t: "error", text: problem.text });
    if (problem.kind != "mount_lost") return;
    this.mounts.delete(mountKey(origin, docId));
    for (const c of agents) await this.d.agents.disconnect(c.id);
    this.d.save();
  }

  /**
   * The person's own unmount, and the only way a mount's folder goes: the document's agents end (they work in the
   * folder), a last sync, and then the folder moves to the trash (`removeMountedFolder`).
   */
  async unmount(docId: string, rawOrigin?: string): Promise<UnmountResult> {
    const mount = rawOrigin
      ? this.mounts.get(mountKey(normalizeOrigin(rawOrigin), docId))
      : [...this.mounts.values()].find((m) => m.docId == docId);
    if (!mount) return this.unmountFailing(docId, rawOrigin);
    this.mounts.delete(mountKey(mount.origin, mount.docId));
    const agents = this.d.agents.on(mount.origin, mount.docId);
    for (const c of agents) await this.d.agents.disconnect(c.id);
    const left = await mount.sync.unsynced().catch(() => null);
    await mount.sync.stop().catch(() => {});
    this.d.save();
    const result = await removeMountedFolder(this.d.home, mount, left, agents.length > 0, stamp());
    this.d.event("unmount", undefined, { doc: docId, trashed: result.trash != null, kept: result.kept.length });
    return result;
  }

  /** An unmount of a saved mount that is failing to come back: it is tried no more, and not saved; its folder stays. */
  private async unmountFailing(docId: string, rawOrigin?: string): Promise<UnmountResult> {
    const f = [...this.failing.values()].find(
      (f) => f.mount.docId == docId && (!rawOrigin || f.mount.origin == normalizeOrigin(rawOrigin))
    );
    if (!f) return { ok: false };
    this.retry(f.mount, { on: "unmounted" });
    for (const c of this.d.agents.on(f.mount.origin, docId)) await this.d.agents.disconnect(c.id);
    this.d.save();
    this.d.event("unmount", undefined, { doc: docId, trashed: false, kept: 0 });
    return { ok: true, kept: [], why: "It was not syncing (it failed since the bridge started): its folder stays where it was." };
  }

  /** The mounts that `restore` brings back: they count as saved from now on. */
  expect(saved: readonly PersistedMount[]): void {
    this.restoring = [...saved];
  }

  /** Brings the saved mounts back, MOUNTS_AT_ONCE at a time (a large document's took up to 2 min, and held up every other). */
  async restore(): Promise<void> {
    const queue = [...this.restoring];
    await Promise.all(
      Array.from({ length: MOUNTS_AT_ONCE }, async () => {
        for (let m = queue.shift(); m && !this.d.stopped; m = queue.shift()) {
          await this.mount(m.origin, `/d/${m.docId}`, { interactive: false }).catch((error) =>
            this.retry(m, { on: "failed", error, at: Date.now() })
          );
          this.restoring = this.restoring.filter((r) => r != m);
        }
      })
    );
    this.restoring = [];
  }

  async stop(opts: { exiting?: boolean }): Promise<void> {
    for (const f of this.failing.values()) clearTimeout(f.timer);
    for (const m of this.mounts.values()) {
      await m.sync.flush().catch(() => {});
      await m.sync.stop(opts).catch(() => {});
    }
    this.mounts.clear();
  }
}
