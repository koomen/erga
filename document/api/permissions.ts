// The document's copy of its permissions, and the requests it decides with them. The directory (server/directory/)
// decides who may do what, by its own rule (Directory.decide); the document keeps a copy of its permissions (the
// directory pushes every change; D1 stays the truth) and asks that rule itself, so a request asks the database
// nothing. The document's host runs one (host.ts).

import { DOC_HEADERS } from "../../contracts/http/document.ts";
import { accessOf, askerFrom, mayComment, type Asker, type PersonRole, type Role } from "../model/access.ts";
import type { Storage } from "../store/storage.ts";

/**
 * Where the copy of the permissions is kept in the document's storage.
 * Trap: a migration that deletes or changes permissions pushes nothing here, so a host would decide with its copy from
 * before (up to PERMISSIONS_FRESH_MS, and one request more). Give the copy a new name in the same commit: each host
 * then has none, and reads the database. ("perms" was its name before migration 0010 deleted the shares with everyone.)
 */
const PERMS = "permissions";

/** How long a document trusts its copy of its permissions before it reads them again (in the background): changes are pushed, so this only covers one that didn't arrive. */
const PERMISSIONS_FRESH_MS = 5 * 60_000;

/** What the document's access needs: its storage, the directory's rule and its permissions, and the document as it is. */
export interface AccessOptions {
  storage: Storage;
  directory: {
    decide(who: Asker | null, doc: { id: string; owner: string }, permissions: readonly PersonRole[]): Promise<Role | null>;
    permissions(id: string): Promise<PersonRole[]>;
  };
  /** The document (null: there's none). */
  info: () => Promise<{ id: string; owner: string } | null>;
  background: (work: Promise<unknown>) => void;
  log: (line: string) => void;
}

/** A document's access: its copy of its permissions, and the requests it decides with them. */
export class Permissions {
  /** Its permissions as the directory last said, and when (undefined: not read yet; null: none kept). */
  private perms: { list: PersonRole[]; at: number } | null | undefined = undefined;

  constructor(private o: AccessOptions) {}

  /** Storage was emptied or replaced: the copy is read again. */
  forget(): void {
    this.perms = undefined;
  }

  /**
   * A request from the app, decided here: who it's from (x-erga-who,
   * the person the app signed in) and what their permission lets them
   * do, from this document's copy of its permissions (Directory.decide, the
   * directory's own rule). It goes on with x-erga-access, and with x-erga-comments
   * for one who may comment (the room tells only their tabs when the comments
   * change); a Response refuses it. A GET or HEAD of `/doc/*` with `x-erga-checked` (a live-verified public
   * or `/_home` file read from the app server) needs no signed-in caller.
   */
  async authorize(request: Request): Promise<Request | Response> {
    const headers = new Headers(request.headers);
    headers.delete(DOC_HEADERS.access);
    headers.delete(DOC_HEADERS.comments);
    const url = new URL(request.url);
    const read = request.method == "GET" || request.method == "HEAD";
    if (headers.has(DOC_HEADERS.checked)) {
      headers.delete(DOC_HEADERS.who);
      if (!read || !url.pathname.startsWith("/doc/") || headers.get("upgrade")) return new Response("Not allowed", { status: 403 });
      return new Request(request, { headers });
    }
    const who = askerFrom(headers);
    if (!who) return new Response("Sign in first", { status: 401 });
    const info = await this.o.info();
    if (!info) return new Response("No such document", { status: 404 });
    const role = await this.roleOf(who);
    const access = accessOf(role);
    if (!access) return new Response("Not allowed", { status: 403 });
    headers.set(DOC_HEADERS.access, access);
    if (mayComment(role)) headers.set(DOC_HEADERS.comments, "1");
    return new Request(request, { headers });
  }

  /** What `who` may do with the document, as a role (null: nothing), from its copy of its permissions. */
  async roleOf(who: Asker): Promise<Role | null> {
    const info = await this.o.info();
    if (!info) return null;
    return this.o.directory.decide(who, { id: info.id, owner: info.owner }, await this.permissions(info.id));
  }

  /**
   * The document's owner as its permissions say (Directory.decide does the same): the host's own copy is the one it was
   * made with, and on a server older than /_home, the default homepage was an admin's document first.
   */
  async owner(): Promise<string | null> {
    const info = await this.o.info();
    if (!info) return null;
    return (await this.permissions(info.id)).find((p) => p.role == "owner")?.login ?? info.owner;
  }

  /** The directory says who may do what with this document now (every change is pushed here). */
  async setPermissions(list: readonly PersonRole[], at = Date.now()): Promise<void> {
    if (this.perms === undefined) this.perms = (await this.o.storage.get<{ list: PersonRole[]; at: number }>(PERMS)) ?? null;
    if (this.perms && this.perms.at > at) return;
    this.perms = { list: list.map((p) => ({ login: p.login, role: p.role })), at };
    await this.o.storage.put(PERMS, this.perms);
  }

  /**
   * Its permissions: the copy it keeps, read from the directory when it has
   * none, and again (meanwhile answering with the copy) once the copy is
   * older than PERMISSIONS_FRESH_MS, in case a change didn't reach it.
   */
  private async permissions(id: string): Promise<PersonRole[]> {
    if (this.perms === undefined) this.perms = (await this.o.storage.get<{ list: PersonRole[]; at: number }>(PERMS)) ?? null;
    const kept = this.perms;
    if (kept && Date.now() - kept.at < PERMISSIONS_FRESH_MS) return kept.list;
    const fresh = this.readPermissions(id);
    if (!kept) return fresh;
    this.o.background(fresh.catch((e) => this.o.log(`couldn't read ${id}'s permissions: ${e}`)));
    return kept.list;
  }

  /** Its permissions, read from the directory now (and kept, if there are any). */
  async readPermissions(id: string): Promise<PersonRole[]> {
    const at = Date.now();
    const list = await this.o.directory.permissions(id);
    // (None: a row not there yet, or gone. Nothing is kept, so the next request asks again.)
    if (list.length) await this.setPermissions(list, at);
    return list;
  }
}
