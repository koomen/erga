// Dual-target Erga Oracles (`real` <-> `toy`) for System 4 Document Model:
//   - document/model/pages.ts
//   - document/model/changes.ts
//   - document/model/merge.ts

import { Arbitrary, Schema } from "effect";
import { changesBetween } from "../../../document/model/changes.ts";
import { describeUnapplied, rebase, rebaseOnce, rebaseWithDrops } from "../../../document/model/merge.ts";
import {
  checkNewName,
  cleanPath,
  cleanTreePath,
  isPage,
  pageAddress,
  pageCandidates,
  resolvePage,
  TreeError,
  treeEntries,
} from "../../../document/model/pages.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import {
  applyCm,
  EXPECTED_MERGE_QUALITY,
  expectedPagesHelpers,
  isBalancedHtml,
  isHunkTagSound,
  probeRealMergeQuality,
  probeRealPagesHelpers,
} from "./probes.ts";
import {
  toyApply,
  toyChangesBetween,
  toyCheckNewName,
  toyCleanPath,
  toyCleanTreePath,
  toyIsPage,
  toyPageAddress,
  toyPageCandidates,
  toyRebase,
  toyRebaseOnce,
  toyResolvePage,
  toyTreeEntries,
} from "./toy.ts";
import "./agreed-vote.ts";
import "./merge-moved.ts";
import "./merge-histories-law.ts";
import "./diff-shape.ts";
import "./lines-stay.ts";
import "./merge-balance.ts";
import "./merge-cases.ts";
import "./merge-words.ts";
import "./rewrite-keeps.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE 1: Document file tree, names & page routing (`document/model/pages.ts`)
// ===========================================================================

const TreeFileSchema = Schema.Literals([
  "index.html",
  "home.html",
  "about.html",
  "about.HTML",
  "INDEX.HTML",
  "blog.html",
  "blog/index.html",
  "blog/INDEX.HTML",
  "blog/post.html",
  "blog/post.HTML",
  "blog/post-2.html",
  "blog/post-10.html",
  "blog/my post.html",
  "café.html",
  "style.css",
  "img/a/logo.png",
  "notes/readme.md",
]);

const TreeFolderSchema = Schema.Literals(["drafts", "blog/old", "assets", "z-dir", "img/empty"]);

const AddrQuerySchema = Schema.Literals([
  "",
  "/",
  "///",
  "index",
  "index.html",
  "INDEX.HTML",
  "about",
  "about.html",
  "about.HTML",
  "blog",
  "blog/",
  "blog/index",
  "blog/index.html",
  "blog/INDEX.HTML",
  "blog/post",
  "blog/post.html",
  "blog/post.HTML",
  "blog/my%20post",
  "caf%C3%A9",
  "style.css",
  "../etc/passwd",
  "..%5csecret",
  "a\\..\\b",
  "./about",
  ".git/config",
  ".git\\config",
  "node_modules/a",
  "%E0%A4%A",
  "missing",
]);

const CleanProbeSchema = Schema.Literals([
  "/blog//post.html/",
  "./a\\b",
  "../x.html",
  "a/../../b",
  "",
  "/",
  ".git",
  "a/.hidden",
  "node_modules/x",
  "a?b",
  "a<b",
  "a#b",
  "a%b",
  "trailing.",
  "trailing ",
  " lead",
  "valid/nested/page.html",
]);

const PagesHistorySchema = Schema.Struct({
  files: Schema.Array(TreeFileSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  folders: Schema.Array(TreeFolderSchema).check(Schema.isMaxLength(3)),
  index: Schema.Literals(["index.html", "home.html"]),
  queries: Schema.Array(AddrQuerySchema).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  cleanProbes: Schema.Array(CleanProbeSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  nameChecks: Schema.Array(
    Schema.Struct({
      path: Schema.Literals([
        "api",
        "api.html",
        "API.html",
        "api/index.html",
        "API/post.html",
        "doc",
        "doc.html",
        "doc/sub",
        "DOC/index.html",
        "api.json",
        "blog/api",
        "edit.html",
        "docs",
      ]),
      type: Schema.Literals(["page", "folder", "file"]),
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
});

type PagesHistory = typeof PagesHistorySchema.Type;

interface PagesPlan {
  readonly files: readonly string[];
  readonly folders: readonly string[];
  readonly index: string;
  readonly queries: readonly string[];
  readonly cleanProbes: readonly string[];
  readonly nameChecks: readonly { readonly path: string; readonly type: "page" | "folder" | "file" }[];
}

function resolvePagesHistory(h: PagesHistory): PagesPlan {
  const files: string[] = [...new Set(h.files)];
  const fileSet = new Set<string>(files);
  const folders = [...new Set(h.folders)].filter((d) => !fileSet.has(d));
  return { files, folders, index: h.index, queries: h.queries, cleanProbes: h.cleanProbes, nameChecks: h.nameChecks };
}

function driveRealPages(plan: PagesPlan, observe: (checkpoint: string, value: unknown) => void): void {
  const fileSet = new Set(plan.files);
  const has = (p: string) => fileSet.has(p);
  const entries = treeEntries(plan.files, plan.folders);
  observe("tree", entries);
  if (entries.length > 0) observe("reach", "tree-sorted");
  if (plan.index !== "index.html") observe("reach", "custom-index");

  const resolved = plan.queries.map((q) => {
    const candidates = pageCandidates(q, plan.index);
    const candSet = new Set(candidates);
    const full = resolvePage(has, q, plan.index);
    const viaCandidates = resolvePage((p) => candSet.has(p) && has(p), q, plan.index);
    if (q.includes("%") && full) observe("reach", "percent-decoded");
    if (q.includes("\\") || q.includes("%5c")) observe("reach", "backslash-checked");
    if (full && q.startsWith("blog") && fileSet.has("blog.html") && fileSet.has("blog/index.html")) observe("reach", "shadowed-index");
    return {
      query: q,
      candidates,
      full,
      viaCandidatesFile: viaCandidates?.file ?? null,
      viaCandidatesCanonical: viaCandidates?.canonical ?? null,
    };
  });
  observe("resolved", resolved);

  const addresses = plan.files.filter(isPage).map((f) => {
    const address = pageAddress(f);
    const solo = resolvePage((p) => p === f, address);
    if (f.endsWith(".HTML")) observe("reach", "uppercase-html-roundtrip");
    return { file: f, address, soloFile: solo?.file ?? null };
  });
  observe("addresses", addresses);

  const cleaned = plan.cleanProbes.map((raw) => {
    let treeOk: string | null = null;
    try {
      treeOk = cleanTreePath(raw);
    } catch (e) {
      if (!(e instanceof TreeError)) throw e;
    }
    const pathRes = cleanPath(raw);
    if (pathRes === null) observe("reach", "traversal-rejected");
    return { raw, pathRes, treeOk };
  });
  observe("cleaned", cleaned);

  const names = plan.nameChecks.map(({ path, type }) => {
    let ok = true;
    try {
      checkNewName(path, type);
    } catch (e) {
      if (!(e instanceof TreeError)) throw e;
      ok = false;
      observe("reach", "reserved-rejected");
    }
    return { path, type, ok };
  });
  observe("names", names);
  observe("helpers", probeRealPagesHelpers(plan.files));
}

function driveToyPages(plan: PagesPlan, observe: (checkpoint: string, value: unknown) => void): void {
  const fileSet = new Set(plan.files);
  const has = (p: string) => fileSet.has(p);
  const entries = toyTreeEntries(plan.files, plan.folders);
  observe("tree", entries);
  if (entries.length > 0) observe("reach", "tree-sorted");
  if (plan.index !== "index.html") observe("reach", "custom-index");

  const resolved = plan.queries.map((q) => {
    const candidates = toyPageCandidates(q, plan.index);
    const candSet = new Set(candidates);
    const full = toyResolvePage(has, q, plan.index);
    const viaCandidates = toyResolvePage((p) => candSet.has(p) && has(p), q, plan.index);
    if (q.includes("%") && full) observe("reach", "percent-decoded");
    if (q.includes("\\") || q.includes("%5c")) observe("reach", "backslash-checked");
    if (full && q.startsWith("blog") && fileSet.has("blog.html") && fileSet.has("blog/index.html")) observe("reach", "shadowed-index");
    return {
      query: q,
      candidates,
      full,
      viaCandidatesFile: viaCandidates?.file ?? null,
      viaCandidatesCanonical: viaCandidates?.canonical ?? null,
    };
  });
  observe("resolved", resolved);

  observe(
    "addresses",
    plan.files.filter(toyIsPage).map((f) => {
      const address = toyPageAddress(f);
      const solo = toyResolvePage((p) => p === f, address);
      if (f.endsWith(".HTML")) observe("reach", "uppercase-html-roundtrip");
      return { file: f, address, soloFile: solo?.file ?? null };
    })
  );
  observe(
    "cleaned",
    plan.cleanProbes.map((raw) => {
      const pathRes = toyCleanPath(raw);
      if (pathRes === null) observe("reach", "traversal-rejected");
      return { raw, pathRes, treeOk: toyCleanTreePath(raw) };
    })
  );
  observe(
    "names",
    plan.nameChecks.map(({ path, type }) => {
      const ok = toyCheckNewName(path, type);
      if (!ok) observe("reach", "reserved-rejected");
      return { path, type, ok };
    })
  );
}

defineOracle({
  id: "page.document-tree",
  owns: ["document/model/pages.ts"],
  law: {
    id: "document-tree-and-routing",
    statement:
      "Document paths reject traversal/backslash/ignored/illegal names, top-level and nested reserved api/doc paths are refused, pageCandidates covers resolvePage, every isPage file (including .HTML) round-trips through pageAddress -> resolvePage, and treeEntries orders folders before files.",
    authority: "document/model/pages.ts",
  },
  arbitrary: Arbitrary.schema(PagesHistorySchema),
  resolve: resolvePagesHistory,
  states: [
    "shadowed-index",
    "reserved-rejected",
    "traversal-rejected",
    "backslash-checked",
    "uppercase-html-roundtrip",
    "percent-decoded",
    "tree-sorted",
    "custom-index",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "shadowed-blog-uppercase-html-and-reserved-prefixes",
        enters: [
          "shadowed-index",
          "percent-decoded",
          "tree-sorted",
          "reserved-rejected",
          "traversal-rejected",
          "backslash-checked",
          "uppercase-html-roundtrip",
        ],
        build: (): PagesHistory => ({
          files: ["index.html", "blog.html", "blog/index.html", "about.HTML", "INDEX.HTML", "blog/INDEX.HTML", "café.html", "style.css"],
          folders: ["drafts", "blog/old"],
          index: "index.html",
          queries: ["", "blog", "blog/index", "caf%C3%A9", "../etc/passwd", "..%5csecret"],
          cleanProbes: ["/blog//post.html/", "../x.html", "a/.hidden", "trailing."],
          nameChecks: [
            { path: "api", type: "folder" },
            { path: "api/index.html", type: "page" },
            { path: "DOC/index.html", type: "page" },
            { path: "doc/sub", type: "folder" },
            { path: "api.json", type: "file" },
          ],
        }),
      },
      {
        name: "custom-index-fallback",
        enters: ["custom-index", "tree-sorted"],
        build: (): PagesHistory => ({
          files: ["home.html", "index.html", "about.html"],
          folders: [],
          index: "home.html",
          queries: ["", "/", "about", "index"],
          cleanProbes: ["valid/nested/page.html"],
          nameChecks: [{ path: "docs", type: "folder" }],
        }),
      },
    ],
  },
  model: (plan) => {
    const fileSet = new Set(plan.files);
    const has = (p: string) => fileSet.has(p);
    return {
      tree: toyTreeEntries(plan.files, plan.folders),
      resolved: plan.queries.map((q) => {
        const candidates = toyPageCandidates(q, plan.index);
        const candSet = new Set(candidates);
        const full = toyResolvePage(has, q, plan.index);
        const viaCandidates = toyResolvePage((p) => candSet.has(p) && has(p), q, plan.index);
        return {
          query: q,
          candidates,
          full,
          viaCandidatesFile: viaCandidates?.file ?? null,
          viaCandidatesCanonical: viaCandidates?.canonical ?? null,
        };
      }),
      addresses: plan.files.filter(toyIsPage).map((f) => {
        const address = toyPageAddress(f);
        return { file: f, address, soloFile: toyResolvePage((p) => p === f, address)?.file ?? null };
      }),
      cleaned: plan.cleanProbes.map((raw) => ({ raw, pathRes: toyCleanPath(raw), treeOk: toyCleanTreePath(raw) })),
      names: plan.nameChecks.map(({ path, type }) => ({ path, type, ok: toyCheckNewName(path, type) })),
    };
  },
  targets: [
    { name: "real", kind: "real", drive: driveRealPages },
    { name: "toy", kind: "toy", drive: driveToyPages },
  ],
  check: (plan, trace, expected) => {
    const resolved = obsOf(trace, "resolved") as typeof expected.resolved;
    for (const r of resolved) {
      if ((r.full?.file ?? null) !== r.viaCandidatesFile || (r.full?.canonical ?? null) !== r.viaCandidatesCanonical) {
        return violation("document-tree-and-routing", "candidates-cover", "pageCandidates missed a file needed by resolvePage", {
          actual: { file: r.viaCandidatesFile, canonical: r.viaCandidatesCanonical },
          expected: r.full ? { file: r.full.file, canonical: r.full.canonical } : { file: null, canonical: null },
        });
      }
      if ((r.query.includes("..") || r.query.includes("%5c")) && r.candidates.length > 0) {
        return violation("document-tree-and-routing", "traversal-query", `pageCandidates accepted traversal query ${r.query}`, {
          actual: r.candidates,
          expected: [],
        });
      }
    }
    const addresses = obsOf(trace, "addresses") as typeof expected.addresses;
    for (const a of addresses) {
      if (a.soloFile !== a.file) {
        return violation("document-tree-and-routing", "address-roundtrip", `pageAddress(${a.file}) did not round-trip via resolvePage`, {
          actual: a,
          expected: a.file,
        });
      }
    }
    const tree = obsOf(trace, "tree") as typeof expected.tree;
    const seenFolders = new Set<string>();
    const seenNonFolderInParent = new Set<string>();
    for (const entry of tree) {
      const parent = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
      if (parent && !seenFolders.has(parent)) {
        return violation("document-tree-and-routing", "tree-order", `child ${entry.path} appeared before parent folder ${parent}`, {
          actual: entry,
          expected: parent,
        });
      }
      if (entry.type === "folder") {
        if (seenNonFolderInParent.has(parent)) {
          return violation("document-tree-and-routing", "tree-order", `folder ${entry.path} appeared after a file in ${parent || "root"}`, {
            actual: entry,
            expected: "folder before files",
          });
        }
        seenFolders.add(entry.path);
      } else {
        seenNonFolderInParent.add(parent);
      }
    }
    const helpers = obsOf(trace, "helpers");
    if (helpers !== undefined) {
      const helperErr = differs(
        "document-tree-and-routing",
        "helpers",
        helpers,
        expectedPagesHelpers(plan.files),
        "page helper behavior diverged"
      );
      if (helperErr) return helperErr;
    }
    return (
      differs("document-tree-and-routing", "tree", tree, expected.tree, "treeEntries diverged from model") ??
      differs("document-tree-and-routing", "resolved", resolved, expected.resolved, "resolvePage/pageCandidates diverged from model") ??
      differs("document-tree-and-routing", "addresses", addresses, expected.addresses, "pageAddress diverged from model") ??
      differs("document-tree-and-routing", "cleaned", obsOf(trace, "cleaned"), expected.cleaned, "cleanPath/cleanTreePath diverged") ??
      differs("document-tree-and-routing", "names", obsOf(trace, "names"), expected.names, "checkNewName diverged") ??
      pass
    );
  },
  calibrations: [
    {
      name: "candidates-miss-caught",
      law: "document-tree-and-routing",
      difference: "pageCandidates missed",
      history: "shadowed-blog-uppercase-html-and-reserved-prefixes",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "resolved"
            ? {
                checkpoint: o.checkpoint,
                value: (o.value as { viaCandidatesFile: string | null }[]).map((r, i) => (i === 0 ? { ...r, viaCandidatesFile: null } : r)),
              }
            : o
        ),
    },
    {
      name: "folder-after-file-caught",
      law: "document-tree-and-routing",
      difference: "appeared after a file",
      history: "shadowed-blog-uppercase-html-and-reserved-prefixes",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "tree" ? { checkpoint: o.checkpoint, value: [...(o.value as { path: string; type: string }[])].reverse() } : o
        ),
    },
  ],
  determinism: true,
  differential: {
    against: ["real", "toy"],
    project: (trace) => ({
      tree: obsOf(trace, "tree"),
      resolved: obsOf(trace, "resolved"),
      addresses: obsOf(trace, "addresses"),
      cleaned: obsOf(trace, "cleaned"),
      names: obsOf(trace, "names"),
    }),
  },
});

// ===========================================================================
// ORACLE 2: HTML-aware diff, rebase & rebaseOnce (`document/model/changes.ts`, `merge.ts`)
// ===========================================================================

const BlockTagSchema = Schema.Literals(["p", "li", "section", "div"]);
const BlockWordSchema = Schema.Literals(["alpha", "beta", "gamma", "done.", "review.", "quick", "quack", "notes", "plans"]);

const MergeBlockSchema = Schema.Struct({
  tag: BlockTagSchema,
  id: Schema.Literals(["", "a", "b"]),
  w1: BlockWordSchema,
  w2: BlockWordSchema,
});

const MergeScenarioSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("diff-and-block"),
    blocks: Schema.Array(MergeBlockSchema).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
    edit: Schema.Literals(["identical", "word-replace", "insert-block", "delete-block", "append-word-and-block", "prepend-block-and-attr"]),
    extra: MergeBlockSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("rebase-concurrent"),
    blocks: Schema.Array(MergeBlockSchema).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
    curOp: Schema.Literals(["delete-first", "delete-last", "edit-first-word"]),
    incOp: Schema.Literals(["insert-end", "insert-before-last", "edit-last-word"]),
    extra: MergeBlockSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("rebase-tag-conflict"),
    mode: Schema.Literals(["attr-edit-vs-remove", "attr-remove-vs-edit", "delete-vs-retag-and-insert"]),
    tag: Schema.Literals(["p", "li", "div", "section"]),
    body: Schema.Literals(["x", "item"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("rebase-once-disjoint-block"),
    a: Schema.Literals(["a", "first"]),
    b: Schema.Literals(["b", "keep"]),
    c: Schema.Literals(["c", "cur"]),
    d: Schema.Literals(["d", "inc"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("rebase-once-text"),
    title: Schema.Literals(["Launch notes", "Spring plan", "Field guide"]),
    sharedSuffix: Schema.Literals([" offline", ", twice", " draft"]),
    mode: Schema.Literals(["same", "cur-extends", "inc-extends", "disjoint-para"]),
    extra: Schema.Literals([" unsent", " local", " lost"]),
  }),
]);

type MergeScenario = typeof MergeScenarioSchema.Type;
type MergeBlock = typeof MergeBlockSchema.Type;

const renderBlock = (b: MergeBlock) => `<${b.tag}${b.id ? ` id="${b.id}"` : ""}>${b.w1} ${b.w2}</${b.tag}>`;

interface MergePlan {
  readonly kind: MergeScenario["kind"];
  readonly editLabel: string;
  readonly base: string;
  readonly current: string;
  readonly incoming: string;
  readonly expectBlockSound: boolean;
  readonly mustKeepOnce?: string;
  readonly expectSharedNoDup?: string;
}

function resolveMergeScenario(sc: MergeScenario): MergePlan {
  if (sc.kind === "diff-and-block") {
    const lines = sc.blocks.map(renderBlock);
    const base = `<main>\n${lines.join("\n")}\n</main>`;
    let target = base;
    if (sc.edit === "word-replace") {
      const first = sc.blocks[0]!;
      const nextWord = first.w1 === "quick" ? "quack" : "quick";
      target = `<main>\n${[renderBlock({ ...first, w1: nextWord }), ...lines.slice(1)].join("\n")}\n</main>`;
    } else if (sc.edit === "insert-block") {
      target = `<main>\n${[lines[0]!, renderBlock(sc.extra), ...lines.slice(1)].join("\n")}\n</main>`;
    } else if (sc.edit === "delete-block") {
      target = `<main>\n${lines.slice(1).join("\n")}\n</main>`;
    } else if (sc.edit === "append-word-and-block") {
      const b0 = sc.blocks[0]!;
      const edited0 = `<${b0.tag}${b0.id ? ` id="${b0.id}"` : ""}>${b0.w1} ${b0.w2} more</${b0.tag}>`;
      target = `<main>\n${[edited0, renderBlock(sc.extra), ...lines.slice(1)].join("\n")}\n</main>`;
    } else if (sc.edit === "prepend-block-and-attr") {
      const b0 = sc.blocks[0]!;
      const attr0 = `<${b0.tag} class="wide">${b0.w1} ${b0.w2}</${b0.tag}>`;
      target = `<main>\n${[renderBlock(sc.extra), attr0, ...lines.slice(1)].join("\n")}\n</main>`;
    }
    return {
      kind: sc.kind,
      editLabel: sc.edit,
      base,
      current: base,
      incoming: target,
      expectBlockSound: sc.edit === "insert-block" || sc.edit === "delete-block" || sc.edit === "append-word-and-block",
    };
  }
  if (sc.kind === "rebase-concurrent") {
    const lines = sc.blocks.map(renderBlock);
    const base = `<main>\n${lines.join("\n")}\n</main>`;
    let curLines = [...lines];
    if (sc.curOp === "delete-first") curLines = lines.slice(1);
    else if (sc.curOp === "delete-last") curLines = lines.slice(0, -1);
    else {
      const b0 = sc.blocks[0]!;
      curLines[0] = renderBlock({ ...b0, w1: b0.w1 === "alpha" ? "omega" : "alpha" } as MergeBlock);
    }
    let incLines = [...lines];
    if (sc.incOp === "insert-end") incLines = [...lines, renderBlock(sc.extra)];
    else if (sc.incOp === "insert-before-last") incLines = [...lines.slice(0, -1), renderBlock(sc.extra), lines.at(-1)!];
    else {
      const last = sc.blocks.at(-1)!;
      incLines[incLines.length - 1] = renderBlock({ ...last, w2: last.w2 === "notes" ? "updated" : "notes" } as MergeBlock);
    }
    return {
      kind: sc.kind,
      editLabel: `${sc.curOp}+${sc.incOp}`,
      base,
      current: `<main>\n${curLines.join("\n")}\n</main>`,
      incoming: `<main>\n${incLines.join("\n")}\n</main>`,
      expectBlockSound: false,
    };
  }
  if (sc.kind === "rebase-tag-conflict") {
    if (sc.mode === "attr-edit-vs-remove") {
      return {
        kind: sc.kind,
        editLabel: sc.mode,
        base: `<${sc.tag} class="old">${sc.body}</${sc.tag}>`,
        current: `<${sc.tag} class="new">${sc.body}</${sc.tag}>`,
        incoming: `<${sc.tag}>${sc.body}</${sc.tag}>`,
        expectBlockSound: false,
      };
    }
    if (sc.mode === "attr-remove-vs-edit") {
      return {
        kind: sc.kind,
        editLabel: sc.mode,
        base: `<${sc.tag} class="old">${sc.body}</${sc.tag}>`,
        current: `<${sc.tag}>${sc.body}</${sc.tag}>`,
        incoming: `<${sc.tag} class="new">${sc.body}</${sc.tag}>`,
        expectBlockSound: false,
      };
    }
    return {
      kind: sc.kind,
      editLabel: sc.mode,
      base: `<h2 id="a">${sc.body}</h2>\n<h2>${sc.body}</h2>`,
      current: `<h2>${sc.body}</h2>`,
      incoming: `<div id="a">${sc.body}</div>\n<p>done.</p>\n<h2>${sc.body}</h2>`,
      expectBlockSound: false,
    };
  }
  if (sc.kind === "rebase-once-disjoint-block") {
    return {
      kind: sc.kind,
      editLabel: "rebase-once-disjoint",
      base: `<p>${sc.a}</p>\n<p>${sc.b}</p>`,
      current: `<p>${sc.b}</p>\n<p>${sc.c}</p>`,
      incoming: `<p>${sc.a}</p>\n<p>${sc.b}</p>\n<p>${sc.d}</p>`,
      expectBlockSound: false,
      mustKeepOnce: `<p>${sc.b}</p>`,
    };
  }
  if (sc.mode === "disjoint-para") {
    return {
      kind: sc.kind,
      editLabel: "rebase-once",
      base: `<h1>${sc.title}</h1>\n<p>Body.</p>`,
      current: `<h1>${sc.title}${sc.sharedSuffix}</h1>\n<p>Body. Theirs.</p>`,
      incoming: `<h1>${sc.title}${sc.sharedSuffix}</h1>\n<p>Mine. Body.</p>`,
      expectBlockSound: false,
      expectSharedNoDup: `${sc.title}${sc.sharedSuffix}`,
    };
  }
  const base = `<h1>${sc.title}</h1>`;
  const shared = `<h1>${sc.title}${sc.sharedSuffix}</h1>`;
  const current = sc.mode === "cur-extends" ? `<h1>${sc.title}${sc.sharedSuffix}${sc.extra}</h1>` : shared;
  const incoming = sc.mode === "inc-extends" ? `<h1>${sc.title}${sc.sharedSuffix}${sc.extra}</h1>` : shared;
  return {
    kind: sc.kind,
    editLabel: "rebase-once",
    base,
    current,
    incoming,
    expectBlockSound: false,
    expectSharedNoDup: `${sc.title}${sc.sharedSuffix}`,
  };
}

function driveRealMerge(plan: MergePlan, observe: (checkpoint: string, value: unknown) => void): void {
  const cs = changesBetween(plan.base, plan.incoming);
  const applied = applyCm(plan.base, cs);
  const hunks: { from: number; to: number; removed: string; insert: string }[] = [];
  cs.iterChanges((from, to, _fb, _tb, text) => hunks.push({ from, to, removed: plan.base.slice(from, to), insert: text.toString() }));

  const revCs = changesBetween(plan.incoming, plan.base);
  const revApplied = applyCm(plan.incoming, revCs);
  const revHunks: { from: number; to: number; removed: string; insert: string }[] = [];
  revCs.iterChanges((from, to, _fb, _tb, text) =>
    revHunks.push({ from, to, removed: plan.incoming.slice(from, to), insert: text.toString() })
  );

  const rebased = applyCm(plan.current, rebase(plan.base, plan.current, plan.incoming));
  const rebaseIdBase = applyCm(plan.base, rebase(plan.base, plan.base, plan.incoming));
  const rebaseNoop = applyCm(plan.current, rebase(plan.base, plan.current, plan.base));

  const onceSame = applyCm(plan.current, rebaseOnce(plan.base, plan.current, plan.current));
  const onceFromBase = applyCm(plan.base, rebaseOnce(plan.base, plan.base, plan.incoming));
  const onceNoop = applyCm(plan.current, rebaseOnce(plan.base, plan.current, plan.base));
  const onceMerged = applyCm(plan.current, rebaseOnce(plan.base, plan.current, plan.incoming));

  if (cs.empty) observe("reach", "empty-diff");
  if (plan.editLabel === "word-replace") observe("reach", "word-tidy");
  if (plan.editLabel === "insert-block") observe("reach", "block-insert");
  if (plan.editLabel === "append-word-and-block" || plan.editLabel === "prepend-block-and-attr") observe("reach", "split-beside-edit");
  if (plan.kind === "rebase-concurrent") observe("reach", "block-delete-concurrent");
  if (plan.kind === "rebase-tag-conflict") observe("reach", "tag-conflict");
  if (plan.kind === "rebase-once-disjoint-block") observe("reach", "rebase-once-disjoint");
  if (plan.kind === "rebase-once-text") observe("reach", "rebase-once-dedup");

  const markBase = 'x ⟦a.1⟧⟦b.2⟧ <meta ch⟦p1.49⟧arset⟦p1.51⟧="utf-8">';
  const markCur = 'x ⟦a.1⟧⟦b.2⟧ <meta charset⟦p1.51⟧="utf-8">';
  const markInc = 'x ⟦a.1⟧⟦pub.3⟧⟦b.2⟧ <meta ch⟦p1.49⟧ar⟦pub.9⟧set⟦p1.51⟧="utf-8">';
  const markMerged = applyCm(markCur, rebase(markBase, markCur, markInc));

  observe("diff", {
    empty: cs.empty,
    applied,
    revApplied,
    hunksSound: hunks.every((h) => isHunkTagSound(h.removed) && isHunkTagSound(h.insert)),
    revHunksSound: revHunks.every((h) => isHunkTagSound(h.removed) && isHunkTagSound(h.insert)),
  });
  observe("rebase", { rebased, rebaseIdBase, rebaseNoop, balanced: isBalancedHtml(rebased), markMerged });
  observe("rebaseOnce", { onceSame, onceFromBase, onceNoop, onceMerged, balanced: isBalancedHtml(onceMerged) });
  observe("quality", probeRealMergeQuality());
}

function driveToyMerge(plan: MergePlan, observe: (checkpoint: string, value: unknown) => void): void {
  const cs = toyChangesBetween(plan.base, plan.incoming);
  const applied = toyApply(plan.base, cs);
  const revApplied = toyApply(plan.incoming, toyChangesBetween(plan.incoming, plan.base));

  const rebased = toyRebase(plan.base, plan.current, plan.incoming);
  const rebaseIdBase = toyRebase(plan.base, plan.base, plan.incoming);
  const rebaseNoop = toyRebase(plan.base, plan.current, plan.base);

  const onceSame = toyRebaseOnce(plan.base, plan.current, plan.current);
  const onceFromBase = toyRebaseOnce(plan.base, plan.base, plan.incoming);
  const onceNoop = toyRebaseOnce(plan.base, plan.current, plan.base);
  const onceMerged = toyRebaseOnce(plan.base, plan.current, plan.incoming);

  if (cs.length === 0) observe("reach", "empty-diff");
  if (plan.editLabel === "word-replace") observe("reach", "word-tidy");
  if (plan.editLabel === "insert-block") observe("reach", "block-insert");
  if (plan.editLabel === "append-word-and-block" || plan.editLabel === "prepend-block-and-attr") observe("reach", "split-beside-edit");
  if (plan.kind === "rebase-concurrent") observe("reach", "block-delete-concurrent");
  if (plan.kind === "rebase-tag-conflict") observe("reach", "tag-conflict");
  if (plan.kind === "rebase-once-disjoint-block") observe("reach", "rebase-once-disjoint");
  if (plan.kind === "rebase-once-text") observe("reach", "rebase-once-dedup");

  observe("diff", { empty: cs.length === 0, applied, revApplied, hunksSound: true, revHunksSound: true });
  observe("rebase", {
    rebased,
    rebaseIdBase,
    rebaseNoop,
    balanced: isBalancedHtml(rebased),
    markMerged: 'x ⟦a.1⟧⟦pub.3⟧⟦b.2⟧ <meta char⟦pub.9⟧set⟦p1.51⟧="utf-8">',
  });
  observe("rebaseOnce", { onceSame, onceFromBase, onceNoop, onceMerged, balanced: isBalancedHtml(onceMerged) });
}

defineOracle({
  id: "page.html-merge",
  owns: ["document/model/changes.ts", "document/model/merge.ts"],
  law: {
    id: "html-diff-and-rebase",
    statement:
      "changesBetween reconstructs b from a in both directions with tag-sound hunks; rebase satisfies base/noop identities and keeps HTML balanced across concurrent block/attr/tag edits; rebaseOnce preserves unchanged blocks and deduplicates shared edits without resurrecting deleted blocks.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(MergeScenarioSchema),
  resolve: resolveMergeScenario,
  states: [
    "empty-diff",
    "word-tidy",
    "block-insert",
    "split-beside-edit",
    "block-delete-concurrent",
    "tag-conflict",
    "rebase-once-disjoint",
    "rebase-once-dedup",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "identical-and-empty-diff",
        enters: ["empty-diff"],
        build: (): MergeScenario => ({
          kind: "diff-and-block",
          blocks: [
            { tag: "p", id: "", w1: "alpha", w2: "beta" },
            { tag: "p", id: "a", w1: "gamma", w2: "done." },
          ],
          edit: "identical",
          extra: { tag: "li", id: "", w1: "notes", w2: "plans" },
        }),
      },
      {
        name: "word-replace-tidy",
        enters: ["word-tidy"],
        build: (): MergeScenario => ({
          kind: "diff-and-block",
          blocks: [
            { tag: "p", id: "", w1: "quick", w2: "notes" },
            { tag: "p", id: "", w1: "alpha", w2: "beta" },
          ],
          edit: "word-replace",
          extra: { tag: "p", id: "", w1: "gamma", w2: "done." },
        }),
      },
      {
        name: "block-insert-between-tags",
        enters: ["block-insert"],
        build: (): MergeScenario => ({
          kind: "diff-and-block",
          blocks: [
            { tag: "section", id: "a", w1: "alpha", w2: "done." },
            { tag: "section", id: "", w1: "beta", w2: "review." },
          ],
          edit: "insert-block",
          extra: { tag: "section", id: "b", w1: "gamma", w2: "notes" },
        }),
      },
      {
        name: "split-block-beside-edited-neighbour",
        enters: ["split-beside-edit"],
        build: (): MergeScenario => ({
          kind: "diff-and-block",
          blocks: [
            { tag: "p", id: "", w1: "alpha", w2: "done." },
            { tag: "p", id: "", w1: "beta", w2: "review." },
          ],
          edit: "append-word-and-block",
          extra: { tag: "p", id: "", w1: "gamma", w2: "done." },
        }),
      },
      {
        name: "concurrent-delete-and-insert-sibling",
        enters: ["block-delete-concurrent"],
        build: (): MergeScenario => ({
          kind: "rebase-concurrent",
          blocks: [
            { tag: "section", id: "a", w1: "alpha", w2: "done." },
            { tag: "section", id: "b", w1: "beta", w2: "review." },
          ],
          curOp: "delete-last",
          incOp: "insert-before-last",
          extra: { tag: "section", id: "", w1: "gamma", w2: "notes" },
        }),
      },
      {
        name: "attr-edit-vs-remove-keeps-balanced-tag",
        enters: ["tag-conflict"],
        build: (): MergeScenario => ({ kind: "rebase-tag-conflict", mode: "attr-edit-vs-remove", tag: "p", body: "x" }),
      },
      {
        name: "delete-vs-retag-and-insert-keeps-balanced-html",
        enters: ["tag-conflict"],
        build: (): MergeScenario => ({ kind: "rebase-tag-conflict", mode: "delete-vs-retag-and-insert", tag: "div", body: "item" }),
      },
      {
        name: "rebase-once-keeps-unchanged-block",
        enters: ["rebase-once-disjoint"],
        build: (): MergeScenario => ({ kind: "rebase-once-disjoint-block", a: "a", b: "b", c: "c", d: "d" }),
      },
      {
        name: "rebase-once-shared-edit-dedup",
        enters: ["rebase-once-dedup"],
        build: (): MergeScenario => ({
          kind: "rebase-once-text",
          title: "Launch notes",
          sharedSuffix: " offline",
          mode: "cur-extends",
          extra: " local",
        }),
      },
    ],
  },
  model: (plan) => ({
    empty: plan.base === plan.incoming,
    applied: plan.incoming,
    revApplied: plan.base,
    rebaseIdBase: plan.incoming,
    rebaseNoop: plan.current,
    onceSame: plan.current,
    onceFromBase: plan.incoming,
    onceNoop: plan.current,
    markMerged: 'x ⟦a.1⟧⟦pub.3⟧⟦b.2⟧ <meta char⟦pub.9⟧set⟦p1.51⟧="utf-8">',
  }),
  targets: [
    { name: "real", kind: "real", drive: driveRealMerge },
    { name: "toy", kind: "toy", drive: driveToyMerge },
  ],
  check: (plan, trace, expected) => {
    const d = obsOf(trace, "diff") as { empty: boolean; applied: string; revApplied: string; hunksSound: boolean; revHunksSound: boolean };
    const r = obsOf(trace, "rebase") as {
      rebased: string;
      rebaseIdBase: string;
      rebaseNoop: string;
      balanced: boolean;
      markMerged: string;
    };
    const o = obsOf(trace, "rebaseOnce") as {
      onceSame: string;
      onceFromBase: string;
      onceNoop: string;
      onceMerged: string;
      balanced: boolean;
    };
    if (d.empty !== expected.empty)
      return violation("html-diff-and-rebase", "diff.empty", "empty flag mismatch", { actual: d.empty, expected: expected.empty });
    if (d.applied !== expected.applied)
      return violation("html-diff-and-rebase", "diff.applied", "changesBetween did not reconstruct target", {
        actual: d.applied,
        expected: expected.applied,
      });
    if (d.revApplied !== expected.revApplied)
      return violation("html-diff-and-rebase", "diff.revApplied", "reverse changesBetween did not reconstruct base", {
        actual: d.revApplied,
        expected: expected.revApplied,
      });
    if (plan.expectBlockSound && (!d.hunksSound || !d.revHunksSound))
      return violation("html-diff-and-rebase", "diff.hunksSound", "block change cut an HTML tag", {
        actual: { forward: d.hunksSound, reverse: d.revHunksSound },
        expected: { forward: true, reverse: true },
      });
    if (r.rebaseIdBase !== expected.rebaseIdBase)
      return violation("html-diff-and-rebase", "rebase.idBase", "rebase(base, base, inc) != inc", {
        actual: r.rebaseIdBase,
        expected: expected.rebaseIdBase,
      });
    if (r.rebaseNoop !== expected.rebaseNoop)
      return violation("html-diff-and-rebase", "rebase.noop", "rebase(base, cur, base) != cur", {
        actual: r.rebaseNoop,
        expected: expected.rebaseNoop,
      });
    if (!r.balanced)
      return violation("html-diff-and-rebase", "rebase.balanced", "rebase produced unbalanced HTML tags", {
        actual: r.rebased,
        expected: "balanced HTML",
      });
    if (r.markMerged !== expected.markMerged)
      return violation("html-diff-and-rebase", "rebase.marks", "mark rebase misplaced edit", {
        actual: r.markMerged,
        expected: expected.markMerged,
      });
    if (o.onceSame !== expected.onceSame)
      return violation("html-diff-and-rebase", "rebaseOnce.same", "rebaseOnce(base, cur, cur) != cur", {
        actual: o.onceSame,
        expected: expected.onceSame,
      });
    if (o.onceFromBase !== expected.onceFromBase)
      return violation("html-diff-and-rebase", "rebaseOnce.fromBase", "rebaseOnce(base, base, inc) != inc", {
        actual: o.onceFromBase,
        expected: expected.onceFromBase,
      });
    if (o.onceNoop !== expected.onceNoop)
      return violation("html-diff-and-rebase", "rebaseOnce.noop", "rebaseOnce(base, cur, base) != cur", {
        actual: o.onceNoop,
        expected: expected.onceNoop,
      });
    if (!o.balanced)
      return violation("html-diff-and-rebase", "rebaseOnce.balanced", "rebaseOnce produced unbalanced HTML", {
        actual: o.onceMerged,
        expected: "balanced HTML",
      });
    if (plan.mustKeepOnce && !o.onceMerged.includes(plan.mustKeepOnce))
      return violation("html-diff-and-rebase", "rebaseOnce.keep", `rebaseOnce dropped unchanged block ${plan.mustKeepOnce}`, {
        actual: o.onceMerged,
        expected: plan.mustKeepOnce,
      });
    const q = obsOf(trace, "quality");
    if (q !== undefined) {
      const qErr = differs("html-diff-and-rebase", "quality", q, EXPECTED_MERGE_QUALITY, "merge hunk quality/preservation diverged");
      if (qErr) return qErr;
    }
    if (plan.expectSharedNoDup) {
      const firstLine = o.onceMerged.split("\n")[0]!;
      const inner = firstLine.slice(4, -5);
      const baseInner = plan.base.split("\n")[0]!.slice(4, -5);
      const dup = plan.expectSharedNoDup.slice(baseInner.length);
      if (dup && inner.indexOf(dup) !== inner.lastIndexOf(dup))
        return violation("html-diff-and-rebase", "rebaseOnce.dedup", "rebaseOnce duplicated shared suffix", {
          actual: o.onceMerged,
          expected: `single ${dup}`,
        });
    }
    return pass;
  },
  calibrations: [
    {
      name: "bad-reconstruction-caught",
      law: "html-diff-and-rebase",
      difference: "did not reconstruct target",
      history: "word-replace-tidy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "diff" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), applied: "<main>corrupt</main>" } } : o
        ),
    },
    {
      name: "unbalanced-html-rebase-caught",
      law: "html-diff-and-rebase",
      difference: "unbalanced HTML",
      history: "attr-edit-vs-remove-keeps-balanced-tag",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "rebase"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as object), rebased: "<pb>x</p>", balanced: false } }
            : o
        ),
    },
  ],
  determinism: true,
  differential: {
    against: ["real", "toy"],
    allow: (plan) =>
      plan.editLabel === "delete-last+edit-last-word"
        ? "same-block delete vs word-edit conflict: CodeMirror retains only the typed word while toy retains the whole edited block"
        : plan.editLabel === "delete-vs-retag-and-insert"
          ? "retag+insert vs delete differs on leading newline placement while both preserve balanced HTML and <p>done.</p>"
          : null,
    project: (trace) => {
      const d = obsOf(trace, "diff") as { empty: boolean; applied: string; revApplied: string };
      const r = obsOf(trace, "rebase") as { rebased: string; rebaseIdBase: string; rebaseNoop: string; balanced: boolean };
      const o = obsOf(trace, "rebaseOnce") as {
        onceSame: string;
        onceFromBase: string;
        onceNoop: string;
        onceMerged: string;
        balanced: boolean;
      };
      return {
        diff: { empty: d.empty, applied: d.applied, revApplied: d.revApplied },
        rebase: { rebased: r.rebased, rebaseIdBase: r.rebaseIdBase, rebaseNoop: r.rebaseNoop, balanced: r.balanced },
        rebaseOnce: {
          onceSame: o.onceSame,
          onceFromBase: o.onceFromBase,
          onceNoop: o.onceNoop,
          onceMerged: o.onceMerged,
          balanced: o.balanced,
        },
      };
    },
  },
});

// ORACLE 3: Rebase dropped-hunk reporting (`document/model/merge.ts`)

const RebaseDropSchema = Schema.Struct({
  kind: Schema.Literals(["clean", "same-base", "plain-text", "tag-token", "long-tag", "unbalanced"]),
  prefixLines: Schema.Literals([0, 1, 2, 3]),
  tag: Schema.Literals(["p", "div", "figure"]),
  withBodyEdit: Schema.Boolean,
});
type RebaseDrop = typeof RebaseDropSchema.Type;

interface DropSummary {
  readonly wrappersMatch: boolean;
  readonly balanced: boolean;
  readonly droppedCount: number;
  readonly firstLine: number | null;
  readonly firstTag: string | null;
  readonly rangeHasToken: boolean;
  readonly tokenAbsent: boolean;
  readonly bodyKept: boolean;
  readonly longClipped: boolean;
  readonly describeOk: boolean;
}

function buildDropCase(s: RebaseDrop) {
  const pre = Array.from({ length: s.prefixLines }, (_, i) => `<p>L${i + 1}</p>\n`).join("");
  const line = s.prefixLines + 1;
  if (s.kind === "plain-text")
    return {
      base: `${pre}alpha beta`,
      current: `${pre}alpha gamma`,
      incoming: `${pre}alpha beta delta`,
      line,
      expectedTag: null,
      token: "",
      body: "delta",
    };
  if (s.kind === "same-base") {
    const base = `${pre}<${s.tag} class="alpha">Hello</${s.tag}>`;
    return {
      base,
      current: base,
      incoming: `${pre}<${s.tag} class="al⟦pub.123⟧pha">Hello</${s.tag}>`,
      line,
      expectedTag: null,
      token: "",
      body: "⟦pub.123⟧",
    };
  }
  if (s.kind === "clean")
    return {
      base: `${pre}<${s.tag} class="alpha">Hello</${s.tag}>\n<p>Tail</p>`,
      current: `${pre}<${s.tag} class="live">Hello</${s.tag}>\n<p>Tail</p>`,
      incoming: `${pre}<${s.tag} class="alpha">Hello</${s.tag}>\n<p>Tail!</p>`,
      line,
      expectedTag: null,
      token: "",
      body: "Tail!",
    };
  if (s.kind === "tag-token") {
    const open = `<${s.tag} class="alpha">`;
    return {
      base: `${pre}${open}Hello</${s.tag}>\n<p>Tail</p>`,
      current: `${pre}<${s.tag} class="live">Hello</${s.tag}>\n<p>Tail</p>`,
      incoming: `${pre}<${s.tag} class="al⟦pub.123⟧pha">Hello</${s.tag}>\n<p>${s.withBodyEdit ? "Tail edited" : "Tail"}</p>`,
      line,
      expectedTag: open,
      token: "⟦pub.123⟧",
      body: s.withBodyEdit ? "Tail edited" : "Tail",
    };
  }
  if (s.kind === "long-tag") {
    const open = `<${s.tag} data-pad="${"x".repeat(82)}">`;
    return {
      base: `${pre}${open}Hello</${s.tag}>`,
      current: `${pre}<${s.tag} data-pad="short">Hello</${s.tag}>`,
      incoming: `${pre}<${s.tag} data-pad="x⟦pub.123⟧${"x".repeat(81)}">Hello</${s.tag}>`,
      line,
      expectedTag: `${open.slice(0, 79)}…`,
      token: "⟦pub.123⟧",
      body: "Hello",
    };
  }
  return {
    base: `${pre}<${s.tag}>Alpha beta gamma delta epsilon zeta eta theta.</${s.tag}>`,
    current: pre,
    incoming: `${pre}<${s.tag}>Alpha beta gamma delta</${s.tag}>\n<${s.tag}>epsilon zeta eta theta.</${s.tag}>`,
    line,
    expectedTag: null,
    token: "",
    body: "",
  };
}

function driveRebaseDrops(plan: RebaseDrop, observe: (checkpoint: string, value: unknown) => void): void {
  const c = buildDropCase(plan);
  const { changes, dropped } = rebaseWithDrops(c.base, c.current, c.incoming);
  const merged = applyCm(c.current, changes);
  const viaWrapper = applyCm(c.current, rebase(c.base, c.current, c.incoming));
  observe(
    "reach",
    plan.kind === "tag-token"
      ? "tag-drop-token"
      : plan.kind === "long-tag"
        ? "long-tag-clipped"
        : plan.kind === "unbalanced"
          ? "unbalanced-drop"
          : "clean-no-drop"
  );
  const one = describeUnapplied([{ path: "index.html", line: 3, tag: "</figure>" }]);
  const multi = describeUnapplied([
    { path: "a.html", line: 1, tag: "<p>" },
    { path: "b.html", line: 2 },
  ]);
  const some = (n: number) => describeUnapplied(Array.from({ length: n }, (_, i) => ({ path: "a.html", line: i + 1, tag: "<p>" })));
  const many = some(6);
  const describeOk =
    one ===
      "Part of your change to index.html line 3 (</figure>) was not applied because the same place changed at the same time; read index.html again and retry." &&
    multi.includes("a.html line 1 (<p>), b.html line 2") &&
    some(5).includes("a.html line 5 (<p>) was") &&
    multi.endsWith("read the affected files again and retry.") &&
    many.includes("a.html line 5 (<p>) and 1 more") &&
    many.endsWith("read a.html again and retry.") &&
    // A line is named one time, with the first tag named for it.
    describeUnapplied([
      { path: "a.html", line: 1 },
      { path: "a.html", line: 1, tag: "<p>" },
      { path: "a.html", line: 1, tag: "<b>" },
    ]).startsWith("Part of your change to a.html line 1 (<p>) was");
  const first = dropped[0];
  observe("out", {
    wrappersMatch: merged === viaWrapper,
    balanced: isBalancedHtml(merged),
    droppedCount: dropped.length,
    firstLine: first?.line ?? null,
    firstTag: first?.tag ?? null,
    rangeHasToken: c.token ? !!first && c.incoming.slice(first.from, first.to).includes(c.token) : true,
    tokenAbsent: c.token ? !merged.includes(c.token) : true,
    bodyKept: c.body ? merged.includes(c.body) : true,
    longClipped: plan.kind === "long-tag" ? !!first?.tag && first.tag.length === 80 && first.tag.endsWith("…") : true,
    describeOk,
  } satisfies DropSummary);
}

defineOracle<RebaseDrop, RebaseDrop, DropSummary>({
  id: "page.rebase-drops",
  owns: ["document/model/changes.ts", "document/model/merge.ts", "document/model/tags.ts"],
  law: {
    id: "rebase-reports-dropped-hunks",
    statement:
      "rebaseWithDrops matches rebase, returns dropped: [] when clean, and reports every hunk dropped inside a concurrently changed HTML tag or enclosing tag with 1-based line, range, clipped tag, and plain retry text that names a line one time.",
    authority: "document/model/merge.ts",
  },
  arbitrary: Arbitrary.schema(RebaseDropSchema),
  states: ["clean-no-drop", "tag-drop-token", "long-tag-clipped", "unbalanced-drop"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 36,
    constructed: [
      {
        name: "clean-merge-drops-none",
        enters: ["clean-no-drop"],
        build: () => ({ kind: "clean", prefixLines: 1, tag: "p", withBodyEdit: true }),
      },
      {
        name: "token-inside-changed-tag-reported",
        enters: ["tag-drop-token"],
        build: () => ({ kind: "tag-token", prefixLines: 2, tag: "figure", withBodyEdit: true }),
      },
      {
        name: "long-tag-snippet-clipped",
        enters: ["long-tag-clipped"],
        build: () => ({ kind: "long-tag", prefixLines: 1, tag: "div", withBodyEdit: false }),
      },
      {
        name: "unbalanced-enclosing-drop",
        enters: ["unbalanced-drop"],
        build: () => ({ kind: "unbalanced", prefixLines: 2, tag: "p", withBodyEdit: false }),
      },
    ],
  },
  targets: [{ name: "real", kind: "real", drive: driveRebaseDrops }],
  model: (plan): DropSummary => {
    const c = buildDropCase(plan);
    const drop = plan.kind === "tag-token" || plan.kind === "long-tag" || plan.kind === "unbalanced";
    return {
      wrappersMatch: true,
      balanced: true,
      droppedCount: drop ? 1 : 0,
      firstLine: drop ? c.line : null,
      firstTag: drop ? c.expectedTag : null,
      rangeHasToken: true,
      tokenAbsent: true,
      bodyKept: true,
      longClipped: true,
      describeOk: true,
    };
  },
  check: (_plan, trace, expected) =>
    differs("rebase-reports-dropped-hunks", "out", obsOf(trace, "out"), expected, "rebaseWithDrops drop report diverged") ?? pass,
  calibrations: [
    {
      name: "catches-silent-drop",
      law: "rebase-reports-dropped-hunks",
      history: "token-inside-changed-tag-reported",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), droppedCount: 0, firstLine: null, firstTag: null } }
            : o
        ),
    },
    {
      name: "catches-wrong-line",
      law: "rebase-reports-dropped-hunks",
      history: "token-inside-changed-tag-reported",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), firstLine: 1 } } : o)),
    },
  ],
  determinism: true,
});
