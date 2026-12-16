// A document's object with tabs in its room, in memory, for the tests of what the room sends them
// (tests/unit/document/hibernation.test.ts, editors-only.test.ts): its storage and sockets outlive the object (`boot`
// makes a new one, as a Durable Object woken from a sleep), and each tab is a replica of its own over a pretend socket.

import * as Effect from "effect/Effect";
import { expect } from "bun:test";
import { Encoder, Decoder, docMessage, docOfMessage, writeSyncStep1, writeUpdate, readSyncMessage } from "../../contracts/room/yjs";
import type * as Y from "yjs";
import { type DocumentDeps } from "../../document/life/document";
import { DocumentHost } from "../../document/api/host";
import { MemoryStorage } from "./memory-store";
import type { Participants, Tab, TabSocket } from "../../document/room/participants";
import { DocSet, textAt, textIds } from "../../document/model/content";
import { Directory } from "../../server/directory/index.ts";
import { descriptionKey, type AgentSettings } from "../../agents/models";
import { testSandbox } from "./sandbox";
import { sleep } from "../../shared/time";

export const syncMessage = (write: (e: Encoder) => void) => {
  const e = new Encoder();
  e.writeUint(0);
  write(e);
  return e.toBytes();
};

/** A tab: its own replica of the docs (the tree, each text), speaking the room's protocol over a pretend socket. */
export class FakeTab implements TabSocket {
  readonly doc = new DocSet();
  closed: number | null = null;
  binary: Uint8Array[] = [];
  presence: Uint8Array[] = [];
  events: unknown[] = [];
  constructor(
    private world: World,
    public tab: Tab
  ) {
    this.doc.onUpdate((key, u, origin) => {
      if (origin !== this)
        this.world.deliver(
          this,
          docMessage(
            key,
            syncMessage((e) => writeUpdate(e, u))
          )
        );
    });
  }
  send(m: string | Uint8Array): void {
    if (typeof m == "string") {
      this.events.push(JSON.parse(m));
      return;
    }
    this.binary.push(m);
    const [key, inner] = docOfMessage(m);
    const d = new Decoder(inner);
    const type = d.readUint();
    if (type == 1) {
      this.presence.push(m);
      return;
    }
    if (type != 0) return;
    const reply = new Encoder();
    reply.writeUint(0);
    readSyncMessage(d, reply, this.doc.doc(key) ?? this.doc.textDoc(key), this);
    if (reply.length > 1) this.world.deliver(this, docMessage(key, reply.toBytes()));
    // The texts that the tree names, each asked for, as a tab asks (collab.ts, askMissing).
    if (!key) for (const id of textIds(this.doc)) if (!this.doc.doc(id)) this.ask(id, this.doc.textDoc(id));
  }
  /** Asks the room for what it has of `d` (step 1). */
  ask(key: string, d: Y.Doc): void {
    this.world.deliver(
      this,
      docMessage(
        key,
        syncMessage((e) => writeSyncStep1(e, d))
      )
    );
  }
  close(code?: number): void {
    this.closed = code ?? 1000;
    this.world.sockets.delete(this);
  }
  text(p = "index.html") {
    return textAt(this.doc, p)?.toString() ?? null;
  }
  type(at: number, s: string) {
    textAt(this.doc, "index.html")!.insert(at, s);
  }
}

/** One document's object: its storage and sockets outlive it; `boot` makes a new one (woken from a sleep, evicted). */
export class World {
  readonly storage = new MemoryStorage();
  readonly sockets = new Set<FakeTab>();
  document!: DocumentHost<FakeTab>;
  get tabs(): Participants<FakeTab> {
    return this.document.participants;
  }
  private inflight: Promise<unknown>[] = [];
  /** The server's agent tokens: when each ends now ("login grant"), and how often the room asked. */
  readonly tokens = new Map<string, number>();
  asked = 0;
  constructor(
    readonly dir: Directory,
    private settings: () => Promise<AgentSettings> = async () => ({ missing: "no key in the tests" }),
    /** Idle for this long (ms), the document closes. */
    private closeIdleMs = 60
  ) {
    this.boot();
  }

  boot(): void {
    const deps: DocumentDeps = {
      storage: this.storage,
      reanchor: () => {},
      directory: this.dir,
      tabs: {
        count: () => this.sockets.size,
        closeAll: (code) => {
          for (const s of [...this.sockets]) s.close(code);
        },
      },
      sandbox: testSandbox,
      descriptionKey: () => descriptionKey(this.settings),
      sites: { forget: async () => {} },
      timing: { idleMs: 20, maxMs: 2000, writeDelay: 5, fileDelay: 30, closeIdleMs: this.closeIdleMs },
      background: () => {},
      log: () => {},
      grantEnds: async (login, grant) => {
        this.asked++;
        const ends = this.tokens.get(`${login} ${grant}`);
        return ends != null && ends > Date.now() ? ends : null;
      },
    };
    this.document = new DocumentHost<FakeTab>(deps, {
      all: () => [...this.sockets],
      tabOf: (s) => s.tab,
      keep: (s, tab) => {
        s.tab = tab;
      },
    });
  }

  /** A tab connects (the fetch that upgrades): the document opens, the tab joins and asks for what it lacks. `events`: an editor's tab, which hears events too. */
  async connect(events = false, person = { id: "ada", name: "Ada" }, ends?: number, readOnly = false): Promise<FakeTab> {
    expect(
      await Effect.runPromise(
        this.document.admit(
          new Request("http://doc/api/room", {
            headers: { "x-erga-person": JSON.stringify(person), "x-erga-access": readOnly ? "view" : "edit" },
          })
        )
      )
    ).not.toBeNull();
    const tab = new FakeTab(this, {
      id: crypto.randomUUID(),
      readOnly,
      epoch: null,
      person,
      events,
      who: { login: person.id },
      ...(ends ? { ends } : {}),
    });
    this.sockets.add(tab);
    expect(this.tabs.join(tab, tab.tab)).toBe(true);
    tab.ask("", tab.doc.tree);
    await this.settle();
    return tab;
  }

  /** A shell tab connects (?events=1&shell=1): JSON hello, events and presence only, never Yjs sync. */
  async connectShell(
    person = { id: "ada", name: "Ada" },
    opts: { readOnly?: boolean; who?: Tab["who"]; ends?: number; grant?: string } = {}
  ): Promise<FakeTab> {
    await Effect.runPromise(
      this.document.admit(
        new Request("http://doc/api/room?events=1&shell=1", {
          headers: { "x-erga-person": JSON.stringify(person), "x-erga-access": opts.readOnly ? "view" : "edit" },
        })
      )
    );
    const tab = new FakeTab(this, {
      id: crypto.randomUUID(),
      readOnly: !!opts.readOnly,
      epoch: null,
      person,
      events: true,
      shell: true,
      ...(opts.who ? { who: opts.who } : {}),
      ...(opts.ends ? { ends: opts.ends } : {}),
      ...(opts.grant ? { grant: opts.grant, via: "their agent" } : {}),
    });
    this.sockets.add(tab);
    expect(this.tabs.join(tab, tab.tab)).toBe(true);
    await this.settle();
    return tab;
  }

  /** A viewer's page connects (the fetch that upgrades, with ?watch=view): it only hears events. */
  async watch(): Promise<FakeTab> {
    const tab = new FakeTab(this, {
      id: crypto.randomUUID(),
      readOnly: true,
      epoch: null,
      person: { id: "bo", name: "Bo" },
      events: true,
      watch: true,
    });
    const socket = await Effect.runPromise(this.tabs.watch(tab.tab, () => (this.sockets.add(tab), tab)));
    expect(socket).toBe(tab);
    return tab;
  }

  /** A message from a tab reaches the object (and may wake it). */
  deliver(tab: FakeTab, m: Uint8Array): void {
    queueMicrotask(() => this.inflight.push(Effect.runPromise(this.tabs.message(tab, m))));
  }

  /** Until no message is on its way: each one goes in a microtask (so a tick sees it), and its answer may send more. */
  async settle(): Promise<void> {
    for (;;) {
      await sleep(0);
      const now = this.inflight.splice(0);
      if (!now.length) return;
      await Promise.all(now);
    }
  }
}
