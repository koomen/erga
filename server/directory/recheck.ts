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
// A person who is away loads no page, and their agents and open documents go on: where Erga runs the sign-in with an
// issuer of its own (`renewal`), it keeps the sign-in's refresh token, encrypted, while the re-check is on (the
// first sign-in after it goes off drops them all). When a check is half used up and something of the person's asks
// (`renewed`), Erga asks the issuer with it: a yes is the person's last check now, with no page and no prompt. A no
// drops the token, and no answer changes nothing: so a person the issuer refuses, or one that Erga can ask nothing
// about, is out when the last check is N hours old.
//
// Trap: an account with no identity (local development's people) has no provider to check with. It always counts:
// never read "no check" as "an old check".

import { KeyBox } from "./api-keys.ts";
import type { Sql } from "./model.ts";
import type { ServerConfig } from "./settings.ts";

const HOUR = 3_600_000;
const MINUTE = 60_000;
/** Longer than a sign-in, and an agent's token, last (30 days at most). */
const STALE = 45 * 24 * HOUR;

/** What a provider answers a sign-in's refresh token: still its person (with the next token, if it gave one), no longer, or nothing. */
export type Renewed = { is: "good"; refresh: string | null } | { is: "gone" } | { is: "unknown" };

/** The silent check: the provider whose sign-ins' refresh tokens are kept, the question to it, and the key they are kept under. */
export interface Renewal {
  provider: string;
  ask(x: { refresh: string; sub: string }): Promise<Renewed>;
  /** SECRETS_KEY; null: this server keeps no token. */
  secret: string | null;
}

export class Recheck {
  /** Each person's last check as `lately` last read it. A check only moves on, so a young one needs no query. */
  private at = new Map<string, number>();
  /** When this isolate last tried a person's silent check: one try in a minute. */
  private tried = new Map<string, number>();
  /** The silent check, where this server can make it: the issuer, and the box that its tokens are kept in. */
  private silent: (Renewal & { box: KeyBox }) | null;

  constructor(
    private sql: Sql,
    private config: ServerConfig,
    private front: boolean,
    renewal: Renewal | null = null
  ) {
    this.silent = renewal?.secret ? { ...renewal, box: new KeyBox(renewal.secret, "erga-sign-in-tokens") } : null;
  }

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
   * A sign-in gave this refresh token (null: none). It is kept, encrypted for this person at the issuer alone, only
   * while the re-check is on and this server can ask with it. Else the person's is dropped, and with the re-check off
   * everybody's. (By the issuer's name of the person: a first sign-in's account is made after its callback.)
   */
  async keep(provider: string, subject: string, refresh: string | null): Promise<void> {
    if ((await this.config.get("sign_in_recheck_hours")) == null) return this.sql.run("DELETE FROM sign_in_tokens");
    if (!refresh || this.silent?.provider != provider)
      return this.sql.run("DELETE FROM sign_in_tokens WHERE provider = ?1 AND subject = ?2", provider, subject);
    const sealed = JSON.stringify(await this.silent.box.seal(`${provider}:${subject}`, refresh));
    const now = Date.now();
    await this.sql.run(
      "INSERT INTO sign_in_tokens (provider, subject, refresh, at, asked) VALUES (?1, ?2, ?3, ?4, NULL) ON CONFLICT(provider, subject) DO UPDATE SET refresh = ?3, at = ?4, asked = NULL",
      provider,
      subject,
      sealed,
      now
    );
    // (A token that nothing renewed for longer than a sign-in lasts is nobody's check any more.)
    await this.sql.run("DELETE FROM sign_in_tokens WHERE at < ?1", now - STALE);
  }

  /** The silent check, when a person's is due: half of the hours of their check, at `at`, are over, and this isolate did not try in the last minute. */
  private due(who: string, at: number, hours: number, now: number) {
    return now - at >= (hours * HOUR) / 2 && now - (this.tried.get(who) ?? 0) >= MINUTE ? this.silent : null;
  }

  /**
   * A person's last check, `checked`, after their silent check, if it is due, a refresh token is kept, and nobody
   * asked with it in the last minute (in one statement: an issuer that gives a new token with each answer takes the
   * old one once). The request that asks waits for the issuer.
   */
  async renewed(login: string, checked: number | null | undefined, hours: number | null, now = Date.now()): Promise<number | null> {
    const at = checked == null ? null : Number(checked);
    const who = login.toLowerCase();
    const silent = hours == null || at == null ? null : this.due(who, at, hours, now);
    if (!silent) return at;
    if (this.tried.size > 10_000) this.tried.clear();
    this.tried.set(who, now);
    const provider = silent.provider;
    const [mine] = await this.sql.all<{ subject: string; refresh: string }>(
      "UPDATE sign_in_tokens SET asked = ?3 WHERE provider = ?2 AND subject IN (SELECT subject FROM identities WHERE login = ?1 AND provider = ?2) AND COALESCE(asked, 0) <= ?4 RETURNING subject, refresh",
      who,
      provider,
      now,
      now - MINUTE
    );
    if (!mine) return at;
    const label = `${provider}:${mine.subject}`;
    const token = await silent.box.open(label, JSON.parse(mine.refresh)).catch(() => null);
    // (A token that does not open here was kept under another key: it is as one that the issuer refuses. An issuer
    // that does not answer says nothing.)
    const answer: Renewed | null = token ? await silent.ask({ refresh: token, sub: mine.subject }).catch(() => null) : { is: "gone" };
    if (answer?.is == "gone") await this.sql.run("DELETE FROM sign_in_tokens WHERE provider = ?1 AND subject = ?2", provider, mine.subject);
    if (answer?.is != "good") return at;
    const next = answer.refresh ? JSON.stringify(await silent.box.seal(label, answer.refresh)) : null;
    await this.sql.run(
      "UPDATE identities SET last_used = MAX(COALESCE(last_used, 0), ?3) WHERE provider = ?1 AND subject = ?2",
      provider,
      mine.subject,
      now
    );
    await this.sql.run(
      "UPDATE sign_in_tokens SET refresh = COALESCE(?4, refresh), at = ?3 WHERE provider = ?1 AND subject = ?2",
      provider,
      mine.subject,
      now,
      next
    );
    this.at.set(who, now);
    return now;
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
    const young = (at: number | null | undefined): at is number => at != null && now - at < hours * HOUR;
    // (A check that is half used up is asked again, silently: `renewed`, one try in a minute.)
    const kept = this.at.get(who);
    if (young(kept) && !this.due(who, kept, hours, now)) return true;
    const [row] = await this.sql.all<{ at: number | null }>(
      "SELECT MAX(COALESCE(last_used, 0)) AS at FROM identities WHERE login = ?1",
      who
    );
    if (row?.at == null) return true;
    if (this.at.size > 10_000) this.at.clear();
    this.at.set(who, Number(row.at));
    return young(await this.renewed(who, Number(row.at), hours, now));
  }
}
