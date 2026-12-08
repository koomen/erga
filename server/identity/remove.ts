// Unified admin removal (POST /api/admin/remove, set_user action "remove", /admin/access Remove button, and future SCIM):
// resolves a person by login, email, or waiting person id, takes away their own role/access, ends all existing browser
// sessions at once, revokes all agent grants and refresh tokens, removes any waiting invites, and closes all live room
// and bridge sockets. If a domain or Anyone rule still admits them, they may sign in again fresh with no agents connected.

import { type Actor, type Directory, NotAllowed, NotFound } from "../directory/index.ts";
import type { Grants } from "./grants.ts";

export interface RemoveTarget {
  readonly login?: string;
  readonly email?: string;
  readonly person?: number;
}

export interface RemoveResult {
  readonly login: string | null;
  readonly sessionsEnded: boolean;
  readonly grantsRevoked: number;
  readonly waitingRemoved: number;
}

/**
 * Removes a user by `login`, `email` (case-insensitive), or waiting invite `person` id. Admins only (checked before
 * resolving target so non-admins learn nothing about who exists). Bootstrap admin and last admin cannot be removed.
 */
export async function removeUser(
  targetEnv: { readonly directory: Directory; readonly grants?: Grants },
  by: Actor,
  target: RemoveTarget,
  now = Date.now()
): Promise<RemoveResult> {
  const dir = targetEnv.directory;
  await dir.users.mustAdmin(by);
  if (target.person != null) {
    await dir.people.remove(by, target.person);
    return { login: null, sessionsEnded: false, grantsRevoked: 0, waitingRemoved: 1 };
  }
  const rawLogin = target.login?.trim().toLowerCase() || undefined;
  const rawEmail = target.email?.trim().toLowerCase() || undefined;
  if (!rawLogin && !rawEmail) throw new NotAllowed({ message: "Give a login or an email to remove." });

  const { login, waitingIds } = await dir.resolveTarget({ login: rawLogin, email: rawEmail });
  if (!login && !waitingIds.length) {
    throw new NotFound({ message: `There's no user matching ${rawLogin ?? rawEmail}.` });
  }

  let grantsRevoked = 0;
  let sessionsEnded = false;
  if (login) {
    await dir.users.remove(by, login, now);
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
