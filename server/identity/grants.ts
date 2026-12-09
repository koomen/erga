// Agent grants: a person lets an agent, a script, the API or MCP act for them. The gate signs the agent's tokens
// (gate/core.ts: a token names the person and a grant's id, and says nothing else). A grant is the row the server
// keeps for it: what it is for, and whether its person revoked it. The server reads the row on every request of the
// agent (`good`), so a revoke works at once, on every copy of the server. Each grant stands for one person, within a
// scope:
//
//   document    one document (`docId`), with the person's rights there, and nothing else: no listing, making or
//               deleting other documents
//   documents   everything the person can do with documents, but no admin power
//   admin       everything the person can do, admin power included while they are an admin (Users.isAdmin, checked on
//               every request); only an admin can make one
//
// A grant from MCP's sign-in is one exchange's of its code. The gate keeps no state, so it can't refuse a code's second
// use in the code's 60 seconds; it marks each exchange's tokens instead (gate/core.ts, `token`). The first token of a
// grant that comes here says which exchange is the grant's (`exchange`), and a token of another exchange revokes the
// grant: so a second use of a code gives nothing, and its person sees the revoke in Settings and in the changelog.
//
// A grant ends after GRANT_DAYS at most (the gate's tokens end then too), or sooner if its maker chose. Only a person
// signed in in a browser makes one: on the approval page of MCP's sign-in (authorize.ts), or as a token to paste
// (tokens-page.ts). An agent never can, whatever its scope.

import * as Schema from "effect/Schema";
import { changeLogEntry } from "../../shared/attribution.ts";
import { randomString } from "../../shared/bytes.ts";
import { ALPHABET, type Directory, type Sql } from "../directory/index.ts";

export type Scope = "document" | "documents" | "admin";
export const SCOPES: readonly Scope[] = ["document", "documents", "admin"];
/** The most days a grant lasts: its person approves again after that (the gate's Config.grantDays is the same). */
export const GRANT_DAYS = 30;
export const LABEL_MAX = 80;
/** How long a completed OAuth authorization handoff is remembered to block replay (24 hours). */
export const HANDOFF_TTL_MS = 24 * 60 * 60_000;

async function sha256Url(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/** last_used is written at most this often, so an agent's request isn't a write every time. */
const TOUCH_MS = 5 * 60 * 1000;

/** A grant as its person's list shows it. */
export interface Grant {
  id: string;
  /** Whom it stands for: their account. */
  login: string;
  /** What it's for, as whoever made it put it ("Claude Code", "My script"). */
  label: string;
  scope: Scope;
  /** A document grant's document (its id). */
  docId: string | null;
  /** When it stops working (milliseconds since the epoch). */
  expires: number;
  created: number;
  lastUsed: number | null;
}

/** What a grant is for, as its maker asks: its scope, a document grant's document, and when it ends (none: after GRANT_DAYS). */
export interface Ask {
  scope: Scope;
  docId?: string | null;
  expires?: number | null;
}

/** Who makes a grant: their account, the person as the gate names them, and how they act when not in person (`via`). */
export interface Maker {
  login: string;
  provider: string;
  subject: string;
  via?: string;
}

/** Why a grant can't be made (a wrong scope, a document that isn't the person's to open): the message says so. */
export class ScopeError extends Schema.TaggedError<ScopeError>()("ScopeError", { message: Schema.String }) {
  readonly status = 403;
}

/** The rule, with no exception: a token is made by a person, in person. An agent never makes one, of any kind. */
export const NOT_FOR_AGENTS = "An agent can't make a token: a user makes one, signed in as themselves, on the page.";

/** How the changelog says that the server revoked a grant whose code was traded for tokens two times. */
export const CODE_USED_TWICE = "the server (the grant's code was used two times)";

const clip = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, LABEL_MAX) || "Agent";

interface Row {
  id: string;
  login: string;
  provider: string;
  subject: string;
  label: string;
  scope: string;
  doc_id: string | null;
  expires: number;
  created: number;
  last_used: number | null;
  revoked: number | null;
  exchange: string | null;
  oauth_client_id?: string | null;
}
const fromRow = (r: Row): Grant => ({
  id: r.id,
  login: r.login,
  label: r.label,
  scope: r.scope as Scope,
  docId: r.doc_id ?? null,
  expires: Number(r.expires),
  created: Number(r.created),
  lastUsed: r.last_used == null ? null : Number(r.last_used),
});
/** A grant that works at ?2: not revoked, not ended. */
const LIVE = "revoked IS NULL AND expires > ?2";
/**
 * With a grant's row, in its own query: when its person last passed a provider, and the stored row of the admins'
 * re-check. A grant is good only while that check counts (directory/recheck.ts).
 */
const CHECK = `(SELECT MAX(COALESCE(i.last_used, 0)) FROM identities i WHERE i.login = agent_grants.login) AS checked,
  (SELECT c.value FROM server_config c WHERE c.key = 'sign_in_recheck_hours') AS recheck`;
type Checked = { checked: number | null; recheck: string | null };

export class Grants {
  private readonly onRevoked?: (login: string, id: string) => Promise<void>;

  /** `dir` checks who may have which scope: admin for admins only, a document grant for a document the person may open. */
  constructor(
    private sql: Sql,
    private dir: Directory,
    opts: { revoked?: (login: string, id: string) => Promise<void> } = {}
  ) {
    this.onRevoked = opts.revoked;
  }

  /** Longest lifetime (in days) any new grant may have: capped at both GRANT_DAYS and the server's sign_in_days. */
  async maxDays(): Promise<number> {
    return Math.min(GRANT_DAYS, await this.dir.config.get("sign_in_days", { fresh: true }));
  }

  /**
   * Checks what someone asks a grant to be (throws ScopeError, saying why): a scope there is, admin only for an admin,
   * a document they may open, and an end in the future. Returns it tidied: its end is maxDays() from now at most.
   */
  async check(who: { login: string }, ask: Ask, now = Date.now()): Promise<Required<Ask> & { expires: number }> {
    if (!SCOPES.includes(ask.scope)) throw new ScopeError({ message: `"${ask.scope}" isn't a scope: document, documents or admin.` });
    const most = now + (await this.maxDays()) * 86_400_000;
    const expires = ask.expires == null ? most : Math.min(Number(ask.expires), most);
    if (!(expires > now)) throw new ScopeError({ message: "The expiry must be in the future." });
    if (ask.scope == "admin" && !(await this.dir.users.isAdmin(who.login)))
      throw new ScopeError({ message: "Only an admin can make an admin token." });
    if (ask.scope != "document") return { scope: ask.scope, docId: null, expires };
    const doc = ask.docId ? await this.dir.find(ask.docId) : null;
    if (!doc || !(await this.dir.access({ login: who.login.toLowerCase() }, doc)))
      throw new ScopeError({ message: "A document token needs a document you may open." });
    return { scope: "document", docId: doc.id, expires };
  }

  /** A new grant of `who`'s, within `ask` (check). The gate makes its token: the server never holds one. */
  async make(who: Maker, label: string | null | undefined, ask: Ask): Promise<Grant> {
    if (who.via) throw new ScopeError({ message: NOT_FOR_AGENTS });
    const now = Date.now();
    const { scope, docId, expires } = await this.check(who, ask, now);
    const grant: Grant = {
      id: randomString(16, ALPHABET),
      login: who.login.toLowerCase(),
      label: clip(label),
      scope,
      docId,
      expires,
      created: now,
      lastUsed: null,
    };
    await this.sql.run(
      "INSERT INTO agent_grants (id, login, provider, subject, label, scope, doc_id, expires, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
      grant.id,
      grant.login,
      who.provider,
      who.subject,
      grant.label,
      scope,
      docId,
      expires,
      now
    );
    await this.changed(grant.login, grant.id);
    return grant;
  }

  /** Their open Settings shows this grant as it is now, or without it (server/news/). */
  private changed(login: string, id: string): Promise<void> {
    return this.dir.publish([{ key: `token:${id}`, to: [login] }]);
  }

  /**
   * Lightweight read-only check: whether `id` is still a live, unrevoked grant belonging to `login`, whose person's
   * last check with a provider still counts (an agent's open connections ask).
   */
  async live(login: string, id: string, now = Date.now()): Promise<boolean> {
    if (!id) return false;
    const [row] = await this.sql.all<{ id: string } & Checked>(
      `SELECT id, ${CHECK} FROM agent_grants WHERE id = ?1 AND login = ?3 AND ${LIVE}`,
      id,
      now,
      login.toLowerCase()
    );
    return !!row && this.dir.recheck.counts(await this.renewed(login, row, now), row.recheck, now);
  }

  /** The person's last check, after their silent check with the provider where one is due (directory/recheck.ts). */
  private renewed(login: string, row: Checked, now: number): Promise<number | null> {
    return this.dir.recheck.renewed(login, row.checked, this.dir.recheck.hours(row.recheck), now);
  }

  /**
   * The grant an agent's token names, if it works now: there is such a row, it is this person's (as the gate names them
   * in the token), nobody revoked it, it has not ended, and its person's last check with a provider still counts
   * (the admins' re-check). Asked on every request of an agent, of the database.
   */
  async good(agent: { p: string; sub: string; g: string; x?: string }, now = Date.now()): Promise<Grant | null> {
    const [row] = await this.sql.all<Row & Checked>(`SELECT *, ${CHECK} FROM agent_grants WHERE id = ?1 AND ${LIVE}`, agent.g, now);
    // A scope that this code does not know (a row of other code) gives nothing: never a wider scope in its place.
    if (!row || row.provider != agent.p || row.subject != agent.sub || !SCOPES.includes(row.scope as Scope)) return null;
    if (!this.dir.recheck.counts(await this.renewed(row.login, row, now), row.recheck, now)) return null;
    // One exchange of its code only (see the top). The grant's first token says which: in one statement, so that of
    // two first tokens at once only one does.
    const x = agent.x ?? null;
    const [first] =
      row.exchange == null && x != null
        ? await this.sql.all<{ exchange: string }>(
            "UPDATE agent_grants SET exchange = COALESCE(exchange, ?2) WHERE id = ?1 RETURNING exchange",
            row.id,
            x
          )
        : [row];
    if (first.exchange != x) {
      await this.revoke(row.login, row.id, CODE_USED_TWICE, now);
      return null;
    }
    if (row.last_used == null || now - Number(row.last_used) > TOUCH_MS) {
      await this.sql.run("UPDATE agent_grants SET last_used = ?2 WHERE id = ?1", row.id, now).catch(() => {});
      row.last_used = now;
    }
    return fromRow(row);
  }

  /**
   * Resolves (or on first call, auto-creates with safe default scope `documents`) a grant for a Cloudflare Access
   * Managed OAuth client (`oauth_client_id`). Access's consent screen is the single approval: a revoked client_id is
   * never auto-recreated and returns null immediately; a naturally expired, unrevoked client_id renews in place capped
   * at `maxDays()` (so natural expiry never permanently locks out that client_id).
   */
  async forAccessClient(
    agent: { p: string; sub: string; c: string },
    login: string,
    label: string | null | undefined,
    now = Date.now()
  ): Promise<Grant | null> {
    const acct = login.toLowerCase();
    const clientId = agent.c.trim().slice(0, 200);
    if (!clientId) return null;
    const find = () =>
      this.sql.all<Row>(
        "SELECT * FROM agent_grants WHERE provider = ?1 AND subject = ?2 AND oauth_client_id = ?3 ORDER BY created DESC, rowid DESC LIMIT 1",
        agent.p,
        agent.sub,
        clientId
      );
    let [row] = await find();
    if (!row) {
      const id = randomString(16, ALPHABET);
      const cleanLabel = clip(label);
      const expires = now + (await this.maxDays()) * 86_400_000;
      const inserted = await this.sql.all<{ id: string }>(
        "INSERT INTO agent_grants (id, login, provider, subject, label, scope, doc_id, expires, created, last_used, oauth_client_id) VALUES (?1, ?2, ?3, ?4, ?5, 'documents', NULL, ?6, ?7, ?7, ?8) ON CONFLICT(provider, subject, oauth_client_id) WHERE oauth_client_id IS NOT NULL DO NOTHING RETURNING id",
        id,
        acct,
        agent.p,
        agent.sub,
        cleanLabel,
        expires,
        now,
        clientId
      );
      if (inserted.length) {
        await this.changed(acct, id);
        return { id, login: acct, label: cleanLabel, scope: "documents", docId: null, expires, created: now, lastUsed: now };
      }
      [row] = await find();
    }
    if (!row || row.revoked != null || row.login != acct || !SCOPES.includes(row.scope as Scope)) return null;
    if (Number(row.expires) <= now) {
      const expires = now + (await this.maxDays()) * 86_400_000;
      const renewed = await this.sql.all<Row>(
        "UPDATE agent_grants SET expires = ?2, last_used = ?3 WHERE id = ?1 AND revoked IS NULL AND expires <= ?3 RETURNING *",
        row.id,
        expires,
        now
      );
      if (renewed.length) {
        row = renewed[0];
        await this.changed(acct, row.id);
      } else {
        [row] = await find();
        if (!row || row.revoked != null || Number(row.expires) <= now || row.login != acct || !SCOPES.includes(row.scope as Scope))
          return null;
      }
    } else if (row.last_used == null || now - Number(row.last_used) > TOUCH_MS) {
      await this.sql.run("UPDATE agent_grants SET last_used = ?2 WHERE id = ?1", row.id, now).catch(() => {});
      row.last_used = now;
    }
    return fromRow(row);
  }

  /**
   * Changes a live grant's scope between `documents` and `admin`. Only the grant's person in their browser (`makerOf`,
   * never an agent) may change it, and `admin` requires admin power.
   */
  async setScope(who: Maker, id: string, scope: "documents" | "admin", now = Date.now()): Promise<Grant | null> {
    if (who.via) throw new ScopeError({ message: NOT_FOR_AGENTS });
    if (scope != "documents" && scope != "admin") throw new ScopeError({ message: `"${scope}" isn't a scope: documents or admin.` });
    if (scope == "admin" && !(await this.dir.users.isAdmin(who.login)))
      throw new ScopeError({ message: "Only an admin can give an agent admin power." });
    const login = who.login.toLowerCase();
    const [row] = await this.sql.all<Row>(`SELECT * FROM agent_grants WHERE id = ?1 AND login = ?3 AND ${LIVE}`, id, now, login);
    if (!row) return null;
    if (row.scope == "document") throw new ScopeError({ message: "A one-document token can't be widened." });
    if (row.scope == scope) return fromRow(row);
    await this.sql.batch([
      ["UPDATE agent_grants SET scope = ?2 WHERE id = ?1", id, scope],
      changeLogEntry(now, login, null, [
        { key: "token", from: row.scope, to: scope, token: { id, label: row.label, event: "scope", of: login } },
      ]),
    ]);
    await this.changed(login, id);
    await this.dir.users.pagesChanged([]);
    return fromRow({ ...row, scope });
  }

  /**
   * Someone's grants that still work, newest first: `limit` of them after the first `offset`, and how many there are in
   * all. One that ended or was revoked works no more, and isn't listed.
   */
  async list(login: string, limit: number, offset = 0, now = Date.now()): Promise<{ grants: Grant[]; total: number }> {
    const mine = `login = ?1 AND ${LIVE}`;
    const [rows, [count]] = await Promise.all([
      this.sql.all<Row>(
        `SELECT * FROM agent_grants WHERE ${mine} ORDER BY created DESC, rowid DESC LIMIT ?3 OFFSET ?4`,
        login.toLowerCase(),
        now,
        limit,
        offset
      ),
      this.sql.all<{ n: number }>(`SELECT COUNT(*) AS n FROM agent_grants WHERE ${mine}`, login.toLowerCase(), now),
    ]);
    return { grants: rows.map(fromRow), total: Number(count?.n ?? 0) };
  }

  /**
   * Revokes one of `login`'s grants: its agent's next request is refused. `via`: how they did it, when not in person:
   * the changelog (/admin/changes) records it under them, with that.
   */
  async revoke(login: string, id: string, via?: string | null, now = Date.now(), grantId?: string | null): Promise<boolean> {
    login = login.toLowerCase();
    const [row] = await this.sql.all<{ label: string }>(
      `SELECT label FROM agent_grants WHERE id = ?1 AND login = ?3 AND ${LIVE}`,
      id,
      now,
      login
    );
    if (!row) return false;
    await this.sql.batch([
      ["UPDATE agent_grants SET revoked = ?2 WHERE id = ?1", id, now],
      changeLogEntry(
        now,
        login,
        via,
        [{ key: "token", from: null, to: null, token: { id, label: row.label, event: "revoked", of: login } }],
        grantId
      ),
    ]);
    await this.changed(login, id);
    // The changelog's new line, on the open admin pages.
    await this.dir.users.pagesChanged([]);
    // Evict live bridge and document room WebSockets bound to this grant right away.
    await this.onRevoked?.(login, id).catch(() => {});
    return true;
  }

  // ---------------------------------------------------------------- single-use OAuth handoffs (oauth_handoffs)

  /** Returns the prior outcome if this OAuth authorization request was already approved or denied. */
  async handoffOutcome(challenge: string, redirectUri: string, state: string, now = Date.now()): Promise<"approved" | "denied" | null> {
    if (!challenge || !redirectUri) return null;
    const hash = await sha256Url(JSON.stringify([challenge, redirectUri, state]));
    const [row] = await this.sql.all<{ outcome: string }>(
      "SELECT outcome FROM oauth_handoffs WHERE handoff_hash = ?1 AND expires > ?2",
      hash,
      now
    );
    return row?.outcome == "approved" || row?.outcome == "denied" ? row.outcome : null;
  }

  /** Atomically claims a single-use OAuth handoff. Returns `{ claimed: false, outcome }` if already handled. */
  async claimHandoff(
    challenge: string,
    redirectUri: string,
    state: string,
    outcome: "approved" | "denied",
    now = Date.now()
  ): Promise<{ claimed: true } | { claimed: false; outcome: "approved" | "denied" }> {
    if (!challenge || !redirectUri) return { claimed: false, outcome: "denied" };
    const hash = await sha256Url(JSON.stringify([challenge, redirectUri, state]));
    await this.sql.run("DELETE FROM oauth_handoffs WHERE expires <= ?1", now);
    const inserted = await this.sql.all<{ outcome: string }>(
      "INSERT INTO oauth_handoffs (handoff_hash, outcome, expires, created) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(handoff_hash) DO NOTHING RETURNING outcome",
      hash,
      outcome,
      now + HANDOFF_TTL_MS,
      now
    );
    if (inserted.length) return { claimed: true };
    const prev = await this.handoffOutcome(challenge, redirectUri, state, now);
    return { claimed: false, outcome: prev ?? outcome };
  }
}
