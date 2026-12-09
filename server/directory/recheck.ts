// The re-check of a sign-in with its provider: the admins' setting sign_in_recheck_hours (off, or every N hours).
//
// A person's last check with a provider is their newest sign-in: `identities.last_used`. A sign-in at Erga's callback
// writes it (Identities.used); one that the gate made by itself is written at its first request here (`passed`).
// With the re-check at N hours, three things count only while a check is younger than N hours:
//
//   - a sign-in, by its own age: its page goes by the provider again (server/identity/admit.ts, tooOld);
//   - an agent's token, by its person's last check: it works again by itself after their next sign-in
//     (server/identity/grants.ts, `good` and `live`: the bridge's connection asks `live`);
//   - an open connection of a document's room, a browser's or an agent's (worker/objects/room-checks.ts asks `lately`).
//
// Where a front signs people in (Cloudflare Access, AWS's load balancer: `front`), its session is the re-check of a
// sign-in, and the setting is locked to that session's hours (server/identity/mode.ts, frontSession). Erga sends no
// page by the provider again there: the front does, when its session ends.
//
//   - Behind Access, a person's proof is of a session, and says when it ends: that session is their check until then.
//     Their agents (Access signs those in too, and never asks the provider of them again) and their open connections
//     count while the newest session that Erga saw lasts, and again by themselves once the person comes by Access anew.
//   - Behind the load balancer, Erga knows no time of a sign-in and no end of a session: nothing follows there.
//
// Trap: an account with no identity (local development's people) has no provider to check with. It always counts:
// never read "no check" as "an old check".

import type { Sql } from "./model.ts";
import type { ServerConfig } from "./settings.ts";

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** A front that signs people in, and holds their session. */
export type Front = "access" | "alb";

export class Recheck {
  /** Each person's last check as `lately` last read it. A check only moves on, so a young one needs no query. */
  private at = new Map<string, number>();

  constructor(
    private sql: Sql,
    private config: ServerConfig,
    private front: Front | null
  ) {}

  /**
   * The hours after which Erga sends a sign-in's page by the provider again, or null: off, or a front does that.
   * `stored`: the setting's row, which the caller read in its own query (so a change counts at once on every isolate,
   * with no query more).
   */
  hours(stored: string | null): number | null {
    return this.front ? null : this.follows(stored);
  }

  /** The hours that a person's agents and open connections follow their last check by, or null: off, or the load balancer's. */
  private follows(stored: string | null): number | null {
    return this.front == "alb" ? null : this.config.ofRow("sign_in_recheck_hours", stored);
  }

  /** Whether a person's last check, at `at`, still counts. null: they have no identity (the trap at the top). */
  counts(at: number | null | undefined, stored: string | null, now = Date.now()): boolean {
    const hours = this.follows(stored);
    return hours == null || at == null || now - Number(at) < hours * HOUR;
  }

  /**
   * A person's request came with a sign-in made at `who.i` that ends at `who.e` (seconds), and their last check kept
   * is `had`: a newer one is their last check now. Within a minute of the one kept it is the same sign-in (the
   * callback wrote it), and writes nothing. Behind Access the check is the session's end less the setting's hours: so
   * it counts until that session ends, whatever the real length of Access's session is.
   */
  async passed(provider: string, subject: string, who: { i: number; e: number }, had: number | null, stored: string | null): Promise<void> {
    const hours = this.follows(stored);
    if (this.front && hours == null) return;
    const at = this.front ? who.e * 1000 - hours! * HOUR : who.i;
    if (at <= (had ?? 0) + MINUTE) return;
    await this.sql.run(
      "UPDATE identities SET last_used = ?3 WHERE provider = ?1 AND subject = ?2 AND COALESCE(last_used, 0) < ?3",
      provider,
      subject,
      at
    );
  }

  /**
   * Whether a person's open connections still count: their last check is young enough. The setting is read as every
   * isolate keeps it (ten seconds), and the check anew only when the one kept here is too old.
   */
  async lately(login: string, now = Date.now()): Promise<boolean> {
    if (this.front == "alb") return true;
    const hours = await this.config.get("sign_in_recheck_hours");
    if (hours == null) return true;
    const who = login.toLowerCase();
    const young = (at: number | undefined) => at != null && now - at < hours * HOUR;
    if (young(this.at.get(who))) return true;
    const [row] = await this.sql.all<{ at: number | null }>(
      "SELECT MAX(COALESCE(last_used, 0)) AS at FROM identities WHERE login = ?1",
      who
    );
    if (row?.at == null) return true;
    if (this.at.size > 10_000) this.at.clear();
    this.at.set(who, Number(row.at));
    return young(Number(row.at));
  }
}
