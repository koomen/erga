// The checks a document's room makes of an open tab (worker/objects/document.ts), on the server's own grants and
// directory: an agent's grant still lives; a person may still come in, and their last check with a provider still counts
// under the admins' re-check (server/directory/recheck.ts). The room closes a tab that fails one, and its page loads again.
// Trap: they are made here, not in the document object, because no test can build that object.

import type { Directory } from "../../server/directory/index.ts";
import type { Grants } from "../../server/identity/index.ts";
import type { RoomSocketQueueDeps } from "./room-socket-queue.ts";

export const roomChecks = (
  grants: () => Pick<Grants, "live">,
  directory: () => Pick<Directory, "users" | "recheck">
): Pick<RoomSocketQueueDeps, "grantLive" | "userAllowed"> => ({
  grantLive: (who, grant, now) => grants().live(who, grant, now),
  userAllowed: async (who) => (await directory().users.allowed(who)) && (await directory().recheck.lately(who)),
});
