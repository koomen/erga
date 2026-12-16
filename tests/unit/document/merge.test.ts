import { expect, test } from "bun:test";
import { changesBetween } from "../../../document/model/changes";
import { rebase, rebaseWithDrops, rebaseOnce } from "../../../document/model/merge";
import { looseTags } from "../../../document/model/tags";
import { cpuRatio } from "../../helpers/cpu";

const apply = (doc: string, cs: ReturnType<typeof changesBetween>) => cs.apply(Text.of(doc.split("\n"))).toString();
/** The changes from base to current, each as what it takes out -> what it puts in. */
const edits = (base: string, current: string) => {
  const out: string[] = [];
  changesBetween(base, current).iterChanges((fa, ta, _fb, _tb, ins) => out.push(`${base.slice(fa, ta)}->${ins}`));
  return out;
};
import { Text } from "@codemirror/state";
import * as Y from "yjs";
import { applyChanges } from "../../../document/model/content";

test("changesBetween turns a into b with small changes", () => {
  const a = "<p>The quick brown fox jumps.</p>\n<p>Second paragraph stays.</p>";
  const b = "<p>The quick red fox leaps.</p>\n<p>Second paragraph stays.</p>";
  const cs = changesBetween(a, b);
  expect(apply(a, cs)).toBe(b);
  let touched = 0;
  cs.iterChanges((fa, ta) => {
    touched += ta - fa;
  });
  expect(touched).toBeLessThan(12);
});

test("changesBetween handles empty and identical texts", () => {
  expect(changesBetween("same", "same").empty).toBe(true);
  expect(apply("", changesBetween("", "new"))).toBe("new");
  expect(apply("old", changesBetween("old", ""))).toBe("");
});

test("rebase keeps unsaved edits and the incoming edit", () => {
  const base = "# Title\n\nFirst para.\n\nSecond para.\n";
  const current = "# Title, edited\n\nFirst para.\n\nSecond para.\n";
  const incoming = "# Title\n\nFirst para.\n\nSecond paragraph, rewritten.\n";
  expect(apply(current, rebase(base, current, incoming))).toBe("# Title, edited\n\nFirst para.\n\nSecond paragraph, rewritten.\n");
});

// (the old multiplayer fuzz, seed 186029: the publish's token went inside a person's, which then read as lost.)
test("rebase puts the incoming edit in its place beside an unsaved delete of a mark that starts as the next one does", () => {
  const base = `<title>Notes</title> <meta ch⟦p1.49⟧arset⟦p1.51⟧="utf-8"> <p>End</p>`;
  const current = `<title>My notes</title> <meta charset⟦p1.51⟧="utf-8"> <p>The end</p>`;
  const incoming = base.replace("arset", "ar⟦pub.145⟧set");
  expect(apply(current, rebase(base, current, incoming))).toBe(
    `<title>My notes</title> <meta char⟦pub.145⟧set⟦p1.51⟧="utf-8"> <p>The end</p>`
  );
  // The room's own edit there is one deletion, of the mark.
  expect(edits(base, current)).toEqual(["Notes->My notes", "⟦p1.49⟧->", "End->The end"]);
});

// (sync/two-people.e2e.ts "random edits from four people", ERGA_SEED=228911: the word diff kept the first mark's "⟦"
// for the third's, and a push's word put in inside the room's unsaved deletion cut ⟦p0.113⟧ in two.)
test("rebase puts the incoming edit in its place beside two unsaved deletes of marks around a letter", () => {
  const base = "⟦p1.53⟧t⟦p2.107⟧hings ⟦p0.113⟧&amp; ship";
  const current = "things ⟦p0.113⟧&amp; ship⟦p2.161⟧";
  const incoming = base.replace("hings", "h⟦pub.193⟧ings");
  expect(apply(current, rebase(base, current, incoming))).toBe("th⟦pub.193⟧ings ⟦p0.113⟧&amp; ship⟦p2.161⟧");
  // The room's own edits are the two deletions, of the marks.
  expect(edits(base, current)).toEqual(["⟦p1.53⟧->", "⟦p2.107⟧->", "->⟦p2.161⟧"]);
});

// (sync/two-people.e2e.ts "random edits from four people", ERGA_SEED=393681 and 317932: the word diff read the room's
// marks as their words, kept the sentence's "." for the one in ⟦p1.36⟧, and the "⟦" of a deleted mark for ⟦p0.200⟧'s; a
// push's word put in at that "." or after that "c" cut the room's mark in two.)
test("rebase puts the incoming edit beside a mark of the room's, never inside it, where the word diff reads the mark as words", () => {
  let base = "never waits.",
    current = "never⟦p1.36⟧ wait⟦p2.44⟧s.⟦p0.40⟧";
  expect(apply(current, rebase(base, current, "never waits⟦pub.32⟧."))).toBe("never⟦p1.36⟧ wait⟦p2.44⟧s⟦pub.32⟧.⟦p0.40⟧");
  expect(edits(base, current)).toEqual(["->⟦p1.36⟧", "->⟦p2.44⟧", "->⟦p0.40⟧"]);
  base = "<span>⟦p3.82⟧clicks⟦p0.90⟧</span>";
  current = "<span>c⟦p0.200⟧licks</span>";
  expect(apply(current, rebase(base, current, "<span>⟦p3.82⟧c⟦pub.186⟧licks⟦p0.90⟧</span>"))).toBe("<span>c⟦p0.200⟧⟦pub.186⟧licks</span>");
  expect(edits(base, current)).toEqual(["⟦p3.82⟧->", "->⟦p0.200⟧", "⟦p0.90⟧->"]);
});

// A person's words typed since the base, and an upload's word or letters made from the base, in plain prose: the merge
// keeps each typed text whole, and the upload's too, with every letter of the base. ("waits. sat." with " up," put in
// before the "." gave "sat up,.", and "too's." beside "too. U.S." gave "U.S's.": the diff kept the base's "." for the
// typed word's, document/model/changes.ts, tidy.) A typed text glued to its neighbours with no space (".U.S" after
// "too" reads the same as "U.S." after "too.") is out: the two texts alone cannot tell which it was.
test("an upload merged with words typed in prose keeps every typed word whole, beside its punctuation", () => {
  const bases = [
    `<p>Typing never waits. It's fast, and "simple", too.</p>`,
    `<p>Build cool things &amp; ship them. This has <a href="https://example.com">a link</a> and <code>code</code>.</p>`,
    "Where the leads go: north, south (mostly), and e.g. east.",
  ];
  const words = ["waits.", "it's", `"so"`, "end,", "e.g.", "U.S.", "(yes)", "don't", "sat.", "Q.E.D.", "—", "…"];
  const letter = (c?: string) => c != null && /\p{L}/u.test(c),
    gap = (c?: string) => c == null || /[\s<>]/.test(c);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648,
    pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  for (let run = 0; run < 3000; run++) {
    const base = pick(bases);
    // Places in the text, outside tags and entities.
    const slots: number[] = [];
    for (let i = 0, tag = false; i <= base.length; i++) {
      if (!tag) slots.push(i);
      if (base[i] == "<" || base[i] == "&") tag = true;
      if (base[i] == ">" || base[i] == ";") tag = false;
    }
    // Typed: a word with a space before it where a space or a tag follows, or with one after it where one comes before;
    // or letters at a word's end, or in it. Each at a place of its own.
    const ins: [number, string][] = [];
    for (let k = 0, n = 1 + Math.floor(rnd() * 3); k < n; k++) {
      const kind = rnd(),
        w = pick(words);
      const t = kind < 0.35 ? ` ${w}` : kind < 0.7 ? `${w} ` : pick(["s", "ed", "n't", "'s"]);
      const free = slots.filter(
        (p) => !ins.some(([q]) => q == p) && (t[0] == " " ? gap(base[p]) : t.endsWith(" ") ? gap(base[p - 1]) : letter(base[p - 1]))
      );
      if (free.length) ins.push([pick(free), t]);
    }
    const typed = ins.map(([, t]) => t);
    // The upload: a word or letters after a word, before a space, a mark or a tag.
    const up = rnd() < 0.5 ? pick([" up,", " Upl.", " 'up'", " up"]) : pick(["s", "ly", "'s"]);
    const ends = slots.filter((p) => !ins.some(([q]) => q == p) && letter(base[p - 1]) && !letter(base[p]));
    const at = pick(ends);
    const put = (pairs: [number, string][]) =>
      pairs.sort((x, y) => y[0] - x[0]).reduce((t, [p, s]) => t.slice(0, p) + s + t.slice(p), base);
    const current = put([...ins]),
      incoming = put([[at, up]]);
    const out = apply(current, rebase(base, current, incoming));
    // Whole: each text can be taken out of the result in one piece, and what is left is the base (spaces aside).
    const bare = (t: string) => t.replace(/\s+/g, "");
    const whole = (t: string, parts: string[]): boolean => {
      if (!parts.length) return bare(t) == bare(base);
      const [h, ...rest] = parts;
      for (let i = t.indexOf(h); i >= 0; i = t.indexOf(h, i + 1)) if (whole(t.slice(0, i) + t.slice(i + h.length), rest)) return true;
      return false;
    };
    expect(
      whole(
        out,
        [...typed, up].map((t) => t.trim())
      ),
      JSON.stringify({ base, current, incoming, out })
    ).toBe(true);
  }
  expect(apply("never waits. sat.", rebase("never waits.", "never waits. sat.", "never waits up,."))).toBe("never waits up,. sat.");
});

// (A publish between two marks took the next mark's "⟦"; a person who deleted that mark elsewhere left "pub.3⟧⟦".)
test("an insertion or a deletion between brackets is the whole bracketed text, with no bracket of a neighbour's", () => {
  const hunks = (a: string, b: string) => {
    const out: string[] = [];
    changesBetween(a, b).iterChanges((fa, ta, _fb, _tb, ins) => out.push(`${fa}: ${a.slice(fa, ta)}->${ins}`));
    return out;
  };
  for (const [a, b, hunk] of [
    ["x ⟦a.1⟧⟦b.2⟧ y", "x ⟦a.1⟧⟦pub.3⟧⟦b.2⟧ y", "7: ->⟦pub.3⟧"],
    ["<ul><li>a</li><li>c</li></ul>", "<ul><li>a</li><li>b</li><li>c</li></ul>", "14: -><li>b</li>"],
  ]) {
    expect(hunks(a, b)).toEqual([hunk]);
    expect(hunks(b, a)).toEqual([hunk.replace(/: ->(.*)/, ": $1->")]);
  }
  // A person off the network deletes the mark before, or the one after: the publish's mark stays whole.
  const base = "x ⟦a.1⟧⟦b.2⟧ y",
    incoming = "x ⟦a.1⟧⟦pub.3⟧⟦b.2⟧ y";
  expect(apply("x ⟦b.2⟧ y", rebase(base, "x ⟦b.2⟧ y", incoming))).toBe("x ⟦pub.3⟧⟦b.2⟧ y");
  expect(apply("x ⟦a.1⟧ y", rebase(base, "x ⟦a.1⟧ y", incoming))).toBe("x ⟦a.1⟧⟦pub.3⟧ y");
});

test("rebase with nothing unsaved is the incoming edit", () => {
  expect(apply("a b c", rebase("a b c", "a b c", "a x c"))).toBe("a x c");
});

test("hunks are tidied to whole words", () => {
  const a = "<h1>Launch notes</h1>\n<p>Things &amp; more.</p>\n<figcaption>Where the leads go.</figcaption>";
  const b = "<h1>Launch notes for spring</h1>\n<p>Things and more.</p>\n<figcaption>Where leads go.</figcaption>";
  const cs = changesBetween(a, b);
  expect(apply(a, cs)).toBe(b);
  const hunks: string[] = [];
  cs.iterChanges((fa, ta, _fb, _tb, ins) => hunks.push(`${a.slice(fa, ta)}->${ins}`));
  expect(hunks).toEqual(["-> for spring", "&amp;->and", "the ->"]);
});

test("a changed word is replaced whole, not from mid-word", () => {
  const cs = changesBetween("the quick fox", "the quack fox");
  const hunks: string[] = [];
  cs.iterChanges((fa, ta, _fb, _tb, ins) => hunks.push(`${"the quick fox".slice(fa, ta)}->${ins}`));
  expect(hunks).toEqual(["quick->quack"]);
});

test("tidied changes still apply exactly, on random edits", () => {
  const words = ["the", "a", "fox", "<b>", "</b>", " ", "  ", "\n", "&amp;", "ee", "e", "quick", "."];
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const make = () => Array.from({ length: 4 + rnd(30) }, () => words[rnd(words.length)]).join("");
  for (let i = 0; i < 3000; i++) {
    const a = make();
    const b = rnd(2) ? make() : a.slice(0, rnd(a.length + 1)) + make().slice(0, rnd(6)) + a.slice(rnd(a.length + 1));
    expect(apply(a, changesBetween(a, b))).toBe(b);
  }
});

test("adding or removing letters in a word marks just those letters", () => {
  const hunks = (a: string, b: string) => {
    const out: string[] = [];
    changesBetween(a, b).iterChanges((fa, ta, _fb, _tb, ins) => out.push(`${a.slice(fa, ta)}->${ins}`));
    return out;
  };
  expect(hunks("<p>one word here</p>", "<p>one words here</p>")).toEqual(["->s"]);
  expect(hunks("<p>one words here</p>", "<p>one word here</p>")).toEqual(["s->"]);
  expect(hunks("<p>undo it</p>", "<p>redo undo it</p>")).toEqual(["->redo "]);
  expect(hunks("<p>do it</p>", "<p>undo it</p>")).toEqual(["->un"]);
});

test("an insertion already at a word boundary stays exactly where it was made", () => {
  // Sliding it along repeated characters (here the "⟧") would put it inside
  // the neighbouring text: same result on its own, but a concurrent deletion
  // of that neighbour, once merged, would cut a piece off the insertion.
  const at = (a: string, b: string) => {
    let out = -1;
    changesBetween(a, b).iterChanges((fa) => {
      out = fa;
    });
    return out;
  };
  expect(at("cod⟦p1.36⟧e", "cod⟦p1.36⟧⟦pub.87⟧e")).toBe("cod⟦p1.36⟧".length);
  expect(at("a (one) b", "a (one)(two) b")).toBe("a (one)".length);
  // Mid-word it still moves to a boundary.
  expect(at("<p>undo it</p>", "<p>redo undo it</p>")).toBe(3);
});

test("a rewrite stays fast when the clock stands still, as on Workers", () => {
  // Two long texts with little in common: the worst case for the word diff.
  const words = (seed: number, n: number) => Array.from({ length: n }, (_, i) => `w${(i * seed) % 9973}`).join(" ");
  const a = `<p>${words(7, 12000)}</p>`,
    b = `<div>${words(13, 9000)}</div>`;
  const now = Date.now;
  const frozen = now();
  Date.now = () => frozen;
  try {
    const cs = changesBetween(a, b);
    expect(apply(a, cs)).toBe(b);
    let hunks = 0;
    cs.iterChanges(() => {
      hunks++;
    });
    expect(hunks).toBeLessThanOrEqual(2);
    const cost = cpuRatio(() => changesBetween(a, b));
    expect(cost.ratio, `${cost.cpuMs.toFixed(1)} ms vs base ${cost.baseMs.toFixed(1)} ms`).toBeLessThan(30);
  } finally {
    Date.now = now;
  }
});

// A room that lost its history takes a kept replica's text as edits (page-runtime/room/collab.ts, adopt): `base` is the text
// that the old room last said its files hold, `room` the text of the files, `ours` the replica's.
const page = (h1: string, p = "A page.") => `<body>\n<h1>${h1}</h1>\n<p>${p}</p>\n</body>\n`;
const adopt = (base: string, room: string, ours: string) => apply(room, rebaseOnce(base, room, ours));

// (tests/e2e/sync/restart.e2e.ts, 2 runs of 30 on a busy machine: "Launch notes offline, twice unsent lost, twice".)
test("an edit that the room stored, and lost its history before the replica heard so, arrives one time", () => {
  const base = page("Launch notes offline");
  // A viewer's replica got ", twice" from the room after it last heard what the files hold; the room stored it, and lost its history.
  const viewer = page("Launch notes offline, twice");
  expect(adopt(base, viewer, viewer)).toBe(viewer);
  // The same, after the pages put in what their people typed meanwhile.
  const later = page("Launch notes offline, twice unsent lost");
  expect(adopt(base, later, viewer)).toBe(later);
  // The replica of the person who typed it, with more that never reached the room.
  expect(adopt(base, viewer, page("Launch notes offline, twice unsent"))).toBe(page("Launch notes offline, twice unsent"));
  // The room stored a part of what they typed there, and they typed on, also in the middle of it.
  expect(adopt(base, page("Launch notes offline, twi"), page("Launch notes offline, twice unsent"))).toBe(
    page("Launch notes offline, twice unsent")
  );
  expect(adopt(page("Launch"), page("Launch nots, shrt"), page("Launch notes, short"))).toBe(page("Launch notes, short"));
  // A viewer that missed the room's last edits, at two places.
  expect(adopt(page("Launch"), page("Launch big notes, short"), page("Launch notes"))).toBe(page("Launch big notes, short"));
  // A word that they replaced, and a paragraph that they deleted.
  expect(adopt(page("Launch notes"), page("Launch plans"), page("Launch plans today"))).toBe(page("Launch plans today"));
  const two = page("Launch notes").replace("</p>", "</p>\n<p>Second.</p>");
  expect(adopt(two, page("Launch notes"), page("Launch notes, short"))).toBe(page("Launch notes, short"));
});

test("an edit that the room did not store arrives one time, beside what the room has", () => {
  const base = page("Launch notes offline, twice");
  expect(adopt(base, base, page("Launch notes offline, twice unsent"))).toBe(page("Launch notes offline, twice unsent"));
  // Another replica's text went in first, at the same place: both are there.
  expect(adopt(base, page("Launch notes offline, twice lost"), page("Launch notes offline, twice unsent"))).toBe(
    page("Launch notes offline, twice lost unsent")
  );
  // Stored, and not heard of, in the heading, not stored in the paragraph, and someone else's edit that this replica never got.
  expect(adopt(page("Launch notes"), page("Launch notes offline", "A page. Theirs."), page("Launch notes offline", "Mine. A page."))).toBe(
    page("Launch notes offline", "Mine. A page. Theirs.")
  );
  // A deletion beside text that only the room has: the word goes, the room's text stays.
  expect(adopt(page("Launch notes"), page("Launch notes of Bo"), page("Launch"))).toBe(page("Launch of Bo"));
  // Two people's different text at one place is never one: all of both stays.
  expect(adopt(page("Launch"), page("Launch notes"), page("Launch plans"))).toBe(page("Launch notes plans"));
  expect(adopt(page("Launch"), page("Launch the dog"), page("Launch the cat"))).toBe(page("Launch the dog the cat"));
});

// (A section put in before "Projects" on disk: the diff was ' id="current-state">…</section>\n\n  <section', put in after the
// "<section" of Projects. Merged with a deletion of Projects, the new section had lost its "<section".)
const block = {
  details: `  <details>\n    <summary>How it works</summary>\n  </details>`,
  state: `  <section id="current-state">\n    <h2>Current state</h2>\n    <ul>\n      <li><strong>Admin models:</strong> being built.</li>\n    </ul>\n  </section>`,
  projects: `  <section>\n    <h2>Projects</h2>\n    <div id="plans-app" data-src="plans.json"></div>\n  </section>`,
  log: `  <section>\n    <h2>Log</h2>\n  </section>`,
};
const main = (...blocks: string[]) => `<main class="page">\n${blocks.join("\n\n")}\n</main>\n`;
/** Each change: the text before it, "|", and the text it takes out or puts in. */
const changes = (a: string, b: string) => {
  const out: string[] = [];
  changesBetween(a, b).iterChanges((fa, ta, _fb, _tb, ins) => out.push(`${a.slice(Math.max(0, fa - 10), fa)}|${a.slice(fa, ta) || ins}`));
  return out;
};
/** Two replicas of one text, each with its own change of it, after each hears of the other's. */
const together = (base: string, one: string, other: string) => {
  const first = new Y.Doc();
  first.getText("t").insert(0, base);
  const [a, b] = [one, other].map((text) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(first));
    doc.transact(() => applyChanges(doc.getText("t"), changesBetween(base, text)));
    return doc;
  });
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  return a.getText("t").toString();
};

test("a block put in or taken out is a change between tags, never in a neighbour's tag", () => {
  const { details, state, projects, log } = block;
  for (const [a, b, ...hunks] of [
    [main(details, projects), main(details, state, projects), `</details>|\n\n${state}`],
    [main(projects), main(state, projects), `ss="page">|\n${state}\n`],
    [main(details, projects), main(details, projects, log), `/section>\n|\n${log}\n`],
    // Beside another edit, the diff had it in the close tag before it ("</details|>…</section|>"). Now as whole lines.
    [main(details, projects), main(details.replace("How", "How all"), state, projects), `mmary>How |all `, `/details>\n|\n${state}\n`],
    // Elements in a line, with text between them.
    ["<li><b>Bridge:</b> built.</li>", "<li><b>Admin:</b> in review. <b>Bridge:</b> built.</li>", "<li>|<b>Admin:</b> in review. "],
    // A style's text is no element (its ">"): the tag at each end says that it is whole.
    [
      "<head>\n<style>p { margin: 0 }</style>\n</head>",
      "<head>\n<style>ul > li { margin: 0 }</style>\n<style>p { margin: 0 }</style>\n</head>",
      "<head>|\n<style>ul > li { margin: 0 }</style>",
    ],
  ]) {
    expect(changes(a, b)).toEqual(hunks);
    // Taken out again: the same text, at the same place.
    expect(changes(b, a)).toEqual(hunks.map((h) => (h.endsWith("|all ") ? "mmary>How |all " : h)));
    expect(apply(a, changesBetween(a, b))).toBe(b);
  }
});

test("a block put in before a block that someone deletes at the same time stays whole", () => {
  const { details, state, projects, log } = block;
  const base = main(details, projects),
    added = main(details, state, projects),
    deleted = main(details);
  // The room's and the bridge's merge: the file's change, over the room's.
  expect(apply(deleted, rebase(base, deleted, added))).toBe(main(details, state));
  expect(apply(added, rebase(base, added, deleted))).toBe(main(details, state));
  // Two replicas that each made its change before it heard of the other's.
  expect(together(base, added, deleted)).toBe(main(details, state));
  // Two blocks of a kind, each deleted by one of them: no "<section" of the first stays.
  const three = main(details, state, projects, log),
    one = main(details, state, log),
    other = main(details, projects, log);
  expect(apply(one, rebase(three, one, other))).toBe(main(details, log));
  expect(together(three, one, other)).toBe(main(details, log));
});

// (One write put in a paragraph and also words at the end of the paragraph before it: the diff was one change,
// " Three.</p>\n<p>New.", in that paragraph. Merged with a deletion of that paragraph, "</p>" had no "<p>", and "<p>" no "</p>".)
test("a block put in or taken out with a change of the tag beside it is the block, between tags, and the rest", () => {
  const { details, state, projects } = block;
  for (const [a, b, ...hunks] of [
    // Words at the end of the block before it.
    [
      "<p>One two.</p>\n<p>Next.</p>",
      "<p>One two. Three.</p>\n<p>New.</p>\n<p>Next.</p>",
      "p>One two.| Three.",
      "e two.</p>|\n<p>New.</p>",
    ],
    // Its last word changed.
    ["<p>One two.</p>\n<p>Next.</p>", "<p>One three.</p>\n<p>New.</p>\n<p>Next.</p>", "<p>One |two", "e two.</p>|\n<p>New.</p>"],
    // And the new block ends as the old one did: the diff kept the old "built." for the new one.
    [
      "<ul><li>Admin: built.</li></ul>",
      "<ul><li>Admin: in review.</li><li>Bridge: built.</li></ul>",
      "li>Admin: |built",
      "uilt.</li>|<li>Bridge: built.</li>",
    ],
    // An attribute of the block after it.
    [
      main(details, projects),
      main(details, state, projects.replace("<section>", '<section class="wide">')),
      `</details>|\n\n${state}`,
      `  <section| class="wide"`,
    ],
    // An attribute of it changed: the diff kept its '="' for one of the new block's.
    [
      main(projects.replace("<section>", '<section id="projects">')),
      main(state, projects.replace("<section>", '<section class="wide">')),
      `ss="page">|\n${state}\n`,
      " <section |id",
      `ction id="|projects`,
    ],
    // Words at its start, and blocks in blocks.
    [
      "<ul><li>One</li><li>two</li></ul>",
      "<ul><li>One</li><li>New</li><li>and two</li></ul>",
      "i>One</li>|<li>New</li>",
      "e</li><li>|and ",
    ],
    [
      "<ul><li>One</li></ul><p>Next.</p>",
      "<ul><li>One more</li></ul><ol><li>New</li></ol><p>Next.</p>",
      "ul><li>One| more",
      "</li></ul>|<ol><li>New</li></ol>",
    ],
  ]) {
    expect(changes(a, b)).toEqual(hunks);
    expect(apply(a, changesBetween(a, b))).toBe(b);
    // Taken out again: the same parts, each tag whole in each.
    const back: string[] = [];
    changesBetween(b, a).iterChanges((fa, ta, _fb, _tb, ins) => back.push(b.slice(fa, ta), `${ins}`));
    expect(back.filter((text) => !sound(text))).toEqual([]);
    expect(back.length).toBe(2 * hunks.length);
    expect(apply(b, changesBetween(b, a))).toBe(a);
  }
  // A paragraph cut in two stays the small change that it is: the text that is the second one's now is not taken out
  // and put in again (a comment on it stays).
  expect(changes("<p>One two three four five six.</p>", "<p>One two three</p>\n<p>four five six.</p>")).toEqual([" two three| "]);
});

test("a block put in with a change of the tag beside it, when someone deletes that neighbour at the same time, stays whole", () => {
  const { details, state, projects } = block;
  for (const [base, added, deleted, kept, live = kept] of [
    // The words typed in the deleted paragraph stay, as any typed there do, in a paragraph of their own. (In the room,
    // two people at once (Yjs), they stay outside any paragraph: not the merge's.)
    [
      "<main>\n<p>One two.</p>\n<p>Next.</p>\n</main>",
      "<main>\n<p>One two. Three.</p>\n<p>New.</p>\n<p>Next.</p>\n</main>",
      "<main>\n<p>Next.</p>\n</main>",
      "<main>\n<p>Three.</p>\n<p>New.</p>\n<p>Next.</p>\n</main>",
      "<main> Three.\n<p>New.</p>\n<p>Next.</p>\n</main>",
    ],
    [main(details, projects), main(details, state, projects.replace("<section>", '<section class="wide">')), main(details), state],
  ]) {
    for (const [merged, has] of [
      [apply(deleted, rebase(base, deleted, added)), kept],
      [apply(added, rebase(base, added, deleted)), kept],
      [together(base, added, deleted), live],
    ]) {
      // (The space before the words typed there may stay at the paragraph's start.)
      expect(merged.replaceAll("<p> ", "<p>")).toContain(has);
      expect(merged).not.toContain("Projects");
      expect(sound(merged)).toBe(true);
    }
  }
});

/** Whether each tag of a text is whole, and closes. */
const sound = (text: string) => {
  const open: string[] = [];
  for (const [, close, name] of text.matchAll(/<(\/?)(\w+)[^<>]*>|[<>]/g)) {
    if (!name || (close ? open.pop() != name : !open.push(name))) return false;
  }
  return !open.length;
};

test("blocks put in, taken out and typed in by two at the same time leave each tag whole, on random edits", () => {
  let seed = 5;
  const rnd = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const word = () => ["alpha", "beta", "the", "a", "Projects", "state"][rnd(6)];
  const some = (pretty: boolean) => {
    const tag = ["section", "ul", "div"][rnd(3)],
      open = `<${tag}${rnd(3) ? "" : ` id="${word()}"`}>`;
    if (rnd(3) == 0) return `${pretty ? "  " : ""}<p>${word()} ${word()}</p>`;
    return pretty
      ? `  ${open}\n    <h2>${word()}</h2>\n    <p>${word()} ${word()}</p>\n  </${tag}>`
      : `${open}<h2>${word()}</h2><p>${word()} ${word()}</p></${tag}>`;
  };
  const change = (blocks: string[], pretty: boolean) => {
    const to = [...blocks],
      i = rnd(to.length + 1),
      kind = rnd(4);
    if (!to.length || kind == 0) to.splice(i, 0, some(pretty));
    else if (kind == 1) to.splice(i % to.length, 1);
    else if (kind == 2) to[i % to.length] = to[i % to.length].replace("</p>", ` ${word()}</p>`);
    else {
      // A block, with a change of the tag beside it: an attribute of the block after it, or words at the end of the one before.
      if (i < to.length && rnd(2)) to[i] = to[i].replace(/<(\w+)[^<>]*>/, `<$1 class="${word()}">`);
      else if (i > 0) to[i - 1] = to[i - 1].replace(/(\s*)<\/(\w+)>$/, (_, space, tag) => ` ${word()}.${space}</${tag}>`);
      to.splice(i, 0, some(pretty));
    }
    return to;
  };
  for (let i = 0; i < 2000; i++) {
    const pretty = rnd(2) == 0,
      blocks = Array.from({ length: 1 + rnd(4) }, () => some(pretty));
    const doc = (of: string[]) => (pretty ? `<main>\n${of.join("\n\n")}\n</main>\n` : `<main>${of.join("")}</main>\n`);
    const base = doc(blocks),
      mine = doc(change(blocks, pretty)),
      theirs = doc(change(blocks, pretty));
    if (!sound(apply(mine, rebase(base, mine, theirs))))
      throw new Error(`${base}\n+ ${mine}\n+ ${theirs}\n= ${apply(mine, rebase(base, mine, theirs))}`);
  }
});

test("rebaseWithDrops reports hunks dropped inside a concurrently changed tag or enclosing tag, and none on clean merges", () => {
  // Exact two-people case: incoming places a token inside a tag the room also changed.
  const base = '<main>\n<p class="a">Hello</p>\n<figure><p>Pic</p></figure>\n</main>\n';
  const current = '<main>\n<p class="b">Hello</p>\n<p>Pic</p>\n</main>\n';
  const incoming = '<main>\n<p class="a">Hello world</p>\n<figure><p>Pic</p></fig⟦pub.123⟧ure>\n</main>\n';
  const { changes, dropped } = rebaseWithDrops(base, current, incoming);
  const merged = apply(current, changes);
  expect(merged).toBe('<main>\n<p class="b">Hello world</p>\n<p>Pic</p>\n</main>\n');
  expect(merged).not.toContain("⟦pub.123⟧");
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toMatchObject({ line: 3, tag: "</figure>" });
  expect(incoming.slice(dropped[0].from, dropped[0].to)).toContain("⟦pub.123⟧");

  // Unsound hunk (splitting a paragraph) over an enclosing tag deleted by current.
  const splitBase = "<p>One two three four.</p>";
  const splitRes = rebaseWithDrops(splitBase, "", "<p>One two</p>\n<p>three four.</p>");
  expect(apply("", splitRes.changes)).toBe("");
  expect(splitRes.dropped).toHaveLength(1);
  expect(splitRes.dropped[0].line).toBe(1);
  expect(splitRes.dropped[0].tag).toBeUndefined();

  // Clean disjoint merge drops nothing.
  const clean = rebaseWithDrops("<p>One</p>\n<p>Two</p>", "<p>One!</p>\n<p>Two</p>", "<p>One</p>\n<p>Two!</p>");
  expect(clean.dropped).toEqual([]);
  expect(apply("<p>One!</p>\n<p>Two</p>", clean.changes)).toBe("<p>One!</p>\n<p>Two!</p>");
});

test("rebaseWithDrops leaves no tag half made, also in a page with a doctype, a comment and a script", () => {
  const page = (p: string) =>
    `<!doctype html>\n<!-- a > b -->\n<script>if (a < b) x = "</p>";</script>\n<p>one <b>two</p>\n${p}\n<p>five > four</p>\n`;
  // One takes a word out and the other makes it bold: the bold stays out, both tags, and is reported.
  const base = page("<p>aab done. a review.</p>"),
    current = page("<p>aab a review.</p>"),
    incoming = page("<p>aab <b>done.</b> a review.</p>").replace("five", "FIVE").replace("one", "ONE");
  const { changes, dropped } = rebaseWithDrops(base, current, incoming);
  // (Its other changes go in, the one before and the one after.)
  expect(apply(current, changes)).toBe(current.replace("five", "FIVE").replace("one", "ONE"));
  expect(dropped.map((d) => incoming.slice(d.from, d.to))).toEqual(["<b>", "</b>"]);
  expect(dropped.map((d) => d.line)).toEqual([5, 5]);
  // A tag that `incoming` leaves open itself goes in: the page has that one more.
  const open = page("<p>aab <b>done. a review.</p>");
  expect(apply(current, rebase(base, current, open))).toBe(page("<p>aab <b>a review.</p>"));
  expect(looseTags("<P>a <br> <svg/></p>")).toBe(0);
  expect([looseTags("<p>a"), looseTags("a</p>"), looseTags("<hr/h2>"), looseTags("<p>a</p more>"), looseTags("<p>a</h2>")]).toEqual([
    1, 1, 2, 3, 2,
  ]);
});

test("two blocks joined by one person and one of them cut in two by another: no block goes in a paragraph", () => {
  // (The reported case: `<p>one <p>two</p>three four</p>`, with nothing reported. A browser ends the first paragraph
  // at the second one's start, and the last `</p>` makes an empty paragraph.)
  const base = "<p>one two</p><p>three four</p>",
    joined = "<p>one two three four</p>",
    cut = "<p>one</p><p>two</p><p>three four</p>";
  for (const [current, incoming] of [
    [joined, cut],
    [cut, joined],
  ]) {
    const { changes, dropped } = rebaseWithDrops(base, current, incoming, true);
    expect([apply(current, changes), dropped.length]).toEqual(["<p>one</p><p>two three four</p>", 0]);
    expect(apply(current, rebaseOnce(base, current, incoming))).toBe("<p>one</p><p>two three four</p>");
  }
  // A block put in where the other joined has no place left. Where the caller tells its person, it stays out and is
  // reported; where not, it goes in the joined paragraph as before (a change left out there takes typed words with it).
  const put = '<p>one two</p><p class="a">new</p><p>three four</p>';
  const told = rebaseWithDrops(base, joined, put, true);
  expect([apply(joined, told.changes), told.dropped.length]).toEqual([joined, 1]);
  expect(apply(joined, rebaseWithDrops(base, joined, put).changes)).toBe('<p>one two <p class="a">new</p>three four</p>');
  // (A block that starts in a paragraph or a heading is one more loose tag, where the caller asks for them.)
  const nested = "<p>a <p>b</p>c</p>";
  expect([looseTags(nested), looseTags(nested, true), looseTags("<h2>a <p>b</p></h2>", true)]).toEqual([0, 1, 1]);
  expect(looseTags("<div><p>a <b>b</b></p><ul><li><p>c</p></li></ul></div>", true)).toBe(0);
});
