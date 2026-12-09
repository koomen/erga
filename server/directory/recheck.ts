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
// Where a front's own session is the re-check (Cloudflare Access, AWS's load balancer: `front`), Erga keeps none. The
// setting is locked to that session's hours there (server/identity/mode.ts, frontSessionHours), each request comes
// with a new proof, and Erga knows no time of a sign-in.
//
// Trap: an account with no identity (local development's people) has no provider to check with. It always counts:
// never read "no check" as "an old check".

import type { Sql } from "./model.ts";
import type { ServerConfig } from "./settings.ts";

const HOUR = 3_600_000;
const MINUTE = 60_000;

export class Recheck {
  /** Each person's last check as `lately` last read it. A check only moves on, so a young one needs no query. */
  private at = new Map<string, number>();

  constructor(
    private sql: Sql,
    private config: ServerConfig,
    private front: boolean
  ) {}

  /**
   * The re-check's hours that Erga keeps, or null: off, or the front's. `stored`: the setting's row, which the caller
   * read in its own query (so a change counts at once on every isolate, with no query more).
   */
  hours(stored: string | null): number | null {
    return this.front ? null : this.config.ofRow("sign_in_recheck_hours", stored);
  }

  /** Whether a person's last check, at `at`, still counts. null: they have no identity (the trap at the top). */
  counts(at: number | null | undefined, stored: string | null, now = Date.now()): boolean {
    const hours = this.hours(stored);
    return hours == null || at == null || now - Number(at) < hours * HOUR;
  }

  /**
   * A person's request came with a sign-in made at `at`, and their last check kept is `had`: a newer sign-in is their
   * last check now. Within a minute of the one kept it is the same sign-in (the callback wrote it), and writes nothing.
   */
  async passed(provider: string, subject: string, at: number, had: number | null): Promise<void> {
    if (this.front || at <= (had ?? 0) + MINUTE) return;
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
    if (this.front) return true;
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
