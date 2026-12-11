// Oracle for what a document's object does for a tab's socket apart from the socket (`worker/objects/room-checks.ts`):
// the tab it makes of the app's request (tabFrom), after the app sent the request on (server/documents/routes.ts,
// forwarded) and the document allowed it; and its questions to the server's grants and directory.
// Why it stays: the tab is the only way the end of a sign-in or of an agent's token, and the token's grant, reach a
// room on a real server. A tab made without them stays open for a person who was removed at the provider, and their
// agent keeps reading: a document shown to the wrong person. No test can build the document object itself.

import { Arbitrary, Schema } from "effect";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import type { Tab } from "../../../document/room/participants.ts";
import type { Directory } from "../../../server/directory/index.ts";
import { forwarded } from "../../../server/documents/routes.ts";
import type { Session } from "../../../server/platform.ts";
import { VIA } from "../../../shared/attribution.ts";
import { grantEnds, roomChecks, tabFrom } from "../../../worker/objects/room-checks.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";

const TabCaseSchema = Schema.Struct({
  /** Who asks for the socket: Bo's browser, Bo's agent with its token, or nobody the app knows. */
  from: Schema.Literals(["browser", "agent", "nobody"]),
  /** Their sign-in or token has an end. */
  ends: Schema.Boolean,
  /** What the document allows them. */
  access: Schema.Literals(["edit", "view", "none"]),
  /** The address asks: ?events=1, ?watch=view, ?shell=1, ?relay=1, ?comments=1, ?epoch=. */
  events: Schema.Boolean,
  watch: Schema.Boolean,
  shell: Schema.Boolean,
  relay: Schema.Boolean,
  comments: Schema.Boolean,
  /** The document says they may comment (its word, beside what it allows them). */
  mayComment: Schema.Boolean,
  epoch: Schema.Literals(["", "e1"]),
  /** The caller's own request claims to be another, with an end, a grant and a right of its own. */
  claims: Schema.Boolean,
});
type TabCase = typeof TabCaseSchema.Type;

const END = 1_800_000_000_000;
const GRANT = {
  id: "g1",
  login: "bo",
  label: "Claude Code",
  scope: "documents" as const,
  docId: null,
  expires: END,
  created: 1000,
  lastUsed: null,
};

/** The tab (its id: whether it is an id of its own), and what the room's questions gave and asked of the server. */
interface TabObs {
  tab: Omit<Tab, "id"> & { id: boolean };
  asks: { live: boolean; allowed: boolean; ends: number | null; calls: unknown[][] };
}

function tabModel(c: TabCase): TabObs {
  const agent = c.from == "agent";
  const shell = !c.watch && c.shell;
  const relay = shell && c.relay;
  return {
    tab: {
      id: true,
      readOnly: c.access != "edit",
      epoch: shell && !relay ? null : c.epoch || null,
      person: c.from == "nobody" ? { id: "anon", name: "Someone" } : { id: "bo", name: "Bo" },
      ...(agent ? { via: VIA.token("Claude Code"), grant: "g1" } : {}),
      ...(c.from != "nobody" && c.ends ? { ends: END } : {}),
      events: c.events || c.watch || shell,
      ...(c.from == "nobody" ? {} : { who: { login: "bo", ...(agent ? { via: VIA.token("Claude Code"), grant: "g1" } : {}) } }),
      ...(c.watch ? { watch: true } : {}),
      ...(shell ? { shell: true } : {}),
      ...(relay ? { relay: true } : {}),
      // It hears that the comments changed only if the document says it may comment: a viewer's asking gives nothing.
      ...(c.comments && c.mayComment ? { comments: true } : {}),
    },
    asks: {
      live: c.ends,
      allowed: !c.ends,
      ends: c.ends ? END : null,
      calls: [
        ["live", "bo", "g1", 5],
        ["allowed", "bo"],
        ["ends", "bo", "g1"],
      ],
    },
  };
}

async function runTab(c: TabCase): Promise<TabObs> {
  const ask = new URLSearchParams();
  if (c.events) ask.set("events", "1");
  if (c.watch) ask.set("watch", "view");
  if (c.shell) ask.set("shell", "1");
  if (c.relay) ask.set("relay", "1");
  if (c.comments) ask.set("comments", "1");
  if (c.epoch) ask.set("epoch", c.epoch);
  const url = new URL(`https://erga.example.com/d/abcdefgh/api/room?${ask}`);
  const outer = new Request(url, {
    headers: c.claims
      ? {
          [DOC_HEADERS.person]: '{"id":"evil","name":"Evil"}',
          [DOC_HEADERS.who]: '{"login":"evil","admin":true}',
          [DOC_HEADERS.via]: '"evil"',
          [DOC_HEADERS.grant]: "g-evil",
          [DOC_HEADERS.ends]: "9999999999999",
          [DOC_HEADERS.access]: "edit",
          [DOC_HEADERS.comments]: "1",
        }
      : {},
  });
  const session: Session | null =
    c.from == "nobody"
      ? null
      : { login: "Bo", name: "Bo", ...(c.ends ? { ends: END } : {}), ...(c.from == "agent" ? { agent: GRANT } : {}) };
  // The app sends it on; the document says what its person may (authorize); the object makes the tab.
  const sent = forwarded(outer, url, "/api/room", session);
  const headers = new Headers(sent.headers);
  if (c.access != "none") headers.set(DOC_HEADERS.access, c.access);
  if (c.mayComment) headers.set(DOC_HEADERS.comments, "1");
  const allowed = () => new Request(sent.url, { headers });
  const { id, ...tab } = tabFrom(allowed());
  // The room's questions go to the server's own grants and directory, as asked, and their answers come back.
  const calls: unknown[][] = [];
  const grants = {
    live: async (...a: unknown[]) => (calls.push(["live", ...a]), c.ends),
    ends: async (...a: unknown[]) => (calls.push(["ends", ...a]), c.ends ? END : null),
  };
  const directory = { users: { allowed: async (...a: unknown[]) => (calls.push(["allowed", ...a]), !c.ends) } } as unknown as Directory;
  const checks = roomChecks(
    () => grants,
    () => directory
  );
  const live = await checks.grantLive("bo", "g1", 5);
  const may = await checks.userAllowed("bo");
  const ends = await grantEnds(() => grants)("bo", "g1");
  return {
    tab: { ...tab, id: /^[0-9a-f-]{36}$/.test(id) && id != tabFrom(allowed()).id },
    asks: { live, allowed: may, ends, calls },
  };
}

defineOracle<TabCase, TabCase, TabObs>({
  id: "worker.objects.room-tab",
  owns: ["worker/objects/room-checks.ts"],
  law: {
    id: "worker-objects-room-tab",
    statement:
      "The tab a document's object makes of a request for its room's socket says what the app sent on and the document allowed, and nothing the caller's own request claims: the person (nobody the app knows: Someone), read-only unless the document allows edits, how an agent acts and its token's grant, when the sign-in or the token ends (none: no end), who it is for, and what the address asks (events, a viewer's watch, the shell and its relay, comments, the history it holds; a shell with no relay holds none), with an id of its own. The room's questions (a grant lives, a person may come in, when a grant ends now) go to the server's grants and directory as asked, and give their answers.",
    authority: "worker/objects/room-checks.ts",
  },
  arbitrary: Arbitrary.schema(TabCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 60,
    fixed: [
      {
        name: "a-browsers-tab-holds-its-sign-ins-end",
        history: {
          from: "browser",
          ends: true,
          access: "edit",
          events: true,
          watch: false,
          shell: false,
          relay: false,
          comments: true,
          mayComment: true,
          epoch: "e1",
          claims: true,
        },
      },
      {
        name: "an-agents-tab-holds-its-grant-and-its-tokens-end",
        history: {
          from: "agent",
          ends: true,
          access: "view",
          events: true,
          watch: false,
          shell: true,
          relay: false,
          comments: false,
          mayComment: false,
          epoch: "e1",
          claims: true,
        },
      },
      {
        name: "a-sign-in-with-no-end-gives-a-tab-with-none",
        history: {
          from: "browser",
          ends: false,
          access: "edit",
          events: false,
          watch: false,
          shell: true,
          relay: true,
          comments: false,
          mayComment: false,
          epoch: "e1",
          claims: true,
        },
      },
      {
        name: "nobodys-watch-claims-nothing",
        history: {
          from: "nobody",
          ends: true,
          access: "none",
          events: false,
          watch: true,
          shell: true,
          relay: true,
          comments: false,
          mayComment: false,
          epoch: "",
          claims: true,
        },
      },
      {
        name: "a-viewers-tab-hears-nothing-of-the-comments",
        history: {
          from: "browser",
          ends: false,
          access: "view",
          events: true,
          watch: false,
          shell: true,
          relay: true,
          comments: true,
          mayComment: false,
          epoch: "e1",
          claims: true,
        },
      },
    ],
  },
  model: tabModel,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (c, observe) => observe("tab", await runTab(c)),
    },
  ],
  check: (_c, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "tab")?.value;
    if (!got) return violation("worker-objects-room-tab", "tab", "missing observation");
    return differs("worker-objects-room-tab", "tab", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-a-viewers-tab-that-hears-the-comments",
      law: "worker-objects-room-tab",
      history: "a-viewers-tab-hears-nothing-of-the-comments",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "tab" ? { ...o, value: { ...(o.value as TabObs), tab: { ...(o.value as TabObs).tab, comments: true } } } : o
        ),
    },
    {
      name: "catches-a-tab-made-without-its-end",
      law: "worker-objects-room-tab",
      history: "a-browsers-tab-holds-its-sign-ins-end",
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "tab") return o;
          const { ends: _ends, ...tab } = (o.value as TabObs).tab;
          return { ...o, value: { ...(o.value as TabObs), tab } };
        }),
    },
  ],
  determinism: true,
});
