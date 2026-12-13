// What ls and versions say a person may do, against the directory's own answer (law ops-flags-from-the-lookup; its
// helpers are ops-docs-files-laws.ts's).
// ls and versions take the caller's role from the document's lookup (findWithRole), and ask the directory nothing more.
// The law: after any shares, changes of role, removals, changes of who can sign in (anyone, or not) and changes of an account, they
// say what `Directory.may` says when it is asked for each action on its own (the old way), and one with no share gets
// nothing. Who may share (ls answers `access.permissions` to them alone): the owner; and, while the owner lets editors
// (share_document editors_share), an editor the document is shared with by name, never one by the share with everyone.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { runOperation, type Caller } from "../../../server/operations/index.ts";
import { defineOracle, differs, type OracleTarget, pass } from "../index.ts";
import { disposeServer } from "./fixtures.ts";
import { callerFor, makeServer, op, safe } from "./ops-docs-files-laws.ts";

const FLAG_PEOPLE = ["ada", "bob", "cy", "bob-token-here", "bob-token-elsewhere"] as const;
type FlagPerson = (typeof FLAG_PEOPLE)[number];
const GRANT = Schema.Literals(["editor", "commenter", "viewer"]);
const SHARED_WITH = Schema.Literals(["bob", "cy", "*"]);
const FlagStepSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("share"), to: SHARED_WITH, role: GRANT }),
  Schema.Struct({ op: Schema.Literal("unshare"), to: SHARED_WITH }),
  // Who can sign in: the listed people (on), where a share with everyone ("*") counts, or anyone (off), where it doesn't.
  Schema.Struct({ op: Schema.Literal("org"), on: Schema.Boolean }),
  // The account's own server role (admin, user, or no explicit access: none caps document roles).
  Schema.Struct({ op: Schema.Literal("account"), who: Schema.Literals(["bob", "cy"]), to: Schema.Literals(["admin", "user", "none"]) }),
  // The owner's switch: whether the document's editors may share it.
  Schema.Struct({ op: Schema.Literal("editors"), on: Schema.Boolean }),
]);
// `single`: the document is one file from disk, which nobody edits here.
const FlagsPlanSchema = Schema.Struct({ single: Schema.Boolean, steps: Schema.Array(FlagStepSchema).check(Schema.isMaxLength(6)) });
type FlagsPlan = typeof FlagsPlanSchema.Type;
type Grant = typeof GRANT.Type;

/** What one person is told. `old`: the directory's answer to see, edit and share, each asked on its own. */
interface Flags {
  old: [boolean, boolean, boolean];
  ls: number | { canEdit: boolean; publishing: boolean; access: "all" | "viewers" | "none" };
  versions: number;
}
/** What ls says to one who may do that much, by the old answers. */
const lsFor = ([open, edit, share]: Flags["old"], single: boolean): Flags["ls"] =>
  open ? { canEdit: edit && !single, publishing: edit && !single, access: share ? "all" : edit && !single ? "viewers" : "none" } : 403;
type FlagsNow = Record<FlagPerson, Flags>;

const RANKS = { viewer: 1, commenter: 2, editor: 3, owner: 4 } as const;

/** The toy: the shares, who can sign in and the accounts, and from them each person's flags after each step. */
function modelFlags(plan: FlagsPlan): FlagsNow[] {
  const shares = new Map<string, Grant>();
  let org = true,
    editors = true;
  const flagsOf = (person: FlagPerson): Flags => {
    const login = person == "ada" ? "ada" : person == "cy" ? "cy" : "bob";
    const own = shares.get(login);
    const anyone = org ? shares.get("*") : undefined;
    let role: keyof typeof RANKS | null =
      login == "ada" ? "owner" : own && anyone ? (RANKS[own] >= RANKS[anyone] ? own : anyone) : (own ?? anyone ?? null);
    if (person == "bob-token-elsewhere") role = null;
    const mayShare = role == "owner" || (role == "editor" && own == "editor" && editors);
    const old: Flags["old"] = [role != null, role != null && RANKS[role] >= RANKS.editor, mayShare];
    return { old, ls: lsFor(old, plan.single), versions: old[1] ? 200 : 403 };
  };
  const now = () => Object.fromEntries(FLAG_PEOPLE.map((p) => [p, flagsOf(p)])) as FlagsNow;
  const out = [now()];
  for (const s of plan.steps) {
    if (s.op == "share" && (s.to != "*" || org)) shares.set(s.to, s.role);
    else if (s.op == "unshare") shares.delete(s.to);
    else if (s.op == "org") org = s.on;
    else if (s.op == "editors") editors = s.on;
    out.push(now());
  }
  return out;
}

const realFlagsTarget: OracleTarget<FlagsPlan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const s = makeServer();
    try {
      const admin = { login: "tester", admin: true };
      for (const login of ["ada", "bob", "cy"]) await s.dir.users.signedIn(login, login, { create: true });
      for (const login of ["bob", "cy"]) await Effect.runPromise(s.dir.users.setRole(admin, login, "user"));
      const doc = (await s.dir.add({ id: "doc11111", owner: "ada", title: "One", slug: "one", created: 1000 })).doc;
      const other = (await s.dir.add({ id: "doc22222", owner: "ada", title: "Two", slug: "two", created: 2000 })).doc;
      await s.platform.docs.create(doc, { "index.html": "<h1>One</h1>" }, "index.html", { expires: null });
      const docs = s.platform.docs;
      const platform = plan.single
        ? {
            ...s.platform,
            docs: { ...docs, tree: async (d: Parameters<typeof docs.tree>[0]) => ({ ...(await docs.tree(d))!, single: true }) },
          }
        : s.platform;
      const as = (login: string, onlyDoc?: string) =>
        callerFor(s, login, false, { platform, who: { login, ...(onlyDoc ? { onlyDoc } : {}) } });
      const callers: Record<FlagPerson, Caller> = {
        ada: as("ada"),
        bob: as("bob"),
        cy: as("cy"),
        "bob-token-here": as("bob", doc.id),
        "bob-token-elsewhere": as("bob", other.id),
      };
      const flagsOf = async (c: Caller): Promise<Flags> => {
        const [open, edit, share] = await Promise.all((["open", "edit", "share"] as const).map((a) => s.dir.may(c.who, a, doc)));
        const ls = await safe(() => runOperation(op("ls"), { document: doc.id }, c));
        const versions = await safe(() => runOperation(op("versions"), { document: doc.id }, c));
        const got = ls.ok ? (ls.value as { canEdit: boolean; access?: { permissions?: unknown } }) : null;
        return {
          old: [open!, edit!, share!],
          // (A key that is there with nothing in it counts as there: the answer names only what the person may see.)
          ls: got
            ? {
                canEdit: got.canEdit,
                publishing: "publishing" in got,
                access: got.access?.permissions ? "all" : "access" in got ? "viewers" : "none",
              }
            : (ls as { status: number }).status,
          versions: versions.ok ? 200 : (versions.status ?? 0),
        };
      };
      const look = async () => {
        const now = {} as FlagsNow;
        for (const p of FLAG_PEOPLE) now[p] = await flagsOf(callers[p]);
        observe("flags", now);
      };
      await look();
      for (const step of plan.steps) {
        if (step.op == "share") await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, step.to, step.role)).catch(() => {});
        else if (step.op == "unshare") await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, step.to, null));
        else if (step.op == "org") await Effect.runPromise(s.dir.setSignIn(admin, step.on ? "people" : "anyone"));
        else if (step.op == "editors") await Effect.runPromise(s.dir.setEditorsShare({ login: "ada" }, doc, step.on));
        else if (step.to == "none") await Effect.runPromise(s.dir.users.add(admin, step.who, { access: false }));
        else await Effect.runPromise(s.dir.users.setRole(admin, step.who, step.to));
        await look();
      }
    } finally {
      await disposeServer(s);
    }
  },
};

const FLAG_LAW = "ops-flags-from-the-lookup";
const FLAG_STATES = [
  "owner",
  "editor",
  "commenter",
  "viewer",
  "by-everyone-only",
  "unshared-gets-nothing",
  "anyone-signs-in-everyone-gets-nothing",
  "token-of-another-document-gets-nothing",
  "server-role-never-caps-doc-role",
  "single-file-nobody-edits",
  "editor-by-name-shares",
  "editor-by-everyone-does-not-share",
  "switch-off-editor-does-not-share",
  "switch-on-again-editor-shares",
];

defineOracle<FlagsPlan, FlagsPlan, FlagsNow[]>({
  id: "api.ops-flags-from-the-lookup",
  owns: ["server/operations/editor.ts", "server/operations/operation.ts"],
  law: {
    id: FLAG_LAW,
    statement:
      "After any shares, changes of role, removals of a share, changes of who can sign in (a share with everyone counts only while not anyone can) and changes of an account, ls and versions tell each person what Directory.may answers for each action asked on its own: ls opens for one who may see; canEdit and publishing are for one who may edit (nobody, in a document that is one file from disk); the full access list is for one who may share, the viewers' part for another who may edit; versions are for one who may edit. One with no share, with a share taken away, with only a link that is switched off, or with a token of another document, gets nothing.",
    authority:
      "server/directory/directory.ts (may, access, decide); server/operations/operation.ts (findWithRole); server/operations/editor.ts (ls, versions)",
  },
  arbitrary: Arbitrary.schema(FlagsPlanSchema),
  histories: {
    fixedSeeds: [3],
    runs: 12,
    fixed: [
      {
        name: "each-role-then-unshared",
        enters: ["owner", "editor", "commenter", "viewer", "unshared-gets-nothing", "token-of-another-document-gets-nothing"],
        history: {
          single: false,
          steps: [
            { op: "share", to: "bob", role: "viewer" },
            { op: "share", to: "bob", role: "commenter" },
            { op: "share", to: "bob", role: "editor" },
            { op: "unshare", to: "bob" },
          ],
        },
      },
      {
        name: "everyone-then-anyone-signs-in",
        enters: ["by-everyone-only", "anyone-signs-in-everyone-gets-nothing"],
        history: {
          single: false,
          steps: [
            { op: "share", to: "*", role: "editor" },
            { op: "share", to: "bob", role: "viewer" },
            { op: "org", on: false },
            { op: "share", to: "*", role: "viewer" },
            { op: "org", on: true },
            { op: "unshare", to: "*" },
          ],
        },
      },
      {
        name: "an-editor-whose-server-role-changes",
        enters: ["server-role-never-caps-doc-role"],
        history: {
          single: false,
          steps: [
            { op: "share", to: "bob", role: "editor" },
            { op: "account", who: "bob", to: "admin" },
            { op: "account", who: "bob", to: "user" },
            { op: "account", who: "bob", to: "none" },
            { op: "unshare", to: "bob" },
          ],
        },
      },
      {
        // Cy edits by the share with everyone, and Bob by name: only Bob shares, and only while the owner lets editors.
        name: "who-shares-beside-the-owner",
        enters: [
          "editor-by-name-shares",
          "editor-by-everyone-does-not-share",
          "switch-off-editor-does-not-share",
          "switch-on-again-editor-shares",
        ],
        history: {
          single: false,
          steps: [
            { op: "share", to: "*", role: "editor" },
            { op: "share", to: "bob", role: "editor" },
            { op: "editors", on: false },
            { op: "editors", on: true },
            { op: "share", to: "bob", role: "viewer" },
          ],
        },
      },
      {
        name: "one-file-from-disk",
        enters: ["single-file-nobody-edits"],
        history: {
          single: true,
          steps: [
            { op: "share", to: "bob", role: "editor" },
            { op: "share", to: "cy", role: "viewer" },
          ],
        },
      },
    ],
  },
  states: FLAG_STATES,
  model: modelFlags,
  reached: (plan, _trace, expected) => {
    const seen = new Set<string>(plan.single ? ["single-file-nobody-edits"] : []);
    expected.forEach((now, i) => {
      const step = plan.steps[i - 1];
      for (const p of FLAG_PEOPLE) {
        const f = now[p];
        const had = i > 0 && expected[i - 1]![p].old[0];
        if (p == "ada") seen.add("owner");
        else if (p == "bob-token-elsewhere") seen.add("token-of-another-document-gets-nothing");
        else if (typeof f.ls == "number") {
          if (had && step?.op == "unshare") seen.add("unshared-gets-nothing");
          if (had && step?.op == "org") seen.add("anyone-signs-in-everyone-gets-nothing");
        } else if (f.old[1]) seen.add("editor");
        else seen.add("viewer");
        // Who shares beside the owner: the editor by name, while the owner lets them.
        if (p == "ada" || typeof f.ls == "number" || !f.old[1]) continue;
        const shared = i > 0 && expected[i - 1]![p].old[2];
        if (f.old[2]) seen.add(step?.op == "editors" && !shared ? "switch-on-again-editor-shares" : "editor-by-name-shares");
        else if (step?.op == "editors" && shared) seen.add("switch-off-editor-does-not-share");
        else if (p == "cy") seen.add("editor-by-everyone-does-not-share");
      }
    });
    const shares = new Map<string, string>();
    const changed = new Set<string>();
    let org = true;
    for (const s of plan.steps) {
      if (s.op == "share" && (s.to != "*" || org)) shares.set(s.to, s.role);
      else if (s.op == "unshare") shares.delete(s.to);
      else if (s.op == "org") org = s.on;
      else if (s.op == "account") changed.add(s.who);
      if ([...shares.values()].includes("commenter")) seen.add("commenter");
      if (org && shares.has("*") && !(shares.has("bob") && shares.has("cy"))) seen.add("by-everyone-only");
      for (const who of ["bob", "cy"]) if (changed.has(who) && shares.get(who) == "editor") seen.add("server-role-never-caps-doc-role");
    }
    return seen;
  },
  targets: [realFlagsTarget],
  check: (plan, trace, expected) => {
    const got = trace.filter((o) => o.checkpoint == "flags").map((o) => o.value as FlagsNow);
    // The law itself, on what the server said: the lookup's flags are the directory's own answers.
    for (const [i, now] of got.entries())
      for (const p of FLAG_PEOPLE) {
        const { old, ls, versions } = now[p];
        const bad = differs(FLAG_LAW, `flags[${i}].${p}`, { ls, versions }, { ls: lsFor(old, plan.single), versions: old[1] ? 200 : 403 });
        if (bad) return bad;
      }
    return differs(FLAG_LAW, "flags", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-a-viewer-told-it-may-edit",
      law: FLAG_LAW,
      history: "each-role-then-unshared",
      corrupt: (t) => {
        const at = t.findIndex((o, i) => i > 0 && o.checkpoint == "flags");
        return t.map((o, i) =>
          i == at
            ? {
                ...o,
                value: {
                  ...(o.value as FlagsNow),
                  bob: { ...(o.value as FlagsNow).bob, ls: { canEdit: true, publishing: true, access: "viewers" } },
                },
              }
            : o
        );
      },
    },
    {
      // Cy edits by the share with everyone: the list of who it is shared with is not for them.
      name: "catches-an-editor-by-everyone-who-is-told-who-it-is-shared-with",
      law: FLAG_LAW,
      history: "who-shares-beside-the-owner",
      corrupt: (t) =>
        t.map((o, i) =>
          i == 1 ? { ...o, value: { ...(o.value as FlagsNow), cy: { ...(o.value as FlagsNow).cy, old: [true, true, true] } } } : o
        ),
    },
    {
      // The owner turned the switch off: Bob, an editor by name, shares no more.
      name: "catches-an-editor-who-shares-with-the-switch-off",
      law: FLAG_LAW,
      history: "who-shares-beside-the-owner",
      corrupt: (t) =>
        t.map((o, i) =>
          i == 3
            ? {
                ...o,
                value: {
                  ...(o.value as FlagsNow),
                  bob: { ...(o.value as FlagsNow).bob, old: [true, true, true], ls: { canEdit: true, publishing: true, access: "all" } },
                },
              }
            : o
        ),
    },
    {
      name: "catches-an-unshared-person-who-still-opens",
      law: FLAG_LAW,
      history: "each-role-then-unshared",
      corrupt: (t) =>
        t.map((o, i) =>
          i == t.length - 1
            ? {
                ...o,
                value: {
                  ...(o.value as FlagsNow),
                  bob: { ...(o.value as FlagsNow).bob, ls: { canEdit: false, publishing: false, access: "none" } },
                },
              }
            : o
        ),
    },
  ],
  determinism: false,
});
