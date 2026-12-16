// Files that arrive whole: an upload (from the server's API), a PUT of one
// file (the editor's drop of a file, an HTTP client) and an agent's write of
// bytes. Each file's kind is decided as it arrives (D5): text goes into the
// room, anything else is a blob. The Document owns one Uploads.
//
// An agent's file on its own disk comes in two steps (waits.ts): its write names the bytes' sha-256 and size, and
// waits; a PUT /api/blobs/<sha-256> brings the bytes, with no session.
//
// Trap: that PUT is open to anyone. It must answer before it reads a byte unless a write waits for exactly that hash
// and Content-Length, read no more than the wait's size, and keep nothing but bytes of that hash.

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpServerResponse } from "effect/http";
import { accessOf, personOf, viaOf, type Asker, type Role } from "../model/access.ts";
import type { Act } from "../../shared/attribution.ts";
import { sha256Hex } from "../../shared/bytes.ts";
import { isBlobRef, storeBlob, type BlobRef } from "../store/blobs.ts";
import { isTextFile, isTextPath, TEXT_MAX } from "../model/content.ts";
import type { DroppedChange } from "../model/merge.ts";
import type { DocumentDeps, DocumentInfo, FileData } from "../life/document.ts";
import type { Opened } from "../room/open.ts";
import { cleanRel, parentsOf } from "../model/pages.ts";
import { type Participant } from "../room/room.ts";
import { io, NoSuchDocument, type StoreError } from "../store/storage.ts";
import { KEYS } from "../store/storage.ts";
import type { UploadsMessage } from "../../contracts/room/socket.ts";
import { checkFile, isCheckablePath, type SyntaxProblem } from "../../shared/syntax-check.ts";
import { NO_WAIT, pendingOf, step, waitingFor, type Wait, type WaitEvent, type Waits, type Writer } from "./waits.ts";

const { file: FILE, ref: REF, wait: WAIT } = KEYS;

/** One syntax problem found on save of a file in `write` or `PUT /api/files/*`. */
export interface FileSyntaxProblem extends Omit<SyntaxProblem, "key"> {
  path: string;
}

/** One change from an uploaded/pushed text file that rebase() left unapplied so HTML tags stay intact. */
export interface FileUnappliedChange extends DroppedChange {
  path: string;
}

/** What an upload did with each file. */
export interface Written {
  written: string[];
  removed: string[];
  /** `limit`: the admin's setting that refused it, and its value now (the editor offers to raise it). */
  refused: { path: string; why: string; limit?: Limit }[];
  /** Files whose write waits for its bytes (waits.ts), when there are some. */
  waiting?: string[];
  /** Syntax problems found in saved .js/.mjs/.html/.css files (non-blocking). */
  problems?: FileSyntaxProblem[];
  /** True when at least one file had hunks left unapplied by rebase(). */
  partial?: true;
  /** Hunks not applied because another changed the same place at the same time (merge.ts, rebaseWithDrops). */
  unapplied?: FileUnappliedChange[];
}

/** A limit an admin sets, which a file passed: the setting and its value. */
export interface Limit {
  setting: "max_file_mb" | "max_project_gb";
  value: number;
  /** max_project_gb: the bytes the project's files have now. */
  used?: number;
}

/** What keeps the waits: the document's storage. */
type WaitStore = DocumentDeps["storage"];
/** The writes that wait for their bytes, by path (waits.ts). */
async function waitsIn(storage: WaitStore): Promise<Waits> {
  const kept = await storage.list<Wait>({ prefix: WAIT });
  const out: Record<string, Wait> = Object.create(null);
  for (const [k, w] of kept) out[k.slice(WAIT.length)] = w;
  return out;
}
/** The waits' owner: takes an event, keeps the waits after it, and answers the files to put. */
export async function stepWaits(storage: WaitStore, event: WaitEvent): Promise<[string, Wait][]> {
  const had = await waitsIn(storage);
  const { waits, put } = step(had, event);
  const gone = Object.keys(had).filter((p) => !Object.hasOwn(waits, p));
  if (gone.length) await storage.delete(gone.map((p) => WAIT + p));
  const changed = Object.entries(waits).filter(([p, w]) => had[p] !== w);
  if (changed.length) {
    const entries: Record<string, Wait> = Object.create(null);
    for (const [p, w] of changed) entries[WAIT + p] = w;
    await storage.put(entries);
  }
  return put;
}
/** Takes back the write that waits at `path` (a cancel: the tree's delete, host.ts): whether one waited there. */
export async function unwait(storage: WaitStore, path: string): Promise<boolean> {
  if (!Object.hasOwn(await waitsIn(storage), path)) return false;
  await stepWaits(storage, { on: "remove", path, now: Date.now() });
  return true;
}
/** The bytes that came so far of each file on its way, by hash: this server's memory only (a PUT that runs). */
const got = new Map<string, number>();
/** What an open tab hears of the files on their way (a tab that joins hears it first: open.ts). */
export const uploadsNow = async (storage: WaitStore): Promise<UploadsMessage> =>
  pendingOf(await waitsIn(storage), Date.now(), (hash) => got.get(hash));

/** A file that PUT /api/files refused: the status, and what to do about it. */
class UploadRefused extends Schema.TaggedError<UploadRefused>()("UploadRefused", { status: Schema.Int, error: Schema.String }) {}

/** A JSON answer that no cache keeps. */
const answer = (body: unknown, status: number) =>
  HttpServerResponse.toWeb(HttpServerResponse.jsonUnsafe(body, { status, headers: { "Cache-Control": "no-store" } }));

/** A file over this many bytes, uploaded without its hash, is refused (its bytes would be held in memory to hash them). */
const BUFFER_MAX = 25 * 1_000_000;
const MB = 1_000_000,
  GB = 1_000_000_000;
const megabytes = (n: number) => (n >= GB ? `${(n / GB).toFixed(2)} GB` : `${(n / MB).toFixed(n < 10 * MB ? 1 : 0)} MB`);
/** Bytes as UTF-8 text; throws if they aren't. */
const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);

/** A body's bytes, if it has exactly `size` of them: it reads no more than that. */
export async function exactly(
  body: ReadableStream<Uint8Array> | null,
  size: number,
  count?: (n: number) => void
): Promise<Uint8Array | null> {
  const out = new Uint8Array(size);
  let n = 0;
  const reader = body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    if (n + part.value.length > size) {
      void reader!.cancel().catch(() => {});
      return null;
    }
    out.set(part.value, n);
    n += part.value.length;
    count?.(n);
  }
  return n == size ? out : null;
}

/** A body as it is, which says how many bytes passed, as they pass. */
function counted(body: ReadableStream<Uint8Array>, count: (n: number) => void): ReadableStream<Uint8Array> {
  let n = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(part, to) {
        count((n += part.length));
        to.enqueue(part);
      },
    })
  );
}

/** PUT /api/files/<path>: one file, from a person or an HTTP client (Uploads.upload). */
export const isUpload = (request: Request) => request.method == "PUT" && new URL(request.url).pathname.startsWith("/api/files/");

/**
 * PUT /api/blobs/<sha-256>: the bytes of a file that a write waits for (Uploads.arrive), from anyone: the wait
 * decides what they do, so the document takes them before it asks who sends them.
 */
export const isArrival = (request: Request) =>
  request.method == "PUT" && /^\/api\/blobs\/[0-9a-f]{64}$/.test(new URL(request.url).pathname);

/** What the uploads need of their document. */
export interface UploadsHost {
  deps: DocumentDeps;
  /** The document, opened if it isn't (null if there's no such document). */
  room(): Promise<Opened | null>;
  info(): Promise<DocumentInfo | null>;
  /** Runs `work` with the document held open. */
  hold<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  /** A file changed: the document has been edited. */
  touch(): Promise<void>;
  /** What `who` may do with the document now, as a role. */
  roleOf(who: Asker): Promise<Role | null>;
  /** Tells every open tab. */
  tell(msg: unknown): void;
}

export class Uploads {
  constructor(private host: UploadsHost) {}

  /**
   * Files arriving whole (an upload, from the server's API): each written and
   * taken into the room as an edit "on disk", so open tabs see it at once.
   * What the room holds is written first, so a file replaces the text as it
   * is now (only edits made while it arrives merge with it). Text files go through the room's
   * push; others (images) are stored and the room told. `remove` deletes
   * files. Says what it did with each. `by`: who the edits are by (a user, and how they act when not in person: the
   * caller checked that they may edit); none: nobody named ("files uploaded"). `writer`: who wrote, when their write may wait
   * for a file's bytes (a blob's ref with a size, whose bytes Erga doesn't keep: waits.ts). `from`: the text that a
   * file was made from (the room's, as the server read it): the file changes that text, and what others typed since stays.
   */
  write(
    files: Record<string, FileData>,
    remove: string[],
    by?: Act | Participant,
    writer?: Writer,
    from?: Record<string, string> | "seen"
  ): Effect.Effect<Written, StoreError | NoSuchDocument> {
    const self = this;
    return this.host.hold(
      Effect.gen(function* () {
        const opened = yield* io(() => self.host.room());
        if (!opened) return yield* new NoSuchDocument({ message: "There's no such document." });
        const who = !by ? null : "author" in by ? by : opened.participants.of({ id: by.login, name: by.login }, by.via, true, by.grant);
        return yield* io(() => self.writeNow(opened, files, remove, who, writer, from));
      })
    );
  }

  private async writeNow(
    opened: Opened,
    files: Record<string, FileData>,
    remove: string[],
    by: Participant | null,
    writer?: Writer,
    from?: Record<string, string> | "seen"
  ): Promise<Written> {
    const info = (await this.host.info())!;
    const out: Written = { written: [], removed: [], refused: [] };
    const problems: FileSyntaxProblem[] = [];
    const unapplied: FileUnappliedChange[] = [];
    const waiting: Record<string, { hash: string; size: number }> = {};
    // Edits not yet written land first, so an uploaded file replaces what's there now rather than merging with it.
    await Effect.runPromise(opened.room.flush);
    const blobs = info.disk ? null : (this.host.deps.blobs ?? null);
    for (const [path, data] of Object.entries(files)) {
      if (info.disk?.only && path != info.index) {
        out.refused.push({ path, why: `this document is the single file ${info.index}` });
        continue;
      }
      // Its kind, decided as it arrives (D5): text if it's a text file's name, UTF-8 and at most TEXT_MAX bytes; else a blob.
      let text: string | null = null;
      if (typeof data == "string") text = data;
      else if (isTextPath(path) && data instanceof Uint8Array && (!blobs || data.length <= TEXT_MAX)) {
        try {
          text = utf8(data);
        } catch {
          if (!blobs) {
            out.refused.push({ path, why: "not UTF-8 text" });
            continue;
          }
        }
      }
      // A file by its ref: one whose bytes Erga keeps (a text, if they are one: D5); or a file on its writer's own disk
      // (an agent's, a person's drop), whose write waits for the bytes (waits.ts). A document with no blob store (one on
      // disk) keeps none, so each such write waits: its bytes say, as they arrive, whether they are a text it takes.
      let kept: { size: number } | null = null;
      if (typeof data != "string" && !(data instanceof Uint8Array)) {
        if (!isBlobRef(data)) {
          out.refused.push({ path, why: "Invalid file reference: give its size in whole bytes and a SHA-256 hash." });
          continue;
        }
        kept = blobs ? await blobs.head(data.hash) : null;
        if (!kept) {
          const none = `Erga keeps no file with the sha-256 ${data.hash}`;
          const size = data.size > 0;
          const check = writer && size ? await this.mayAdd(opened, path, data.size) : null;
          if (check?.ok) waiting[path] = { hash: data.hash, size: data.size };
          else
            out.refused.push({
              path,
              ...(check && !check.ok && check.limit ? { limit: check.limit } : {}),
              why: check
                ? check.error
                : writer
                  ? `${none}: give its size in bytes too ({"blob": "…", "size": …}), to send its bytes after`
                  : none,
            });
          continue;
        }
        if (blobs && isTextPath(path) && kept.size <= TEXT_MAX) {
          const bytes = await blobs.bytes(data.hash);
          try {
            if (bytes) text = utf8(bytes);
          } catch {
            /* not UTF-8: a blob */
          }
        }
      }
      if (text != null && isTextPath(path) && (!blobs || new TextEncoder().encode(text).length <= TEXT_MAX)) {
        // The write tool's files (`from` "seen"): an agent that has read the file changes the text that it saw, as its
        // write of one file does, so what others typed since stays (workspace.ts). Else the file takes the place of the
        // text that is there (a restored version, a copy, a person's upload).
        const made = from && from != "seen" && Object.hasOwn(from, path) ? from[path] : null;
        const ws = from == "seen" && by?.author.kind == "agent" ? opened.participants.workspace(by) : null;
        const r =
          ws && ws.seenAt(path) != null
            ? await Effect.runPromise(
                Effect.match(ws.write(path, text), {
                  onSuccess: (w) => ({ ok: true as const, unapplied: w.unapplied }),
                  onFailure: (e) => ({ ok: false as const, reason: e.message }),
                })
              )
            : await Effect.runPromise(opened.room.push(path, text, made != null ? { text: made } : "storage", null, by));
        if (r.ok) {
          out.written.push(path);
          if (r.unapplied?.length) for (const u of r.unapplied) unapplied.push({ path, ...u });
          if (isCheckablePath(path)) {
            for (const p of checkFile(path, text).slice(0, 5)) {
              problems.push({ path, line: p.line, ...(p.column != null ? { column: p.column } : {}), message: p.message, kind: p.kind });
            }
          }
        } else out.refused.push({ path, why: r.reason ?? "refused" });
        continue;
      }
      if (info.disk) {
        out.refused.push({ path, why: "a document on disk takes only text files this way" });
        continue;
      }
      if (path == info.index) {
        out.refused.push({ path, why: "it's the document's page, which is text" });
        continue;
      }
      if (blobs) {
        // A ref's size is the store's.
        const ref: BlobRef =
          isBlobRef(data) && kept
            ? { hash: data.hash, size: kept.size, at: data.at }
            : await Effect.runPromise(storeBlob(blobs, typeof data == "string" ? new TextEncoder().encode(data) : (data as Uint8Array)));
        await Effect.runPromise(opened.room.putBlob(path, ref, by));
        out.written.push(path);
        continue;
      }
      if (isBlobRef(data)) {
        out.refused.push({ path, why: "this server keeps no blobs" });
        continue;
      }
      await this.host.deps.storage.put(FILE + path, typeof data == "string" ? new TextEncoder().encode(data) : data);
      await Effect.runPromise(opened.room.fileChanged(path, by));
      out.written.push(path);
    }
    for (const path of remove) {
      if (path == info.index) {
        out.refused.push({ path, why: "it's the document's page" });
        continue;
      }
      if (info.disk) {
        out.refused.push({ path, why: "files on disk aren't deleted this way" });
        continue;
      }
      if (await Effect.runPromise(opened.room.removeOne(path, by))) out.removed.push(path);
    }
    // In the history now, with the files (an image's bytes went straight to storage).
    if (out.written.length || out.removed.length) await Promise.all([Effect.runPromise(opened.room.flush), this.host.touch()]);
    if (writer && Object.keys(waiting).length) {
      await stepWaits(this.host.deps.storage, { on: "write", files: waiting, by: writer, now: Date.now() });
      out.waiting = Object.keys(waiting);
      await this.tell();
    }
    if (problems.length) out.problems = problems;
    if (unapplied.length) {
      out.partial = true;
      out.unapplied = unapplied;
    }
    return out;
  }

  /** Every open tab hears the files on their way, as they are now. */
  private async tell(): Promise<void> {
    this.host.tell(await uploadsNow(this.host.deps.storage));
  }

  /**
   * PUT /api/blobs/<sha-256>: the bytes of a file that a write waits for (waits.ts), from anyone: an agent's shell has
   * no session. It answers 404 before it reads a byte unless a write on this server waits for that hash; the body must
   * have the wait's size, no more is read, and only bytes of that hash are kept. Then each such file is put as the
   * person who wrote it, if they may still edit, within the limits an upload has.
   */
  arrive(request: Request): Effect.Effect<Response, StoreError> {
    return this.respond(request, this.arrived(request));
  }

  private respond(request: Request, action: Effect.Effect<Record<string, unknown>, UploadRefused | StoreError>) {
    return action.pipe(
      Effect.map((done) => answer(done, 200)),
      Effect.catchTag("UploadRefused", (e) => {
        void request.body?.cancel().catch(() => {});
        return Effect.succeed(answer({ ok: false, error: e.error }, e.status));
      })
    );
  }

  private arrived(request: Request): Effect.Effect<Record<string, unknown>, UploadRefused | StoreError> {
    const self = this;
    const fail = (status: number, error: string) => Effect.fail(new UploadRefused({ status, error }));
    return io(async () => {
      const url = new URL(request.url);
      const hash = url.pathname.slice("/api/blobs/".length);
      const waiting = waitingFor(await waitsIn(self.host.deps.storage), hash, url.origin, Date.now());
      const opened = waiting.length ? await self.host.room() : null;
      if (!opened) return fail(404, NO_WAIT);
      const size = Number(request.headers.get("content-length") ?? NaN);
      const sized = waiting.filter(([, w]) => w.size == size);
      if (!sized.length)
        return fail(400, `The write named a file of ${waiting[0][1].size} bytes: send that file, with its size as Content-Length.`);
      const info = (await self.host.info())!;
      const blobs = info.disk ? null : (self.host.deps.blobs ?? null);
      // Who may still edit, and the limits: checked before a byte is read, and re-checked before committing
      // (a wait may have been added for the same hash, revoked, or collided with a folder while the body streamed).
      const checkWait = async (path: string, w: Wait) =>
        w.size != size
          ? { ok: false as const, status: 400, error: `The write named a file of ${w.size} bytes, not ${size}.` }
          : accessOf(await self.host.roleOf(w.who)) == "edit"
            ? await self.mayAdd(opened, path, size)
            : { ok: false as const, status: 403, error: `${w.who.login} can't edit this document now.` };
      const preRefused: { path: string; why: string }[] = [];
      let takers = 0;
      let status = 409;
      for (const [path, w] of sized) {
        const check = await checkWait(path, w);
        if (check.ok) takers++;
        else {
          preRefused.push({ path, why: check.error });
          status = check.status;
        }
      }
      if (!takers) return fail(status, preRefused[0].why);
      // The bytes: the wait's size of them, and only those of its hash. Small ones whole (a text may be one).
      const wrong = (why = "") => fail(400, `These aren't the bytes the write named: their sha-256 or their size differs.${why}`);
      // Each open tab hears how many came, a few times a second.
      let told = 0;
      const count = (n: number) => {
        got.set(hash, n);
        if (Date.now() - told < 200) return;
        told = Date.now();
        void self.tell();
      };
      const done = () => {
        got.delete(hash);
        return self.tell();
      };
      let bytes: Uint8Array | null = null;
      if (!blobs || size <= TEXT_MAX) {
        bytes = await exactly(request.body, size, count);
        if (!bytes || (await sha256Hex(bytes)) != hash) {
          await done();
          return wrong();
        }
      } else {
        // A big one streams to the store, which checks the bytes against the hash and the size: wrong ones store nothing.
        const there = await blobs.head(hash);
        if (there && there.size != size) return wrong();
        const stored = there
          ? null
          : await blobs.put(hash, request.body ? counted(request.body, count) : new Uint8Array(), size).then(
              () => null,
              (e) => String(e).split("\n")[0]
            );
        if (stored != null) {
          await done();
          return wrong(` (${stored})`);
        }
        if (there) void request.body?.cancel().catch(() => {});
      }
      const written: string[] = [];
      const refused: { path: string; why: string }[] = [];
      const unapplied: FileUnappliedChange[] = [];
      let failStatus = 409;
      const put = await stepWaits(self.host.deps.storage, { on: "bytes", hash, origin: url.origin, now: Date.now() });
      got.delete(hash);
      for (const [path, w] of put) {
        const check = await checkWait(path, w);
        if (!check.ok) {
          refused.push({ path, why: check.error });
          failStatus = check.status;
          continue;
        }
        const by = opened.participants.of({ id: w.who.login, name: w.name }, w.who.via, true, w.who.grant);
        if (bytes) {
          const r = await self.addBytes(opened, path, bytes, by);
          if (!r.ok) refused.push({ path, why: r.error });
          else {
            written.push(path);
            if (r.unapplied?.length) unapplied.push(...r.unapplied);
          }
        } else if (path == info.index) refused.push({ path, why: `${path} is the document's page, which is text` });
        else {
          await Effect.runPromise(opened.room.putBlob(path, { hash, size, at: Date.now() }, by));
          written.push(path);
        }
      }
      // (The files are there: now the tabs hear that they wait no more.)
      await self.tell();
      if (!written.length) return fail(refused.length ? failStatus : 409, refused[0]?.why ?? "The write waits no more.");
      return Effect.succeed({
        ok: true,
        written,
        size,
        ...(refused.length ? { refused } : {}),
        ...(unapplied.length ? { partial: true, unapplied } : {}),
      });
    }).pipe(Effect.flatten);
  }

  /**
   * PUT /api/files/<path>: one file from a person or an HTTP client (the
   * editor's drop of a file), its bytes the body, its size Content-Length. Its
   * kind is decided now (D5): a text file's name, UTF-8 and at most TEXT_MAX
   * bytes is text, merged into the room as an upload is; anything else is a
   * blob, which streams to the blob store (`x-erga-sha256`, the bytes'
   * sha-256 in hex, lets one of any size stream: without it, one over
   * BUFFER_MAX is refused). A file at the path is replaced (it stays in the
   * versions): the answer says so. Refused when the file, or the project
   * with it, would pass the limits an admin sets (max_file_mb, max_project_gb).
   */
  upload(request: Request): Effect.Effect<Response, StoreError> {
    return this.respond(request, this.uploaded(request));
  }

  private uploaded(request: Request): Effect.Effect<Record<string, unknown>, UploadRefused | StoreError> {
    const self = this;
    const fail = (status: number, error: string) => Effect.fail(new UploadRefused({ status, error }));
    return Effect.gen(function* () {
      if (request.headers.get("x-erga-access") != "edit") return yield* fail(403, "You can only view this document.");
      const path = cleanRel(new URL(request.url).pathname.slice("/api/files/".length));
      if (!path)
        return yield* fail(
          400,
          'Name the file in the address, PUT /api/files/<path>: a path inside the document, with no ".." and no part that starts with a dot.'
        );
      const opened = yield* io(() => self.host.room());
      if (!opened) return yield* fail(404, "There's no such document.");
      const length = request.headers.get("content-length");
      const size = Number(length);
      if (length == null || !Number.isSafeInteger(size) || size < 0)
        return yield* fail(411, "Send the file's size in bytes as Content-Length.");
      const check = yield* io(() => self.mayAdd(opened, path, size));
      if (!check.ok) return yield* fail(check.status, check.error);
      const info = (yield* io(() => self.host.info()))!;
      const blobs = info.disk ? null : (self.host.deps.blobs ?? null);
      const person = personOf(request.headers);
      const grant = request.headers.get("x-erga-grant");
      const by = opened.participants.of(person, viaOf(request.headers.get("x-erga-via")), true, grant);
      // Small files (and every file, without a blob store) come whole: a text may be one.
      const given = request.headers.get("x-erga-sha256")?.trim().toLowerCase() ?? "";
      if (!blobs || size <= TEXT_MAX || !/^[0-9a-f]{64}$/.test(given)) {
        if (blobs && size > BUFFER_MAX)
          return yield* fail(
            400,
            `${path} is ${megabytes(size)}: send its sha-256 (hex) as x-erga-sha256, so a file over ${BUFFER_MAX / MB} MB can stream.`
          );
        const bytes = new Uint8Array(
          yield* Effect.tryPromise({
            try: () => request.arrayBuffer(),
            catch: () => new UploadRefused({ status: 400, error: "Could not read the uploaded file." }),
          })
        );
        if (bytes.length != size) return yield* fail(400, `The body had ${bytes.length} bytes, not the ${size} of its Content-Length.`);
        const r = yield* io(() => self.addBytes(opened, path, bytes, by));
        if (!r.ok) return yield* fail(r.status, r.error);
        return {
          ok: true,
          path,
          kind: r.kind,
          size,
          ...(r.hash ? { hash: r.hash } : {}),
          replaced: check.replaced,
          ...(r.problems?.length ? { problems: r.problems } : {}),
          ...(r.unapplied?.length ? { partial: true, unapplied: r.unapplied } : {}),
        };
      }
      if (path == info.index)
        return yield* fail(409, `${path} is the document's page, which is text: it can't be replaced by a file that isn't.`);
      // A big blob streams to the store, which checks the bytes against the hash: a wrong one stores nothing.
      const there = yield* io(() => blobs.head(given));
      if (there) {
        if (there.size != size)
          return yield* fail(
            400,
            `${path} wasn't stored: its Content-Length (${size}) differs from the file of sha-256 ${given} (${there.size} bytes).`
          );
        void request.body?.cancel().catch(() => {});
      } else {
        const why = (e: unknown) =>
          new UploadRefused({
            status: 400,
            error: `${path} wasn't stored: ${e instanceof Error ? e.message : String(e)}. Check its x-erga-sha256 and Content-Length.`,
          });
        yield* Effect.tryPromise({ try: () => blobs.put(given, request.body ?? new Uint8Array(), size), catch: why });
      }
      const ref: BlobRef = { hash: given, size, at: yield* Clock.currentTimeMillis };
      yield* opened.room.putBlob(path, ref, by);
      return { ok: true, path, kind: "file", size, hash: ref.hash, replaced: check.replaced };
    });
  }

  /**
   * Whether a file of `size` bytes may be added at `path`: not over a
   * folder, not inside a file, and within the limits an admin sets (one
   * file, and the project with it); whether it replaces a file there.
   */
  private async mayAdd(
    opened: Opened,
    path: string,
    size: number
  ): Promise<{ ok: true; replaced: boolean } | { ok: false; status: number; error: string; limit?: Limit }> {
    const config = this.host.deps.directory.config;
    const maxMb = (await config.get("max_file_mb")) as number;
    if (size > maxMb * MB)
      return {
        ok: false,
        status: 413,
        limit: { setting: "max_file_mb", value: maxMb },
        error: `${path} is ${megabytes(size)}: a file can have at most ${maxMb} MB here (an admin sets it: max_file_mb).`,
      };
    const room = opened.room;
    const at = room.exists(path);
    if (at == "folder") return { ok: false, status: 409, error: `There's a folder at ${path}: a file can't take its place.` };
    const inFile = parentsOf(path).find((d) => room.exists(d) == "file");
    if (inFile) return { ok: false, status: 409, error: `${inFile} is a file, so nothing can go inside it.` };
    const maxGb = (await config.get("max_project_gb")) as number;
    const used = (await this.bytesUsed(opened)) - (at == "file" ? await this.sizeOf(opened, path) : 0);
    if (used + size > maxGb * GB)
      return {
        ok: false,
        status: 413,
        limit: { setting: "max_project_gb", value: maxGb, used },
        error: `The files here have ${megabytes(used)} together: with ${path} (${megabytes(size)}) they'd pass the ${maxGb} GB a document can have (an admin sets it: max_project_gb).`,
      };
    return { ok: true, replaced: at == "file" };
  }

  /**
   * A file's bytes, arriving whole (an upload, an agent's write of bytes), as
   * `by`: its kind decided now (D5), text merged into the room as an upload
   * is, anything else a blob.
   */
  private async addBytes(
    opened: Opened,
    path: string,
    bytes: Uint8Array,
    by: Participant
  ): Promise<
    | { ok: true; kind: "text" | "file"; hash?: string; problems?: FileSyntaxProblem[]; unapplied?: FileUnappliedChange[] }
    | { ok: false; status: number; error: string }
  > {
    const info = (await this.host.info())!;
    const blobs = info.disk ? null : (this.host.deps.blobs ?? null);
    let text: string | null = null;
    if (isTextPath(path) && bytes.length <= TEXT_MAX) {
      try {
        text = utf8(bytes);
      } catch {
        /* not UTF-8: a blob */
      }
    }
    if (text != null || !blobs) {
      const r = await Effect.runPromise(this.write({ [path]: text ?? bytes }, [], by));
      if (r.refused.length) return { ok: false, status: 409, error: `Couldn't add ${path}: ${r.refused[0].why}.` };
      return {
        ok: true,
        kind: text != null ? "text" : "file",
        ...(r.problems?.length ? { problems: r.problems } : {}),
        ...(r.unapplied?.length ? { unapplied: r.unapplied } : {}),
      };
    }
    if (path == info.index)
      return { ok: false, status: 409, error: `${path} is the document's page, which is text: it can't be replaced by a file that isn't.` };
    const ref = await Effect.runPromise(storeBlob(blobs, bytes));
    await Effect.runPromise(opened.room.putBlob(path, ref, by));
    return { ok: true, kind: "file", hash: ref.hash };
  }

  /** An operation's write of bytes (host.ts, putFile): as an upload, within its limits; throws why not. */
  putFile(
    path: string,
    bytes: Uint8Array,
    by: Participant
  ): Promise<{ kind: "text" | "file"; replaced: boolean; unapplied?: FileUnappliedChange[] }> {
    return Effect.runPromise(
      this.host.hold(
        io(async () => {
          const opened = await this.host.room();
          if (!opened) throw new Error("There's no such document.");
          const clean = cleanRel(path);
          if (!clean) throw new Error(`${path} isn't a path a file can have here (no "..", and no part that starts with a dot).`);
          const check = await this.mayAdd(opened, clean, bytes.length);
          if (!check.ok) throw new Error(check.error);
          const r = await this.addBytes(opened, clean, bytes, by);
          if (!r.ok) throw new Error(r.error);
          return { kind: r.kind, replaced: check.replaced, ...(r.unapplied?.length ? { unapplied: r.unapplied } : {}) };
        })
      )
    );
  }

  /** How many bytes the project's files have together: each text as it is, each blob as its ref says (one of storage's lists). */
  private async bytesUsed(opened: Opened): Promise<number> {
    let n = 0;
    // (A text the room does not hold: its file's size, read once till it changes. lazy.ts)
    for (const path of opened.room.paths())
      if (isTextFile(opened.room.doc, path)) n += (await Effect.runPromise(opened.room.texts.size(path))) ?? 0;
    for (const ref of (await this.host.deps.storage.list<BlobRef>({ prefix: REF })).values()) if (isBlobRef(ref)) n += ref.size;
    return n;
  }

  /** One file's size now (0 if it has none). */
  private async sizeOf(opened: Opened, path: string): Promise<number> {
    const text = await Effect.runPromise(opened.room.texts.now(path));
    if (text != null) return new TextEncoder().encode(text).length;
    const ref = opened.files.ref ? await Effect.runPromise(Effect.orElseSucceed(opened.files.ref(path), () => null)) : null;
    return ref?.size ?? (await this.host.deps.storage.get<Uint8Array>(FILE + path))?.length ?? 0;
  }
}
