// What a document's object (worker/objects/document.ts) does for a tab's socket, apart from the socket: the tab it
// makes of the app's request (tabFrom), and the checks its room makes of an open tab, on the server's own grants and
// directory: an agent's grant still lives; a person may still come in. The room closes a tab that fails one, and its
// page loads again. And when an agent's grant ends now (grantEnds), for a tab that is past the end it opened with.
// Trap: they are made here, not in the document object, because no test can build that object.

import { DOC_HEADERS } from "../../contracts/http/document.ts";
import { askerFrom, endsFrom, personOf, viaOf } from "../../document/model/access.ts";
import type { Sockets, Tab, TabSocket } from "../../document/room/participants.ts";
import type { Directory } from "../../server/directory/index.ts";
import type { Grants } from "../../server/identity/index.ts";
import type { Refusals, RoomSocketQueue, RoomSocketQueueDeps } from "./room-socket-queue.ts";

/** A socket as a Durable Object keeps it: what it is goes in its attachment, which lasts while the object sleeps. */
export interface AttachedSocket extends TabSocket {
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

/**
 * The room's sockets of a document's object: what each is (its attachment), and before the room sends one new content,
 * the queue's check of its person (`sending`: a tab whose person was removed gets nothing more; ends.ts, say).
 */
export const tabSockets = <S extends AttachedSocket>(all: () => S[], queue: Pick<RoomSocketQueue<S>, "sending">): Sockets<S> => ({
  all,
  tabOf: (ws) => (ws.deserializeAttachment() as Tab | null) ?? null,
  keep: (ws, tab) => ws.serializeAttachment(tab),
  sending: (ws) => queue.sending(ws, ws.deserializeAttachment() as Tab | null),
});

/**
 * The tab of a request for the room's socket, as the app sent it on (server/documents/routes.ts, forwarded) and the
 * document allowed it (x-erga-access): who it is, what it may, and when its sign-in or token ends.
 */
export function tabFrom(request: Request): Tab {
  const ask = new URL(request.url).searchParams;
  const watch = ask.get("watch") == "view";
  const shell = !watch && ask.get("shell") == "1";
  const relay = shell && ask.get("relay") == "1";
  const via = viaOf(request.headers.get(DOC_HEADERS.via));
  const grant = request.headers.get(DOC_HEADERS.grant) || undefined;
  const ends = endsFrom(request.headers);
  const who = askerFrom(request.headers);
  return {
    id: crypto.randomUUID(),
    readOnly: request.headers.get(DOC_HEADERS.access) != "edit",
    epoch: shell && !relay ? null : ask.get("epoch") || null,
    person: personOf(request.headers),
    ...(via ? { via } : {}),
    ...(grant ? { grant } : {}),
    ...(ends != null ? { ends } : {}),
    events: ask.get("events") == "1" || watch || shell,
    // Whom it's for, as the app said: when the permissions change, whether they may still (Participants.permissionsChanged).
    ...(who ? { who } : {}),
    // A viewer's page (?watch=view, client/viewer/live.ts): it hears what it shows change, never joins the room,
    // and opens no closed document (Participants.watch).
    ...(watch ? { watch: true } : {}),
    // The editor's shell (?shell=1, client/shell/shell-room.ts): hears hello, events and JSON presence only, never joins Yjs sync
    // unless ?relay=1 (parent-fetch: carries Yjs sync and awareness over the shell's socket).
    ...(shell ? { shell: true } : {}),
    ...(relay ? { relay: true } : {}),
    // It asked to hear when the comments change, and the document says its person may comment: a viewer hears nothing.
    ...(ask.get("comments") == "1" && request.headers.get(DOC_HEADERS.comments) == "1" ? { comments: true } : {}),
  };
}

export const grantEnds =
  (grants: () => Pick<Grants, "ends">) =>
  (login: string, grant: string): Promise<number | null> =>
    grants().ends(login, grant);

export const roomChecks = (
  grants: () => Pick<Grants, "live">,
  directory: () => Pick<Directory, "users">
): Pick<RoomSocketQueueDeps, "grantLive" | "userAllowed"> => ({
  grantLive: (who, grant, now) => grants().live(who, grant, now),
  userAllowed: (who) => directory().users.allowed(who),
});

/**
 * Whether the room refuses a request the app let in (DocumentObject.fetch: a socket or a file): it names someone the room
 * refused, who is still refused when asked now (RoomSocketQueue.admits). A request the app checked as a public
 * document's names nobody for the document to check.
 */
export async function refusedRequest(queue: Pick<RoomSocketQueue<object>, "admits">, headers: Headers): Promise<boolean> {
  if (headers.has(DOC_HEADERS.checked)) return false;
  const asker = askerFrom(headers);
  return !!asker && !(await queue.admits(asker.login, headers.get(DOC_HEADERS.grant) || undefined));
}

/** Whether the room refuses a view of the document to `who` (DocumentObject.view), as refusedRequest. */
export const refusedViewer = async (queue: Pick<RoomSocketQueue<object>, "admits">, who: { login: string } | null): Promise<boolean> =>
  !!who && !(await queue.admits(who.login));

/**
 * The refusals in the object's SQLite: a table of its own, made by the first refusal. Trap: the object's storage may go
 * (a deleted document's), taking the table with it; reads find none then, and nothing else makes it again.
 */
export function sqlRefusals(exec: <T>(query: string, ...params: (string | number)[]) => T[]): Refusals {
  const read = <T>(query: string, ...params: (string | number)[]): T[] => {
    try {
      return exec<T>(query, ...params);
    } catch {
      return [];
    }
  };
  return {
    all: () => read<{ key: string; at: number }>("SELECT key, at FROM room_refused").map((r) => [r.key, r.at]),
    put: (key, at) => {
      exec("CREATE TABLE IF NOT EXISTS room_refused (key TEXT PRIMARY KEY, at INTEGER NOT NULL)");
      exec("INSERT OR REPLACE INTO room_refused (key, at) VALUES (?, ?)", key, at);
    },
    drop: (key) => void read("DELETE FROM room_refused WHERE key = ?", key),
  };
}
