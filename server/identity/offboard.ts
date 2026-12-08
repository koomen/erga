// General admin offboarding (POST /api/admin/offboard, set_user action "offboard", and future SCIM wrappers):
// resolves a person by login or email, clears their own role/access (keeping normal removal semantics with no
// overriding disabled flag), ends all browser sessions, revokes all agent grants & refresh tokens, removes any
// waiting invites for them, and closes all live room & bridge sockets at once.

import { type Actor, type Directory, NotAllowed, NotFound } from "../directory/index.ts";
import type { Grants } from "./grants.ts";

export interface OffboardTarget {
  readonly login?: string;
  readonly email?: string;
}

export interface OffboardResult {
  readonly login: string | null;
  readonly sessionsEnded: boolean;
  readonly grantsRevoked: number;
  readonly waitingRemoved: number;
}

/**
 * Offboards a user by `login` or `email` (case-insensitive). Admins only (checked before resolving target so
 * non-admins learn nothing about who exists). Bootstrap admin and last admin cannot be offboarded.
 */
export async function offboardUser(
  targetEnv: { readonly directory: Directory; readonly grants?: Grants },
  by: Actor,
  target: OffboardTarget,
  now = Date.now()
): Promise<OffboardResult> {
  const dir = targetEnv.directory;
  await dir.users.mustAdmin(by);
  const rawLogin = target.login?.trim().toLowerCase() || undefined;
  const rawEmail = target.email?.trim().toLowerCase() || undefined;
  if (!rawLogin && !rawEmail) throw new NotAllowed({ message: "Give a login or an email to offboard." });

  const { login, waitingIds } = await dir.resolveTarget({ login: rawLogin, email: rawEmail });
  if (!login && !waitingIds.length) {
    throw new NotFound({ message: `There's no user matching ${rawLogin ?? rawEmail}.` });
  }

  let grantsRevoked = 0;
  let sessionsEnded = false;
  if (login) {
    await dir.users.offboard(by, login, now);
    sessionsEnded = true;
    if (targetEnv.grants) grantsRevoked = await targetEnv.grants.revokeAll(login, by, now);
  }
  let waitingRemoved = 0;
  for (const id of waitingIds) {
    await dir.people.remove(by, id).catch(() => {});
    waitingRemoved++;
  }
  return { login, sessionsEnded, grantsRevoked, waitingRemoved };
}
