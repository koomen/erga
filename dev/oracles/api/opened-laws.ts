// Which opening of a document that is shared with everyone is kept (law opened; server/documents/view.ts address,
// server/directory/links.ts seen): a small model of one document of Ada's, its share with everyone, and who opened
// it how, beside a real server. A kept opening puts the document on the person's list (lists.ts), so a wrong one shows
// a person a row for a document they never opened, or none for one they did:
//   - a person's own opening of the page, signed in, is kept while the document is shared with everyone;
//   - their agent's opening, with their token, keeps nothing;
//   - the page that the server's own browser renders for their agent (view_page) keeps nothing;
//   - an opening that is refused keeps nothing, also when the document is shared later.
// The oracle is here because each of these three faults (no opening kept; the render's kept; an agent's kept) had
// only the one long case of api.ops-docs-files-deep against it.

import { Arbitrary, Schema } from "effect";
import { viewRequest } from "../../../server/identity/admit.ts";
import { person, ROOT, server } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { disposeServer } from "./fixtures.ts";

const READERS = ["bob", "cy"] as const;
type Reader = (typeof READERS)[number];
const Who = Schema.Literals(READERS);
const Op = Schema.Union([
  // Ada shares her document with everyone on the server, or takes that share away.
  Schema.Struct({ t: Schema.Literal("share"), role: Schema.NullOr(Schema.Literals(["editor", "commenter", "viewer"])) }),
  // Someone opens the document's page: in their browser, signed in; their agent, with their token; or the server's
  // own browser, for their agent.
  Schema.Struct({ t: Schema.Literal("open"), who: Who, how: Schema.Literals(["page", "token", "render"]) }),
]);
const History = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMaxLength(6)) });
type History = typeof History.Type;

const LAW = "opened";

/** After a step: whether an opening showed the page, and each reader's list (the role, `+held`), empty without a row. */
interface Seen {
  opened: boolean | null;
  list: Record<Reader, string[]>;
}

function model(plan: History): { steps: Seen[]; reached: Set<string> } {
  let role: string | null = null;
  const kept = new Set<Reader>();
  const reached = new Set<string>();
  const steps: Seen[] = [];
  for (const op of plan.ops) {
    let opened: boolean | null = null;
    if (op.t == "share") {
      // (Taken away, the share takes its openings with it: made again, it lists the document for nobody.)
      if (!op.role) {
        if (kept.size) reached.add("the-share-gone-its-openings-gone");
        kept.clear();
      }
      role = op.role;
    } else {
      opened = role != null;
      if (!opened) reached.add("a-refused-opening-keeps-nothing");
      else if (op.how == "page") reached.add("a-persons-opening-is-kept"), kept.add(op.who);
      else if (!kept.has(op.who)) reached.add(op.how == "token" ? "an-agents-opening-keeps-nothing" : "the-servers-render-keeps-nothing");
    }
    steps.push({
      opened,
      list: Object.fromEntries(READERS.map((who) => [who, role && kept.has(who) ? [`${role}+held`] : []])) as Seen["list"],
    });
  }
  return { steps, reached };
}

/** A trace whose step `i` is changed. */
const says = (i: number, change: (seen: Seen) => Seen) => (trace: Observation[]) =>
  trace.map((o) => (o.checkpoint == `step:${i}` ? { ...o, value: change(o.value as Seen) } : o));
const share = { t: "share", role: "viewer" } as const;

defineOracle<History, History, Seen[]>({
  id: "api.opened",
  owns: ["server/directory/links.ts"],
  law: {
    id: LAW,
    statement:
      "An opening of a document that is shared with everyone is kept, and so lists the document, exactly when the person opened its page themself, signed in: never their agent's opening, the server's render for their agent, or one that was refused.",
    authority: "server/documents/view.ts (address); server/directory/links.ts (seen)",
  },
  arbitrary: Arbitrary.schema(History),
  histories: {
    fixedSeeds: [1],
    runs: 6,
    fixed: [
      {
        name: "a-persons-opening-is-kept",
        enters: ["a-persons-opening-is-kept"],
        history: { ops: [share, { t: "open", who: "bob", how: "page" }] },
      },
      {
        name: "an-agents-opening-keeps-nothing",
        enters: ["an-agents-opening-keeps-nothing"],
        history: { ops: [share, { t: "open", who: "bob", how: "token" }] },
      },
      {
        name: "the-servers-render-keeps-nothing",
        enters: ["the-servers-render-keeps-nothing"],
        history: { ops: [share, { t: "open", who: "bob", how: "render" }] },
      },
      {
        // Refused, then shared: not listed. Opened, and the share taken away and made again: not listed either.
        name: "a-refused-opening-and-a-share-made-again-keep-nothing",
        enters: ["a-refused-opening-keeps-nothing", "the-share-gone-its-openings-gone"],
        history: {
          ops: [
            { t: "open", who: "cy", how: "page" },
            share,
            { t: "open", who: "bob", how: "page" },
            { t: "share", role: null },
            { t: "share", role: "commenter" },
          ],
        },
      },
    ],
  },
  states: [
    "a-persons-opening-is-kept",
    "an-agents-opening-keeps-nothing",
    "the-servers-render-keeps-nothing",
    "a-refused-opening-keeps-nothing",
    "the-share-gone-its-openings-gone",
  ],
  model: (plan) => model(plan).steps,
  reached: (plan) => model(plan).reached,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const s = server();
        try {
          const ada = await person(s, "ada");
          const people = { bob: await person(s, "bob"), cy: await person(s, "cy") };
          const tokens = { bob: await people.bob.token(), cy: await people.cy.token() };
          const id = await ada.make();
          const d = (await s.dir.get(id))!;
          const at = `/${d.owner}/${d.slug}`;
          const html = { Accept: "text/html" };
          for (const [i, op] of plan.ops.entries()) {
            let opened: boolean | null = null;
            if (op.t == "share") await ada.share(id, "*", op.role ?? "none");
            else {
              const answer =
                op.how == "page"
                  ? await people[op.who].get(at, { headers: html })
                  : op.how == "token"
                    ? await s.fetch(at, { headers: { ...html, Authorization: `Bearer ${tokens[op.who]}` } })
                    : await s.erga(viewRequest(ROOT + at, { method: "GET", headers: new Headers(html) }, { login: op.who, doc: id }));
              opened = answer.status == 200;
            }
            const list = {} as Seen["list"];
            for (const who of READERS)
              list[who] = (await s.dir.lists.list(who)).filter((r) => r.id == id).map((r) => `${r.role}${r.held ? "+held" : ""}`);
            observe(`step:${i}`, { opened, list } satisfies Seen);
          }
        } finally {
          await disposeServer(s);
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
      // Bob opened the page himself, and nothing was kept: the document is not on his list.
      name: "catches-no-opening-kept",
      law: LAW,
      history: "a-persons-opening-is-kept",
      corrupt: says(1, (s) => ({ ...s, list: { ...s.list, bob: [] } })),
    },
    {
      // Bob's agent opened it with his token, and that was kept: the document is on Bob's list.
      name: "catches-an-agents-opening-kept",
      law: LAW,
      history: "an-agents-opening-keeps-nothing",
      corrupt: says(1, (s) => ({ ...s, list: { ...s.list, bob: ["viewer+held"] } })),
    },
    {
      // The server's own browser rendered it for Bob's agent, and that was kept: the document is on Bob's list.
      name: "catches-the-servers-render-kept",
      law: LAW,
      history: "the-servers-render-keeps-nothing",
      corrupt: says(1, (s) => ({ ...s, list: { ...s.list, bob: ["viewer+held"] } })),
    },
  ],
});
