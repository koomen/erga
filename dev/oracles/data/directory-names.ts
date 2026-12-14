// Two writes of a document's name at the same moment (server/directory/directory.ts): `edited`, an edit's heading
// that the title follows, and `rename`, a person's title or address. The directory's calls are awaits, so the second
// write can run to its end before any one of the first's database calls. The law: the row ends as if one write came
// after the other, and each address leads where it would lead then. Imported by directory-laws.ts.
//
// The reason for this oracle (AGENTS.md: a law that holds the fix of a bug, and a person's work lost): `edited` read
// the row, waited, and then wrote the heading as the title, not set, over a title that a person set meanwhile. The
// person's title was gone for good, and every tab was told the heading (2026-12-14). A slug that a person set
// went the same way, and so did another document's old address that the heading's slug named.
//
// A document's own two writers wait for each other now (document/life/document.ts: `names`). The law is the
// directory's all the same: it is one database for every writer, and it does not count on its callers' order.
// The model stands apart from toy.ts's directory, which has no `titleSet` and no `edited`: with them, each oracle
// that reads the toy's rows would change.

import { Arbitrary, Schema } from "effect";
import { slugify } from "../../../document/model/pages.ts";
import { Directory } from "../../../server/directory/directory.ts";
import type { Sql } from "../../../server/directory/index.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, pass, sameData, violation } from "../index.ts";

/** A heading that the title's cut (TITLE_MAX) goes through the middle of an emoji of: the half is not kept. */
const CUT = `${"x".repeat(199)}😀`;
const kept = (heading: string) => (heading == CUT ? "x".repeat(199) : heading);

const OpSchema = Schema.Union([
  // An edit landed, and the page's first heading is this now.
  Schema.Struct({ op: Schema.Literal("edit"), heading: Schema.Literals(["Thesis", "Plan", CUT]) }),
  // A person's title ("": back to following the heading).
  Schema.Struct({ op: Schema.Literal("title"), title: Schema.Literals(["Notes", "Plan", "Draft", "Mine", ""]) }),
  // A person's address ("": back to following the title).
  Schema.Struct({ op: Schema.Literal("slug"), slug: Schema.Literals(["keep", "thesis", "draft", "mine", ""]) }),
]);
/**
 * `named`: before the two, a person set the title "Mine" and the address "mine" (else both follow the heading "Draft").
 * `at`: the second write runs to its end before the first's database call of this number (past the last: after it).
 */
const RaceSchema = Schema.Struct({
  named: Schema.Boolean,
  first: OpSchema,
  second: OpSchema,
  at: Schema.Literals([0, 1, 2, 3, 4, 5]),
});
type Op = typeof OpSchema.Type;
type Race = typeof RaceSchema.Type;

const A = "aaaaaaaa",
  B = "bbbbbbbb",
  SLUGS = ["draft", "thesis", "plan", "notes", "keep", "mine", "untitled"],
  NAMED: Op[] = [
    { op: "title", title: "Mine" },
    { op: "slug", slug: "mine" },
  ];
/** The document's name, the document that each address leads to, and the old addresses that a document has now. */
type Name = { title: string; titleSet: boolean; slug: string; slugSet: boolean; leads: Record<string, string | null>; oldAndNow: number };

/** The page's first heading at that moment: the edit's, if one of the two is an edit. */
const headingOf = (h: Race) => [h.first, h.second].flatMap((o) => (o.op == "edit" ? [o.heading] : []))[0] ?? "Draft";

/** The model: the name after `ops`, one after another. Document B had the address "thesis" before, and left it. */
function after(ops: Op[], heading: string): Name {
  const s = { title: "Draft", titleSet: false, slug: "draft", slugSet: false };
  const old: Record<string, string> = { thesis: B };
  const move = (slug: string) => {
    if (slug == s.slug) return;
    old[s.slug] = A;
    delete old[slug];
    s.slug = slug;
  };
  const follow = () => s.slugSet || move(slugify(s.title) || "untitled");
  for (const o of ops) {
    if (o.op == "edit") {
      if (!s.titleSet) (s.title = kept(o.heading)), follow();
    } else if (o.op == "title") {
      [s.title, s.titleSet] = o.title ? [o.title, true] : [kept(heading), false];
      follow();
    } else if (o.slug) (s.slugSet = true), move(o.slug);
    else (s.slugSet = false), follow();
  }
  return { ...s, leads: Object.fromEntries(SLUGS.map((x) => [x, x == s.slug ? A : (old[x] ?? null)])), oldAndNow: 0 };
}

defineOracle<Race, Race, Name[]>({
  id: "data.directory-names",
  owns: ["server/directory/directory.ts"],
  law: {
    id: "DATA.DIRECTORY.TWO_NAMES_AT_ONCE_ARE_ONE_AFTER_THE_OTHER",
    statement:
      "Two writes of a document's name at the same moment (an edit's heading that the title follows, a person's title, a person's address), the second run to its end before any database call of the first, leave the row as one after the other would, in one order or the other: a title or an address that a person set is never replaced by the heading, an address leads to the document that has it, else to the one that left it last, and no document's present address is kept as an old one.",
    authority: "server/directory/directory.ts",
  },
  arbitrary: Arbitrary.schema(RaceSchema),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    fixed: [
      {
        name: "a-persons-title-while-an-edit-writes-its-heading",
        history: { named: false, first: { op: "edit", heading: "Thesis" }, second: { op: "title", title: "Notes" }, at: 1 },
      },
      {
        name: "a-persons-address-while-an-edit-writes-its-heading",
        history: { named: false, first: { op: "edit", heading: "Plan" }, second: { op: "slug", slug: "keep" }, at: 2 },
      },
      {
        name: "a-persons-address-while-another-sets-the-title",
        history: { named: false, first: { op: "title", title: "Notes" }, second: { op: "slug", slug: "keep" }, at: 1 },
      },
      // One part of the name changed in between, and each other part is as it was read: the write looks at all four.
      {
        name: "a-person-keeps-the-heading-as-the-title-while-an-edit-writes-the-next",
        history: { named: false, first: { op: "edit", heading: "Thesis" }, second: { op: "title", title: "Draft" }, at: 1 },
      },
      {
        name: "a-person-keeps-the-address-while-an-edit-writes-its-heading",
        history: { named: false, first: { op: "edit", heading: "Thesis" }, second: { op: "slug", slug: "draft" }, at: 1 },
      },
      {
        name: "a-persons-next-title-while-another-sets-the-address",
        history: { named: true, first: { op: "slug", slug: "thesis" }, second: { op: "title", title: "Plan" }, at: 1 },
      },
      {
        name: "a-heading-cut-through-an-emoji-while-a-person-sets-the-address",
        history: { named: false, first: { op: "edit", heading: CUT }, second: { op: "slug", slug: "keep" }, at: 1 },
      },
      {
        name: "a-persons-next-address-while-another-sets-the-title",
        history: { named: true, first: { op: "title", title: "Notes" }, second: { op: "slug", slug: "thesis" }, at: 1 },
      },
    ],
  },
  model: (h) =>
    [
      [h.first, h.second],
      [h.second, h.first],
    ].map((two) => after([...(h.named ? NAMED : []), ...two], headingOf(h))),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const sql = memory();
        let calls = -1;
        const run = (o: Op): Promise<unknown> =>
          o.op == "edit"
            ? dir.edited(A, { modified: 5, pageTitle: o.heading })
            : dir.rename(A, o.op == "title" ? { title: o.title } : { slug: o.slug }, headingOf(h));
        /** Before the first write's call number `at`, the second write, whole. */
        const second = async () => {
          if (calls < 0 || calls++ != h.at) return;
          calls = -1;
          await run(h.second);
        };
        const held: Sql = {
          all: async (...a) => (await second(), sql.all(...a)),
          run: async (...a) => (await second(), sql.run(...a)),
          batch: async (...a) => (await second(), sql.batch(...a)),
        };
        const dir = new Directory(held, {});
        await dir.add({ id: A, owner: "ada", title: "Draft", created: 1, expires: null });
        await dir.add({ id: B, owner: "ada", title: "Thesis", created: 1, expires: null });
        await dir.rename(B, { title: "Other" }, null);
        if (h.named) for (const o of NAMED) await run(o);
        calls = 0;
        await run(h.first);
        if (calls >= 0) (calls = -1), await run(h.second);
        const { title, titleSet, slug, slugSet } = (await dir.get(A))!;
        const leads: Record<string, string | null> = {};
        for (const x of SLUGS) leads[x] = (await dir.locate("ada", x))?.doc.id ?? null;
        const both = await sql.all<{ n: number }>(
          "SELECT COUNT(*) AS n FROM slug_history h JOIN documents d ON d.id = h.doc_id AND d.slug = h.slug"
        );
        observe("name", { title, titleSet, slug, slugSet, leads, oldAndNow: both[0].n });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "name")?.value;
    return expected.some((e) => sameData(actual, e))
      ? pass
      : violation("DATA.DIRECTORY.TWO_NAMES_AT_ONCE_ARE_ONE_AFTER_THE_OTHER", "name", "the name is neither order's", { actual, expected });
  },
});
