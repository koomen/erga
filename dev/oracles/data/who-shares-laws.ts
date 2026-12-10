// Who shares a document (law who-shares; server/directory/model.ts mayShare, directory.ts share, setEditorsShare, may,
// openAs; sharee.ts unshared): a small model of one document, its shares, its link and its owner's switch, beside the
// real directory on an in-memory database. Whoever shares a document shows it to another person, so the law is over
// every person and every way to a role:
//   - the owner shares it, always; an editor the document is shared with by name shares it while the owner's switch is
//     on (it is, from the start); nobody else does: not an editor by the share with everyone or by the share link, not
//     a lesser role, not one with no role, and not a token of the person's for another document;
//   - a refused share, link or switch changes nothing, and says why (with the switch off: that only the owner shares);
//   - only the owner turns the switch; what an editor shared stays when it goes off;
//   - the owner's own permission stands, whoever asks.
// Each step is tried by any of the four people. After each, the real directory's permissions, the switch, and each
// person's role and whether they share (asked of `may` and of the document's lookup, which must agree) are the model's.
//
// Survivors:
//   - model.ts roleMay, `role != null &&` taken out: RANK[null] is undefined, and the comparison false, so the answer
//     is the same (the line only moved here from directory.ts).

import { Arbitrary, Schema } from "effect";
import { Directory } from "../../../server/directory/directory.ts";
import { noShare } from "../../../server/directory/model.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const PEOPLE = ["alice", "bob", "cy", "dee"] as const;
type Person = (typeof PEOPLE)[number];
const By = Schema.Literals(PEOPLE);
const Grant = Schema.Literals(["editor", "commenter", "viewer"]);
type Grant = typeof Grant.Type;
const Op = Schema.Union([
  // A share with a person, or with everyone who can sign in ("*"); no role: it is taken away.
  Schema.Struct({ t: Schema.Literal("share"), by: By, to: Schema.Literals([...PEOPLE, "*"]), role: Schema.NullOr(Grant) }),
  // The share link: on with a role (`reset`: a new one in its place), or off.
  Schema.Struct({ t: Schema.Literal("link"), by: By, role: Schema.NullOr(Grant), reset: Schema.Boolean }),
  // Someone opens the link there is now, and holds it.
  Schema.Struct({ t: Schema.Literal("open"), who: By }),
  // The switch: whether the document's editors may share it.
  Schema.Struct({ t: Schema.Literal("editors"), by: By, on: Schema.Boolean }),
]);
const History = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMaxLength(9)) });
type History = typeof History.Type;

const LAW = "who-shares";
const OWNERS_ROW = "The owner's own permission can't be changed.";
const OWNERS_SWITCH = "Only the owner can change this.";
const RANK = { viewer: 1, commenter: 2, editor: 3, owner: 4 } as const;
type Role = keyof typeof RANK;
const better = (a: Role | null, b: Role | null) => (a && b ? (RANK[a] >= RANK[b] ? a : b) : (a ?? b));

/** What is seen after a step: what it was told, the shares (with who gave each), the switch, and each person's role and whether they share. */
interface Seen {
  said: string | null;
  with: string[];
  editors: boolean;
  people: Record<Person, [Role | null, boolean]>;
}

function model(plan: History): { steps: Seen[]; reached: Set<string> } {
  const perms = new Map<string, { role: Grant; by: string }>();
  let holders: Set<string> | null = null;
  let editors = true;
  const reached = new Set<string>();
  const steps: Seen[] = [];
  const own = (p: string) => perms.get(p)?.role ?? null;
  const roleOf = (p: Person): Role | null =>
    p == "alice" ? "owner" : better(better(own(p), own("*")), holders?.has(p) ? own("/s") : null);
  const shares = (p: Person) => p == "alice" || (editors && own(p) == "editor");
  /** Why one who does not share it does not: the state it enters. */
  const why = (p: Person) =>
    own(p) == "editor"
      ? "switch-off-editor-refused"
      : roleOf(p) != "editor"
        ? roleOf(p)
          ? "lesser-role-refused"
          : "no-role-refused"
        : own("*") == "editor"
          ? "editor-by-everyone-refused"
          : "editor-by-link-refused";
  for (const op of plan.ops) {
    let said: string | null = null;
    if (op.t == "open") holders?.add(op.who);
    else if (op.t == "editors") {
      if (op.by != "alice") {
        said = OWNERS_SWITCH;
        reached.add("only-the-owner-switches");
      } else {
        if (!op.on && editors && [...perms].some(([to, p]) => to != "/s" && p.by != "alice")) reached.add("an-editors-shares-stay");
        if (op.on && !editors && PEOPLE.some((p) => own(p) == "editor")) reached.add("switch-on-again-editor-shares");
        editors = op.on;
      }
    } else if (!shares(op.by)) {
      said = noShare({ editorsShare: editors });
      reached.add(why(op.by));
    } else if (op.t == "share" && op.to == "alice") {
      said = OWNERS_ROW;
      reached.add("the-owners-row-stands");
    } else {
      const to = op.t == "share" ? op.to : "/s";
      if (op.by != "alice")
        reached.add(op.t == "link" ? "editor-by-name-sets-the-link" : op.role ? "editor-by-name-shares" : "editor-by-name-unshares");
      if (op.t == "share" && op.by != "alice" && op.to == op.by && op.role != "editor") reached.add("editor-gives-up-their-own");
      if (op.t == "link" && (!op.role || !holders || op.reset)) holders = op.role ? new Set() : null;
      if (op.role) perms.set(to, { role: op.role, by: op.by });
      else perms.delete(to);
    }
    steps.push({
      said,
      with: [...perms].map(([to, p]) => `${to}:${p.role}:${p.by}`).sort(),
      editors,
      people: Object.fromEntries(PEOPLE.map((p) => [p, [roleOf(p), shares(p)]])) as Seen["people"],
    });
  }
  return { steps, reached };
}

/** A trace whose step `i` is changed. */
const says = (i: number, change: (seen: Seen) => Seen) => (trace: Observation[]) =>
  trace.map((o) => (o.checkpoint == `step:${i}` ? { ...o, value: change(o.value as Seen) } : o));

const STATES = [
  "editor-by-name-shares",
  "editor-by-name-unshares",
  "editor-by-name-sets-the-link",
  "editor-by-everyone-refused",
  "editor-by-link-refused",
  "lesser-role-refused",
  "no-role-refused",
  "switch-off-editor-refused",
  "switch-on-again-editor-shares",
  "an-editors-shares-stay",
  "only-the-owner-switches",
  "the-owners-row-stands",
  "editor-gives-up-their-own",
];

defineOracle<History, History, Seen[]>({
  id: "data.who-shares",
  owns: ["server/directory/model.ts", "server/directory/sharee.ts", "server/directory/directory.ts"],
  law: {
    id: LAW,
    statement:
      "A document is shared, its link set and its shares taken away only by its owner and, while the owner's switch is on, by an editor it is shared with by name: never by an editor by the share with everyone or by the share link, a lesser role, one with no role, or a token for another document. Only the owner turns the switch; a refusal changes nothing; the owner's own permission stands.",
    authority:
      "server/directory/model.ts (mayShare, noShare); server/directory/sharee.ts (unshared); server/directory/directory.ts (share, setEditorsShare, may, openAs)",
  },
  arbitrary: Arbitrary.schema(History),
  histories: {
    fixedSeeds: [5, 11],
    runs: 40,
    fixed: [
      {
        // Bob edits by name, Cy by the share with everyone, Dee by the link: only Bob shares, and not his owner's row.
        name: "an-editor-by-name-shares-and-no-other-editor",
        enters: [
          "editor-by-name-shares",
          "editor-by-name-unshares",
          "editor-by-name-sets-the-link",
          "editor-by-everyone-refused",
          "editor-by-link-refused",
          "no-role-refused",
          "the-owners-row-stands",
        ],
        history: {
          ops: [
            { t: "share", by: "bob", to: "bob", role: "editor" },
            { t: "share", by: "alice", to: "bob", role: "editor" },
            { t: "share", by: "bob", to: "*", role: "editor" },
            { t: "share", by: "cy", to: "cy", role: "editor" },
            { t: "share", by: "bob", to: "*", role: null },
            { t: "link", by: "bob", role: "editor", reset: false },
            { t: "open", who: "dee" },
            { t: "link", by: "dee", role: "editor", reset: true },
            { t: "share", by: "bob", to: "alice", role: "viewer" },
          ],
        },
      },
      {
        // The owner turns the switch off: Bob shares no more, what he shared stays, and he does not turn it on.
        name: "the-owner-turns-it-off-and-on",
        enters: [
          "switch-off-editor-refused",
          "switch-on-again-editor-shares",
          "an-editors-shares-stay",
          "only-the-owner-switches",
          "lesser-role-refused",
          "editor-gives-up-their-own",
        ],
        history: {
          ops: [
            { t: "share", by: "alice", to: "bob", role: "editor" },
            { t: "share", by: "bob", to: "cy", role: "commenter" },
            { t: "editors", by: "alice", on: false },
            { t: "share", by: "bob", to: "dee", role: "viewer" },
            { t: "editors", by: "bob", on: true },
            { t: "editors", by: "alice", on: true },
            { t: "share", by: "cy", to: "dee", role: "viewer" },
            { t: "share", by: "bob", to: "bob", role: "viewer" },
            { t: "share", by: "bob", to: "dee", role: "viewer" },
          ],
        },
      },
    ],
  },
  states: STATES,
  model: (plan) => model(plan).steps,
  reached: (plan) => model(plan).reached,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const dir = new Directory(memory(), {
          admins: ["admin"],
          local: true,
          defaults: { public_sharing: true },
          credentialSecret: "the-oracle's",
        });
        const { doc } = await dir.add({ id: "aaaaaaaa", owner: "alice", title: "One", created: 1 });
        const other = (await dir.add({ id: "bbbbbbbb", owner: "alice", title: "Two", created: 2 })).doc;
        const said = (did: Promise<unknown>) =>
          did.then(
            () => null,
            (e: Error) => e.message
          );
        for (const [i, op] of plan.ops.entries()) {
          const before = JSON.stringify([
            await dir.permissions(doc.id),
            (await dir.get(doc.id))!.editorsShare,
            await dir.links.token(doc.id),
          ]);
          const token = await dir.links.token(doc.id);
          const told =
            op.t == "share"
              ? await said(dir.share({ login: op.by }, doc.id, op.to, op.role))
              : op.t == "link"
                ? await said(dir.share({ login: op.by }, doc.id, "/s", op.role, { reset: op.reset }))
                : op.t == "editors"
                  ? await said(dir.setEditorsShare({ login: op.by }, doc, op.on))
                  : (token && (await dir.openLink({ login: op.who }, token)), null);
          const after = JSON.stringify([
            await dir.permissions(doc.id),
            (await dir.get(doc.id))!.editorsShare,
            await dir.links.token(doc.id),
          ]);
          if (told && after != before) throw new Error(`a refused step changed something: ${told}`);
          const people = {} as Seen["people"];
          for (const login of PEOPLE) {
            const shares = await dir.may({ login }, "share", doc);
            const looked = await dir.openAs({ login }, "d", doc.id);
            if ((looked?.shares ?? false) != shares) throw new Error(`the lookup and may differ on whether ${login} shares`);
            // A token of theirs for another document: nothing here.
            const elsewhere = { login, onlyDoc: other.id };
            if ((await dir.may(elsewhere, "share", doc)) || (await dir.openAs(elsewhere, "d", doc.id))?.shares)
              throw new Error(`${login}'s token for another document shares`);
            people[login] = [await dir.access({ login }, doc), shares];
          }
          observe(`step:${i}`, {
            said: told,
            with: (await dir.permissions(doc.id))
              .filter((p) => p.role != "owner")
              .map((p) => `${p.login}:${p.role}:${p.grantedBy}`)
              .sort(),
            editors: (await dir.get(doc.id))!.editorsShare,
            people,
          } satisfies Seen);
        }
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs(
      LAW,
      "steps",
      trace.filter((o) => o.checkpoint.startsWith("step:")).map((o) => o.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      // Cy edits by the share with everyone, and gave themself a share by name.
      name: "catches-a-share-by-an-editor-by-everyone",
      law: LAW,
      history: "an-editor-by-name-shares-and-no-other-editor",
      corrupt: says(3, (s) => ({ ...s, said: null, with: [...s.with, "cy:editor:cy"].sort() })),
    },
    {
      // Dee edits by the link, and reset it.
      name: "catches-an-editor-by-the-link-who-is-said-to-share",
      law: LAW,
      history: "an-editor-by-name-shares-and-no-other-editor",
      corrupt: says(7, (s) => ({ ...s, people: { ...s.people, dee: ["editor", true] } })),
    },
    {
      // With the switch off, Bob's share of the document with Dee went through.
      name: "catches-a-share-by-an-editor-with-the-switch-off",
      law: LAW,
      history: "the-owner-turns-it-off-and-on",
      corrupt: says(3, (s) => ({ ...s, said: null, with: [...s.with, "dee:viewer:bob"].sort() })),
    },
    {
      // Bob, an editor, turned the switch on.
      name: "catches-a-switch-turned-by-an-editor",
      law: LAW,
      history: "the-owner-turns-it-off-and-on",
      corrupt: says(4, (s) => ({ ...s, said: null, editors: true, people: { ...s.people, bob: ["editor", true] } })),
    },
    {
      // The owner's own permission was changed.
      name: "catches-a-change-of-the-owners-row",
      law: LAW,
      history: "an-editor-by-name-shares-and-no-other-editor",
      corrupt: says(8, (s) => ({ ...s, said: null, people: { ...s.people, alice: ["viewer", false] } })),
    },
  ],
  determinism: false,
});
