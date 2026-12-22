// The bridge's update of itself: it takes a newer bridge from its own Erga, and restarts as it once no agent's turn is
// on (updater.ts: the states, the download and its check).

import type { ErgaDaemon } from "./daemon.ts";
import type { UpdateResult } from "./daemon-types.ts";
import {
  downloadAndSwap,
  fetchUpdateManifest,
  readPinnedOrigin,
  type UpdateEffect,
  type UpdateEvent,
  type UpdateManifest,
  type UpdateState,
  updateStep,
} from "./updater.ts";

export class Updates {
  state: UpdateState;
  private outdatedAt = 0;

  constructor(private readonly d: ErgaDaemon) {
    this.state = { at: "idle", version: d.version };
  }

  /** Asks the bridge's own Erga for a newer bridge, and takes it. */
  async check(checkOnly = false): Promise<UpdateResult> {
    const pinned = readPinnedOrigin(this.d.home);
    if (!pinned) return { ok: true, updated: false, version: this.d.version };
    if (!this.step({ on: "check" }).length) return this.notNow();
    try {
      const manifest = await fetchUpdateManifest(pinned);
      if (checkOnly || manifest.version == this.d.version) {
        this.step({ on: "up_to_date" });
        return { ok: true, updated: false, version: this.d.version, latest: manifest.version };
      }
      return await this.apply(manifest);
    } catch (e) {
      return this.failed(e);
    }
  }

  /** Takes the bridge that `manifest` names: downloads it, checks it, and restarts as it once no agent's turn is on. */
  async apply(manifest: UpdateManifest): Promise<UpdateResult> {
    const pinned = readPinnedOrigin(this.d.home);
    if (!pinned) return { ok: true, updated: false, version: this.d.version };
    if (!this.step({ on: "manifest", manifest }).length) return { ...this.notNow(), latest: manifest.version };
    try {
      const { version, bundlePath } = await downloadAndSwap(pinned, manifest, this.d.home);
      const effects = this.step({ on: "swapped", nextVersion: version, bundlePath, busy: this.d.agents.turns > 0 });
      this.d.save();
      if (this.state.at == "pending_restart") {
        this.d.log(`bridge update ${version} verified — waiting for active turn to finish before restarting`);
        return { ok: true, updated: true, pendingRestart: true, version: this.d.version, latest: version };
      }
      if (effects.some((ef) => ef.do == "restart")) this.d.opts.onRestart?.(version);
      return { ok: true, updated: true, version: this.d.version, latest: version };
    } catch (e) {
      return this.failed(e);
    }
  }

  /** The update's next state (updateStep), and what to do. */
  private step(event: UpdateEvent): UpdateEffect[] {
    const { state, effects } = updateStep(this.state, event);
    this.state = state;
    return effects;
  }

  /** An update is on already, or waits for a turn's end. */
  private notNow(): UpdateResult {
    return { ok: true, updated: false, pendingRestart: this.state.at == "pending_restart", version: this.d.version };
  }

  private failed(e: unknown): UpdateResult {
    const message = e instanceof Error ? e.message : String(e);
    this.step({ on: "fail", message });
    return { ok: false, version: this.d.version, error: message };
  }

  /**
   * A document's server is newer than this bridge reads (its start is of another version): a newer bridge is out. It
   * checks for it, once a minute at most, and the update restarts the bridge once no agent's turn is on (updateStep).
   * Before, an old bridge stayed up and synced nothing until someone ran `erga-bridge update` (2026-12-16).
   */
  outdated(): void {
    if (Date.now() - this.outdatedAt < 60_000) return;
    this.outdatedAt = Date.now();
    this.d.log("a document's server is newer than this bridge: checking for a newer bridge");
    void this.check();
  }

  /** An agent's turn ended: the update that waited for it restarts the bridge. */
  idle(): void {
    if (this.d.agents.turns > 0 || this.state.at != "pending_restart") return;
    const restart = this.step({ on: "turn_idle" }).find((ef) => ef.do == "restart");
    if (restart) {
      this.d.save();
      this.d.opts.onRestart?.(restart.nextVersion);
    }
  }
}
