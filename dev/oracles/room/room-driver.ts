// Shared Schema + real/toy drivers for the live Yjs Room oracle (`room.session-sync-attribution`).

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { Schema } from "effect";
import * as Y from "yjs";
import {
  Awareness,
  Decoder,
  Encoder,
  MSG_AWARENESS,
  MSG_SYNC,
  encodeAwarenessUpdate,
  readSyncMessage,
  writeSyncStep1,
  writeUpdate,
} from "../../../contracts/room/yjs.ts";
import { authors, DocSet, roomInfo, putText, textAt } from "../../../document/model/content.ts";
import { Room, digest, type Connection, type Participant } from "../../../document/room/room.ts";
import { FileStore, StateStore } from "../../../document/store/storage.ts";
import type { Author } from "../../../shared/author.ts";
import type { OracleTarget } from "../index.ts";
import { ToyRoom, type ToyAuthor } from "./toy.ts";

const PEERS = ["ada", "bo", "dee"] as const;
type PeerId = (typeof PEERS)[number];
const TEXT_PATHS = ["index.html", "notes.md"] as const;
const PUSH_PATHS = ["index.html", "notes.md", "pic.png"] as const;
const PEER_CLIENT: Record<PeerId, number> = { ada: 101, bo: 102, dee: 103 };
const INITIAL_ROOM_FILES: Record<string, string> = { "index.html": "<p>init</p>", "notes.md": "start" };

export const RoomStepSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("connect"),
    peer: Schema.Literals(PEERS),
    readOnly: Schema.Boolean,
    epochMode: Schema.Literals(["current", "none", "stale"]),
  }),
  Schema.Struct({
    op: Schema.Literal("revoke"),
    peer: Schema.Literals(PEERS),
  }),
  Schema.Struct({
    op: Schema.Literal("tamperEpoch"),
    peer: Schema.Literals(PEERS),
    action: Schema.Literals(["overwrite", "delete"]),
  }),
  Schema.Struct({
    op: Schema.Literal("tabEdit"),
    peer: Schema.Literals(PEERS),
    path: Schema.Literals(TEXT_PATHS),
    kind: Schema.Literals(["append", "prepend"]),
    text: Schema.Literals(["A", "B", "hi", "!", "x"]),
    spoofVictim: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("awareness"),
    peer: Schema.Literals(PEERS),
    targetPeer: Schema.Literals(PEERS),
    spoofName: Schema.Boolean,
    withUser: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("serverAs"),
    peer: Schema.Literals(PEERS),
    canEdit: Schema.Boolean,
    path: Schema.Literals(TEXT_PATHS),
    text: Schema.Literals(["<p>s1</p>", "<p>s2</p>", "# doc"]),
  }),
  Schema.Struct({
    op: Schema.Literal("push"),
    path: Schema.Literals(PUSH_PATHS),
    text: Schema.Literals(["<p>p1</p>", "<p>p2</p>", "body"]),
    etagMode: Schema.Literals(["current", "stale", "none"]),
    canEdit: Schema.Boolean,
  }),
  Schema.Struct({
    op: Schema.Literal("moveSelf"),
    path: Schema.Literals(TEXT_PATHS),
    canEdit: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literal("flush") }),
  Schema.Struct({ op: Schema.Literal("leave"), peer: Schema.Literals(PEERS) }),
]);

export const RoomHistorySchema = Schema.Array(RoomStepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14));
export type RoomHistory = typeof RoomHistorySchema.Type;

const authorOfPeer = (peer: PeerId): Author => ({
  user: peer,
  name: peer[0]!.toUpperCase() + peer.slice(1),
  color: "#2f6fec",
  kind: "person",
});
const toyAuthorOfPeer = (peer: PeerId): ToyAuthor => ({
  user: peer,
  name: peer[0]!.toUpperCase() + peer.slice(1),
  kind: "person",
});
const frame = (type: number, write: (e: Encoder) => void) => {
  const e = new Encoder();
  e.writeUint(type);
  write(e);
  return e.toBytes();
};

export const realRoomTarget: OracleTarget<RoomHistory> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const storeData = new Map<string, Uint8Array>(Object.entries(INITIAL_ROOM_FILES).map(([k, v]) => [k, new TextEncoder().encode(v)]));
    const fileLayer = Layer.succeed(FileStore, {
      list: Effect.sync(() => [...storeData.keys()]),
      read: (p) => Effect.sync(() => storeData.get(p) ?? null),
      write: (p, text) => Effect.sync(() => void storeData.set(p, new TextEncoder().encode(text))),
      remove: (p) => Effect.sync(() => void storeData.delete(p)),
    });
    const scope = Effect.runSync(Scope.make());
    let clean = false;
    try {
      const room = await Effect.runPromise(
        Room.make({ writeDelay: 60_000, fileDelay: 60_000 }).pipe(
          Effect.provide(StateStore.none.pipe(Layer.provideMerge(fileLayer))),
          Scope.provide(scope)
        )
      );
      const initialEpoch = room.epoch;
      interface PeerConn {
        conn: Connection;
        doc: DocSet;
        readOnly: boolean;
        editable: boolean;
        author: Author;
      }
      const connected = new Map<PeerId, PeerConn>();
      room.tell = (msg, except) => {
        for (const p of connected.values()) if (p.conn !== except) p.conn.send(msg);
      };
      const deliverToPeer = (p: PeerConn, msg: Uint8Array) => {
        const d = new Decoder(msg);
        if (d.readUint() !== MSG_SYNC) return;
        const reply = new Encoder();
        reply.writeUint(MSG_SYNC);
        readSyncMessage(d, reply, p.doc.tree, "remote");
        if (reply.length > 1 && p.conn) p.conn.receive(reply.toBytes());
      };
      const recordAuthors = () =>
        Object.fromEntries(
          PEERS.flatMap((peer) => {
            const a = authors(room.doc.tree).get(String(PEER_CLIENT[peer]));
            return a ? [[String(PEER_CLIENT[peer]), `${a.user}:${a.kind}`]] : [];
          })
        );
      const recordAwareness = () => {
        const out: Record<string, string | null> = {};
        for (const [cid, st] of room.awareness.getStates()) {
          if (cid === room.doc.clientID) continue;
          const u = st?.user as Author | undefined;
          out[String(cid)] = u ? `${u.user}:${u.kind}` : null;
        }
        return out;
      };

      for (let i = 0; i < plan.length; i++) {
        const s = plan[i]!;
        if (s.op === "connect") {
          connected.get(s.peer)?.conn.close();
          connected.delete(s.peer);
          const author = authorOfPeer(s.peer);
          const doc = new DocSet({ clientID: PEER_CLIENT[s.peer] });
          const p: PeerConn = { conn: null as unknown as Connection, doc, readOnly: s.readOnly, editable: !s.readOnly, author };
          const participant: Participant = { act: { login: s.peer }, author, canEdit: () => p.editable };
          const epoch = s.epochMode === "current" ? initialEpoch : s.epochMode === "stale" ? "wrong-epoch" : null;
          const conn = room.connect(participant, (msg) => deliverToPeer(p, msg), { epoch, readOnly: s.readOnly });
          if (conn) {
            p.conn = conn;
            connected.set(s.peer, p);
            conn.receive(frame(MSG_SYNC, (e) => writeSyncStep1(e, doc.tree)));
          } else observe("reach", "epoch-rejected");
          observe(`step:${i}`, { op: "connect", peer: s.peer, admitted: conn !== null });
        } else if (s.op === "revoke") {
          const p = connected.get(s.peer);
          if (p && p.editable) {
            p.editable = false;
            observe("reach", "live-revoked");
          }
          observe(`step:${i}`, { op: "revoke", peer: s.peer, editable: p?.editable ?? false });
        } else if (s.op === "tamperEpoch") {
          const p = connected.get(s.peer);
          if (p) {
            let captured: Uint8Array | null = null;
            const onUp = (u: Uint8Array, origin: unknown) => {
              if (origin === "local") captured = u;
            };
            p.doc.tree.on("update", onUp);
            p.doc.transact(() => {
              if (s.action === "overwrite") roomInfo(p.doc).set("epoch", "hijacked");
              else roomInfo(p.doc).delete("epoch");
            }, "local");
            p.doc.tree.off("update", onUp);
            if (captured) p.conn.receive(frame(MSG_SYNC, (e) => writeUpdate(e, captured!)));
            if (room.epoch === initialEpoch && roomInfo(room.doc).get("epoch") === initialEpoch) observe("reach", "epoch-protected");
          }
          observe(`step:${i}`, {
            op: "tamperEpoch",
            epochIntact: room.epoch === initialEpoch && roomInfo(room.doc).get("epoch") === initialEpoch,
          });
        } else if (s.op === "tabEdit") {
          const p = connected.get(s.peer);
          const before = room.text(s.path);
          let applied = false;
          if (p) {
            const victimKey = String(PEER_CLIENT[PEERS.find((x) => x !== s.peer)!]);
            const victimBefore = authors(room.doc.tree).get(victimKey);
            let captured: Uint8Array | null = null;
            const onUp = (u: Uint8Array, origin: unknown) => {
              if (origin === "local") captured = u;
            };
            p.doc.tree.on("update", onUp);
            p.doc.transact(() => {
              const t = textAt(p.doc, s.path);
              if (t) t.insert(s.kind === "append" ? t.length : 0, s.text);
              if (s.spoofVictim) {
                authors(p.doc.tree).set(victimKey, { user: "evil", name: "Evil", color: "#000", kind: "person" });
                authors(p.doc.tree).set(String(PEER_CLIENT[s.peer]), { user: "spoofed", name: "Spoof", color: "#000", kind: "person" });
              }
            }, "local");
            p.doc.tree.off("update", onUp);
            if (captured) p.conn.receive(frame(MSG_SYNC, (e) => writeUpdate(e, captured!)));
            applied = before !== room.text(s.path);
            if (p.readOnly || !p.editable) observe("reach", "readonly-dropped");
            if (
              !p.readOnly &&
              p.editable &&
              s.spoofVictim &&
              victimBefore &&
              authors(room.doc.tree).get(victimKey)?.user === victimBefore.user
            )
              observe("reach", "author-restored");
          }
          observe(`step:${i}`, { op: "tabEdit", applied, text: room.text(s.path), authors: recordAuthors() });
        } else if (s.op === "awareness") {
          const p = connected.get(s.peer);
          if (p) {
            const cid = PEER_CLIENT[s.targetPeer];
            const tmpDoc = new Y.Doc();
            tmpDoc.clientID = cid;
            const aw = new Awareness(tmpDoc);
            const curClock = room.awareness.meta.get(cid)?.clock ?? 0;
            aw.meta.set(cid, { clock: curClock, lastUpdated: Date.now() });
            const sentUser = s.withUser
              ? s.spoofName
                ? { user: "impostor", name: "Impostor", color: "#000", kind: "person" }
                : p.author
              : null;
            aw.setLocalState({ ...(sentUser ? { user: sentUser } : {}), cursor: s.peer });
            const beforeSlot = (room.awareness.getStates().get(cid)?.user as Author | undefined)?.user ?? null;
            p.conn.receive(frame(MSG_AWARENESS, (e) => e.writeBytes(encodeAwarenessUpdate(aw, [cid]))));
            const afterSlot = (room.awareness.getStates().get(cid)?.user as Author | undefined)?.user ?? null;
            if (s.withUser && s.spoofName && afterSlot === s.peer) observe("reach", "awareness-authenticated");
            if (s.peer !== s.targetPeer && beforeSlot === s.targetPeer && afterSlot === s.targetPeer)
              observe("reach", "awareness-slot-protected");
            aw.destroy();
          }
          observe(`step:${i}`, { op: "awareness", awareness: recordAwareness() });
        } else if (s.op === "serverAs") {
          const participant: Participant = { act: { login: s.peer }, author: authorOfPeer(s.peer), canEdit: () => s.canEdit };
          let ok = false;
          try {
            room.as(participant, () => {
              let t = textAt(room.doc, s.path);
              if (!t) putText(room.doc, s.path, (t = new Y.Text()));
              t.delete(0, t.length);
              t.insert(0, s.text);
            });
            ok = true;
          } catch {
            observe("reach", "server-refused");
          }
          observe(`step:${i}`, { op: "serverAs", ok, text: room.text(s.path) });
        } else if (s.op === "push") {
          if (s.etagMode !== "stale") await Effect.runPromise(room.flush);
          const participant: Participant = { act: { login: "ada" }, author: authorOfPeer("ada"), canEdit: () => s.canEdit };
          const rawStored = storeData.get(s.path);
          const ifMatch =
            s.etagMode === "current" ? (rawStored ? digest(rawStored) : null) : s.etagMode === "stale" ? "0000000000000000" : null;
          const res = await Effect.runPromise(Effect.result(room.push(s.path, s.text, "storage", ifMatch, participant)));
          if (res._tag === "Failure") {
            observe("reach", "push-refused");
            observe(`step:${i}`, { op: "push", ok: false, reason: "view" });
          } else if (!res.success.ok) {
            observe("reach", res.success.reason === "stale" ? "push-stale" : "push-binary");
            observe(`step:${i}`, { op: "push", ok: false, reason: res.success.reason });
          } else {
            const afterStored = storeData.get(s.path);
            observe(`step:${i}`, {
              op: "push",
              ok: true,
              etagMatchesStorage: afterStored != null && digest(afterStored) === res.success.etag,
              text: room.text(s.path),
            });
          }
        } else if (s.op === "moveSelf") {
          const participant: Participant = { act: { login: "ada" }, author: authorOfPeer("ada"), canEdit: () => s.canEdit };
          const before = room.text(s.path);
          const res = await Effect.runPromise(Effect.result(room.move(s.path, s.path, participant)));
          if (res._tag === "Success" && room.text(s.path) === before) observe("reach", "move-self-noop");
          observe(`step:${i}`, { op: "moveSelf", ok: res._tag === "Success", preserved: room.text(s.path) === before });
        } else if (s.op === "flush") {
          await Effect.runPromise(room.flush);
          const allConverged = [...connected.values()]
            .filter((p) => !p.readOnly && p.editable)
            .every((p) => TEXT_PATHS.every((path) => (textAt(p.doc, path)?.toString() ?? null) === room.text(path)));
          const storageMatches = TEXT_PATHS.every((path) => {
            const b = storeData.get(path);
            return (b ? new TextDecoder().decode(b) : null) === room.text(path);
          });
          if (allConverged && storageMatches && room.saved) observe("reach", "flushed-converged");
          observe(`step:${i}`, {
            op: "flush",
            saved: room.saved,
            allConverged,
            storageMatches,
            texts: Object.fromEntries(TEXT_PATHS.map((path) => [path, room.text(path)])),
          });
        } else if (s.op === "leave") {
          connected.get(s.peer)?.conn.close();
          connected.delete(s.peer);
          observe(`step:${i}`, { op: "leave", awareness: recordAwareness() });
        }
      }
      clean = true;
    } finally {
      if (clean) await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  },
};

export const toyRoomTarget: OracleTarget<RoomHistory> = {
  name: "toy",
  kind: "toy",
  drive(plan, observe) {
    const room = new ToyRoom(INITIAL_ROOM_FILES);
    const connected = new Map<PeerId, { readOnly: boolean; editable: boolean }>();
    const recordAuthors = () =>
      Object.fromEntries(
        PEERS.flatMap((peer) => {
          const a = room.authors.get(PEER_CLIENT[peer]);
          return a ? [[String(PEER_CLIENT[peer]), `${a.user}:${a.kind}`]] : [];
        })
      );
    const recordAwareness = () =>
      Object.fromEntries([...room.awareness].map(([cid, st]) => [String(cid), st.user ? `${st.user.user}:${st.user.kind}` : null]));

    for (let i = 0; i < plan.length; i++) {
      const s = plan[i]!;
      if (s.op === "connect") {
        room.leave(s.peer);
        connected.delete(s.peer);
        const state = { readOnly: s.readOnly, editable: !s.readOnly };
        const epoch = s.epochMode === "current" ? room.epoch : s.epochMode === "stale" ? "wrong-epoch" : null;
        const admitted = room.connect(s.peer, toyAuthorOfPeer(s.peer), () => state.editable, { epoch, readOnly: s.readOnly });
        if (admitted) connected.set(s.peer, state);
        else observe("reach", "epoch-rejected");
        observe(`step:${i}`, { op: "connect", peer: s.peer, admitted });
      } else if (s.op === "revoke") {
        const p = connected.get(s.peer);
        if (p && p.editable) {
          p.editable = false;
          observe("reach", "live-revoked");
        }
        observe(`step:${i}`, { op: "revoke", peer: s.peer, editable: p?.editable ?? false });
      } else if (s.op === "tamperEpoch") {
        const p = connected.get(s.peer);
        if (p) {
          if (s.action === "overwrite" && !p.readOnly && p.editable) room.authors.set(PEER_CLIENT[s.peer], toyAuthorOfPeer(s.peer));
          observe("reach", "epoch-protected");
        }
        observe(`step:${i}`, { op: "tamperEpoch", epochIntact: true });
      } else if (s.op === "tabEdit") {
        const p = connected.get(s.peer);
        const victim = PEERS.find((x) => x !== s.peer)!;
        const victimBefore = room.authors.get(PEER_CLIENT[victim]);
        const applied = p ? room.tabEdit(s.peer, PEER_CLIENT[s.peer], s.path, { kind: s.kind, text: s.text }) : false;
        if (p && (p.readOnly || !p.editable)) observe("reach", "readonly-dropped");
        if (
          p &&
          !p.readOnly &&
          p.editable &&
          s.spoofVictim &&
          victimBefore &&
          room.authors.get(PEER_CLIENT[victim])?.user === victimBefore.user
        )
          observe("reach", "author-restored");
        observe(`step:${i}`, { op: "tabEdit", applied, text: room.files.get(s.path) ?? null, authors: recordAuthors() });
      } else if (s.op === "awareness") {
        if (connected.has(s.peer)) {
          const beforeSlot = room.awareness.get(PEER_CLIENT[s.targetPeer])?.user?.user ?? null;
          room.tabAwareness(s.peer, PEER_CLIENT[s.targetPeer], {
            ...(s.withUser ? { user: toyAuthorOfPeer(s.peer) } : {}),
            cursor: s.peer,
          });
          const afterSlot = room.awareness.get(PEER_CLIENT[s.targetPeer])?.user?.user ?? null;
          if (s.withUser && s.spoofName && afterSlot === s.peer) observe("reach", "awareness-authenticated");
          if (s.peer !== s.targetPeer && beforeSlot === s.targetPeer && afterSlot === s.targetPeer)
            observe("reach", "awareness-slot-protected");
        }
        observe(`step:${i}`, { op: "awareness", awareness: recordAwareness() });
      } else if (s.op === "serverAs") {
        const ok = room.serverAs(s.canEdit, s.path, s.text);
        if (!ok) observe("reach", "server-refused");
        observe(`step:${i}`, { op: "serverAs", ok, text: room.files.get(s.path) ?? null });
      } else if (s.op === "push") {
        if (s.etagMode !== "stale") room.flush();
        const ifMatch = s.etagMode === "current" ? room.etagOf(s.path) : s.etagMode === "stale" ? "0000000000000000" : null;
        const r = room.push(s.path, s.text, ifMatch, s.canEdit);
        if (!r.ok) {
          observe("reach", r.reason === "view" ? "push-refused" : r.reason === "stale" ? "push-stale" : "push-binary");
          observe(`step:${i}`, { op: "push", ok: false, reason: r.reason });
        } else {
          observe(`step:${i}`, {
            op: "push",
            ok: true,
            etagMatchesStorage: room.etagOf(s.path) === r.etag,
            text: room.files.get(s.path) ?? null,
          });
        }
      } else if (s.op === "moveSelf") {
        const before = room.files.get(s.path) ?? null;
        const ok = room.move(s.path, s.path, s.canEdit);
        if (ok && (room.files.get(s.path) ?? null) === before) observe("reach", "move-self-noop");
        observe(`step:${i}`, { op: "moveSelf", ok, preserved: (room.files.get(s.path) ?? null) === before });
      } else if (s.op === "flush") {
        room.flush();
        if (room.saved) observe("reach", "flushed-converged");
        observe(`step:${i}`, {
          op: "flush",
          saved: room.saved,
          allConverged: true,
          storageMatches: true,
          texts: Object.fromEntries(TEXT_PATHS.map((path) => [path, room.files.get(path) ?? null])),
        });
      } else if (s.op === "leave") {
        room.leave(s.peer);
        connected.delete(s.peer);
        observe(`step:${i}`, { op: "leave", awareness: recordAwareness() });
      }
    }
  },
};
