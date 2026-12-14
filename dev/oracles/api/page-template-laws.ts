// A template's page added to a document that exists (law page-from-template; the editor's `new` with a template:
// server/operations/editor.ts, server/documents/template-page.ts). A small model of Ada's document, her own one-page
// template (a page and its api.js), the built-in Design Board, an admin's standard template, a template of two pages,
// and what Bob, and an agent with a token of Ada's document alone, may do with each, beside a real server. It copies
// files into a person's document, so a wrong answer writes over their work, or copies to them what they may not read:
//   - only one who may edit the document adds a page to it;
//   - a template document is copied only by one who may open it; a built-in one by anyone; a standard one by anyone
//     signed in, also one who may not open it (Bob, Dee's), but never with a token of one document, which opens no
//     other document;
//   - a template of more than one page, an unknown template, or a path that is taken adds nothing;
//   - else the page is at the path, with the template's API beside it under a free name (api.js, then api-2.js...),
//     which the page's erga-api meta names; no file the document had changes, and nothing else is added.
//
// Survivors: none in server/documents/template-page.ts (gaps.ts: 85 faults, 83 killed, 2 uncovered that no type check
// lets through: a string minus a string). In server/operations/editor.ts's pageFromTemplate, 6, none of them an access
// check:
//   - Effect.all's concurrency "unbounded" → "": the two reads run one after the other, slower, with the same answer;
//   - if (!start), if (!tree), if (r.refused.length): a template whose files are gone (a release without its
//     templates.json), a document whose files are gone, a write the document refuses: no test server has them;
//   - if (tree.single): a document that is one file from disk, which only a bridge serves;
//   - after?.entries ?? tree.entries: the tree read again after the write fails only for a document just removed.

import { Arbitrary, Effect, Schema } from "effect";
import { mint, person, server, tool } from "../../../tests/helpers/app.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { disposeServer } from "./fixtures.ts";
import { placeTemplatePage } from "../../../server/documents/template-page.ts";
import type { FileData } from "../../../document/life/document.ts";

const LAW = "page-from-template";
const Role = Schema.Literals(["editor", "viewer"]);
const Template = Schema.Literals(["design-board", "own", "standard", "two-pages", "nope"]);
const By = Schema.Literals(["ada", "bob", "token"]);
const Path = Schema.Literals(["a", "b.html", "index.html", "api.js", "d/a"]);
const Op = Schema.Union([
  // Ada shares her document, or her template, with Bob (null: stops).
  Schema.Struct({ t: Schema.Literal("share"), what: Schema.Literals(["doc", "own"]), role: Schema.NullOr(Role) }),
  // Ada, Bob, or Ada's agent with a token of her document alone adds a page to it from a template.
  Schema.Struct({ t: Schema.Literal("new"), by: By, template: Template, path: Path }),
]);
const History = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMaxLength(7)) });
type History = typeof History.Type;
type Path = typeof Path.Type;

/**
 * After a step: whether it made a page (null: a share), new's answer (its status; made, what it renamed and the files
 * it lists, when it made one), the document's files, and whether its old files and new pages hold.
 */
interface Seen {
  done: boolean | null;
  answer: { status: number; made?: string[]; renamed?: Record<string, string>; entries?: string[] } | null;
  files: string[];
  intact: boolean;
  wired: boolean;
}

/** Ada's own api.js in her document, which no template's may replace. */
const MINE = "export default { name: 'mine' };\n";
const OWN_API = "export default { name: 'own-template', edits: [] };\n";
const OWN_PAGE = `<!doctype html><html><head><title>Own</title><meta name="erga-api" content="api.js"></head><body><h1>Own</h1><p><a href="index.html">Top</a></p></body></html>`;
const pageOf = (p: Path) => (p.endsWith(".html") ? p : `${p}.html`);

function model(plan: History): { steps: Seen[]; reached: Set<string> } {
  const files = new Set(["index.html", "api.js"]);
  let doc: typeof Role.Type | null = null,
    own: typeof Role.Type | null = null;
  const reached = new Set<string>();
  const steps: Seen[] = [];
  for (const op of plan.ops) {
    let done: boolean | null = null;
    let answer: Seen["answer"] = null;
    if (op.t == "share") {
      if (op.what == "doc") doc = op.role;
      else own = op.role;
    } else {
      const edits = op.by != "bob" || doc == "editor";
      // (Bob may open Ada's template only while she shares it; her template of two pages, never. The token opens
      // Ada's document alone: a built-in template, nothing else.)
      const reads =
        op.template == "design-board" ||
        (op.template == "standard" && op.by != "token") ||
        (op.template == "own" && (op.by == "ada" || (op.by == "bob" && own != null))) ||
        (op.template == "two-pages" && op.by == "ada");
      const page = pageOf(op.path);
      done = edits && reads && op.template != "two-pages" && op.path != "api.js" && !files.has(page);
      if (done) {
        files.add(page);
        // The API beside the page: api.js in a new folder; else the next free api-<n>.js.
        const dir = page.includes("/") ? page.slice(0, page.lastIndexOf("/") + 1) : "";
        const apiAt = (n: number) => `${dir}${n == 1 ? "api.js" : `api-${n}.js`}`;
        let n = 1;
        while (files.has(apiAt(n))) n++;
        files.add(apiAt(n));
        answer = {
          status: 200,
          made: [page, apiAt(n)],
          ...(n > 1 ? { renamed: { "api.js": `api-${n}.js` } } : {}),
          entries: [...files].sort(),
        };
        reached.add(
          op.template == "own"
            ? op.by == "bob"
              ? "a-reader-copies-a-shared-template"
              : "its-owner-copies-her-template"
            : op.template == "standard"
              ? "a-standard-template-one-may-not-open"
              : op.by == "token"
                ? "a-token-adds-a-built-in-page"
                : "a-built-in-page"
        );
        if (n > 2) reached.add("a-second-api-takes-the-next-name");
      } else {
        // One who may not edit the document, or use the template, is told so (403); a template that doesn't exist,
        // that there's none (404). A template of two pages, or a path that is no page, is a bad request (400); a taken
        // path, a clash (409).
        answer = {
          status:
            !edits || (!reads && op.template != "nope")
              ? 403
              : !reads
                ? 404
                : op.template == "two-pages" || op.path == "api.js"
                  ? 400
                  : 409,
        };
        if (!edits) reached.add("one-who-may-not-edit-adds-nothing");
        else if (!reads)
          reached.add(
            op.template == "nope"
              ? "an-unknown-template-adds-nothing"
              : op.by == "token"
                ? op.template == "standard"
                  ? "a-token-copies-no-standard-template"
                  : "a-token-opens-no-other-document"
                : "a-template-one-may-not-open-adds-nothing"
          );
        else if (op.template == "two-pages") reached.add("a-template-of-two-pages-adds-nothing");
        else reached.add("a-taken-path-adds-nothing");
      }
    }
    steps.push({ done, answer, files: [...files].sort(), intact: true, wired: true });
  }
  return { steps, reached };
}

const says = (i: number, change: (seen: Seen) => Seen) => (trace: Observation[]) =>
  trace.map((o) => (o.checkpoint == `step:${i}` ? { ...o, value: change(o.value as Seen) } : o));
const add = (by: typeof By.Type, template: typeof Template.Type, path: Path) => ({ t: "new", by, template, path }) as const;
const share = (what: "doc" | "own", role: typeof Role.Type | null) => ({ t: "share", what, role }) as const;

defineOracle<History, History, Seen[]>({
  id: "api.page-template",
  owns: ["server/documents/template-page.ts"],
  law: {
    id: LAW,
    statement:
      "edit's new with a template adds the template's one page at the path only for one who may edit the document and may open the template (a built-in one: anyone; a standard one: anyone but a token of one document), and only when the path is free and the template has one page; its files go beside the page under free names, which the page names, and no file the document had changes.",
    authority: "server/documents/template-page.ts (placeTemplatePage); server/operations/editor.ts (pageFromTemplate)",
  },
  arbitrary: Arbitrary.schema(History),
  histories: {
    fixedSeeds: [1],
    runs: 6,
    fixed: [
      {
        name: "two-boards-take-two-names-and-a-taken-path-adds-nothing",
        enters: ["a-built-in-page", "a-second-api-takes-the-next-name", "a-taken-path-adds-nothing"],
        history: {
          ops: [
            add("ada", "design-board", "a"),
            add("ada", "own", "b.html"),
            add("ada", "design-board", "index.html"),
            add("ada", "own", "d/a"),
          ],
        },
      },
      {
        name: "bob-adds-only-as-an-editor-and-copies-only-what-he-may-open",
        enters: [
          "one-who-may-not-edit-adds-nothing",
          "a-template-one-may-not-open-adds-nothing",
          "a-reader-copies-a-shared-template",
          "its-owner-copies-her-template",
        ],
        history: {
          ops: [
            add("bob", "design-board", "a"),
            share("doc", "editor"),
            add("bob", "own", "a"),
            share("own", "viewer"),
            add("bob", "own", "a"),
            add("ada", "own", "b.html"),
          ],
        },
      },
      {
        name: "a-standard-template-for-all-but-a-token-of-one-document",
        enters: [
          "a-standard-template-one-may-not-open",
          "a-token-copies-no-standard-template",
          "a-token-adds-a-built-in-page",
          "a-token-opens-no-other-document",
        ],
        history: {
          ops: [
            share("doc", "editor"),
            add("bob", "standard", "a"),
            add("token", "standard", "b.html"),
            add("token", "design-board", "b.html"),
            add("token", "own", "a"),
          ],
        },
      },
      {
        name: "two-pages-and-unknown-templates-add-nothing",
        enters: ["a-template-of-two-pages-adds-nothing", "an-unknown-template-adds-nothing"],
        history: { ops: [add("ada", "two-pages", "a"), add("ada", "nope", "a"), add("ada", "design-board", "api.js")] },
      },
    ],
  },
  states: [
    "a-built-in-page",
    "its-owner-copies-her-template",
    "a-reader-copies-a-shared-template",
    "a-second-api-takes-the-next-name",
    "one-who-may-not-edit-adds-nothing",
    "a-template-one-may-not-open-adds-nothing",
    "a-standard-template-one-may-not-open",
    "a-token-copies-no-standard-template",
    "a-token-adds-a-built-in-page",
    "a-token-opens-no-other-document",
    "an-unknown-template-adds-nothing",
    "a-template-of-two-pages-adds-nothing",
    "a-taken-path-adds-nothing",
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
          const bob = await person(s, "bob");
          const made = async (args: Record<string, unknown>) => (await ada.tool("create_document", args)).result.id as string;
          const doc = await made({ files: { "index.html": "<!doctype html><h1>Plan</h1>", "api.js": MINE } });
          const own = await made({ files: { "index.html": OWN_PAGE, "api.js": OWN_API } });
          const two = await made({ template: "project" });
          // Dee, an admin, makes her own one-page template a standard one; nobody has a share of it.
          const dee = await person(s, "dee");
          await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "dee", "admin"));
          const standard = (await dee.tool("create_document", { files: { "index.html": OWN_PAGE, "api.js": OWN_API } })).result
            .id as string;
          if ((await dee.tool("template_document", { document: standard, standard: true })).status != 200)
            throw new Error("no standard template");
          const { token } = await mint(s, ada.cookie, { label: "ada-doc", scope: "document", doc });
          const ids = { "design-board": "design-board", own, standard, "two-pages": two, nope: "nope" };
          const read = async (path: string) => {
            const r = await ada.tool("read", { document: doc, path });
            return r.ok ? ((r.result as { text: string }[])[0]?.text ?? null) : null;
          };
          const before = new Map<string, string | null>([["api.js", await read("api.js")]]);
          for (const [i, op] of plan.ops.entries()) {
            let done: boolean | null = null;
            let answer: Seen["answer"] = null;
            if (op.t == "share") await ada.share(op.what == "doc" ? doc : own, "bob", op.role ?? "none");
            else {
              const args = { document: doc, path: op.path, template: ids[op.template] };
              const r = op.by == "token" ? await tool(s, token, "new", args) : await (op.by == "ada" ? ada : bob).tool("new", args);
              done = r.status == 200;
              const got = (r.result ?? {}) as {
                made?: string[];
                renamed?: Record<string, string>;
                entries?: { path: string; type: string }[];
              };
              answer = done
                ? {
                    status: r.status,
                    made: got.made,
                    ...(got.renamed ? { renamed: got.renamed } : {}),
                    entries: (got.entries ?? [])
                      .filter((e) => e.type != "folder")
                      .map((e) => e.path)
                      .sort(),
                  }
                : { status: r.status };
            }
            const ls = await ada.tool("ls", { document: doc });
            const files = ((ls.result?.entries ?? []) as { path: string; type: string }[])
              .filter((e) => e.type != "folder")
              .map((e) => e.path)
              .sort();
            // No file the document had changed; each page names an API that it has, with a template's text.
            let intact = true,
              wired = true;
            for (const [path, text] of before) if ((await read(path)) != text) intact = false;
            for (const page of files.filter((f) => f != "index.html" && f.endsWith(".html"))) {
              const rel = /name="erga-api" content="([^"]+)"/.exec((await read(page)) ?? "")?.[1];
              const api = rel && page.slice(0, page.lastIndexOf("/") + 1) + rel;
              const text = api && files.includes(api) ? await read(api) : null;
              if (!text || text == MINE) wired = false;
            }
            for (const f of files) if (!before.has(f)) before.set(f, await read(f));
            observe(`step:${i}`, { done, answer, files, intact, wired } satisfies Seen);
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
      // Bob, with no share of Dee's standard template, was refused it.
      name: "catches-a-standard-template-refused",
      law: LAW,
      history: "a-standard-template-for-all-but-a-token-of-one-document",
      corrupt: says(1, (s) => ({ ...s, done: false, files: s.files.filter((f) => f != "a.html" && f != "api-2.js") })),
    },
    {
      // Ada's agent, with a token of her document alone, copied the standard template.
      name: "catches-a-standard-template-by-a-token-of-one-document",
      law: LAW,
      history: "a-standard-template-for-all-but-a-token-of-one-document",
      corrupt: says(2, (s) => ({ ...s, done: true, files: [...s.files, "api-3.js", "b.html"].sort() })),
    },
    {
      // A second board wrote over the first one's api.js.
      name: "catches-an-api-written-over",
      law: LAW,
      history: "two-boards-take-two-names-and-a-taken-path-adds-nothing",
      corrupt: says(1, (s) => ({ ...s, intact: false })),
    },
    {
      // Bob, a viewer of the document, added a page to it.
      name: "catches-a-page-by-one-who-may-not-edit",
      law: LAW,
      history: "bob-adds-only-as-an-editor-and-copies-only-what-he-may-open",
      corrupt: says(0, (s) => ({ ...s, done: true, files: [...s.files, "a.html", "api-2.js"].sort() })),
    },
    {
      // Bob copied Ada's template before she shared it with him.
      name: "catches-a-copy-of-a-template-one-may-not-open",
      law: LAW,
      history: "bob-adds-only-as-an-editor-and-copies-only-what-he-may-open",
      corrupt: says(2, (s) => ({ ...s, done: true })),
    },
    {
      // A template of two pages gave its first page.
      name: "catches-a-page-from-a-template-of-two-pages",
      law: LAW,
      history: "two-pages-and-unknown-templates-add-nothing",
      corrupt: says(0, (s) => ({ ...s, done: true, files: [...s.files, "a.html"].sort() })),
    },
    {
      // The page's meta still names api.js, Ada's own.
      name: "catches-a-page-wired-to-anothers-api",
      law: LAW,
      history: "two-boards-take-two-names-and-a-taken-path-adds-nothing",
      corrupt: says(0, (s) => ({ ...s, wired: false })),
    },
  ],
});

// The placing itself (law template-page-placing; placeTemplatePage, pure): a template's files beside its page, into a
// document whose paths are some of a small pool (one in another case, a file where the template has a folder, a folder
// where it has a file). The model works out the whole answer on its own: the refusals and their words; else the page at
// its path, each of the template's files beside it under its own name or the first free numbered one (never a path the
// document has in any case, under a file it has, at a folder it has, or at the page or under it), bytes untouched,
// the page's and its top-level text files' quoted paths, "./" paths and url()s naming where each file went (and the
// page's link to itself naming the page; a page of bytes as it is), a file in a folder as it was, and a file outside
// the page's folder left out.

const PLACING = "template-page-placing";
const Taken = Schema.Literals([
  "api.js",
  "API.JS",
  "api-2.js",
  "images/a.png",
  "images",
  "images/",
  "style.css",
  "notes/x.md",
  "a.html",
  "a.html/",
  "b",
  "logo.png",
]);
const Extra = Schema.Literals(["images/a.png", "images/n.css", "style.css", "second.html", "notes", "logo.png", "a.html/n.txt"]);
const Placing = Schema.Struct({
  // A path ending in "/" is a folder of the document; else a file.
  taken: Schema.Array(Taken).check(Schema.isMaxLength(6)),
  extra: Schema.Array(Extra).check(Schema.isMaxLength(7)),
  path: Schema.Literals(["a.html", "b/c", "notes/x.md/p", "api", "notes.txt"]),
  // The template's files are in a folder t/, beside a file outside it; its page is bytes (copied as it is), not text.
  sub: Schema.Boolean,
  pageBytes: Schema.Boolean,
});
type Placing = typeof Placing.Type;
type PlacedSeen = { ok: false; status: number; error: string } | { ok: true; files: [string, string][]; renamed: Record<string, string> };

const PNG = new Uint8Array([137, 80, 78, 71]);
const LOGO = new Uint8Array([1, 2, 3]);
type Where = (rel: string) => string;
const pageText = (w: Where, self: string) =>
  `<meta name="erga-api" content="${w("api.js")}"><script src='./${w("api.js")}'></script>` +
  `<link href='${w("style.css")}'><link href="/erga/shared.css"><img alt="" src="./${w("images/a.png")}">` +
  `<style>p{background:url(${w("images/a.png")})} q{background:url(./${w("logo.png")})}</style>` +
  `<a href="${self}">Top</a> <a href="x-api.js">x</a> <a href="${w("notes")}">n</a>`;
const styleText = (w: Where) => `p { background: url(${w("images/a.png")}); } /* "${w("api.js")}" "" */`;
const notesText = (w: Where) => `see "${w("api.js")}" and './${w("logo.png")}'`;
const NESTED = `uses "api.js"`;
const same: Where = (rel) => rel;

/** The template's files, by their path beside the page, and what each is. */
function templateOf(h: Placing): Record<string, string | Uint8Array> {
  const has = (x: typeof Extra.Type) => h.extra.includes(x);
  return {
    "index.html": h.pageBytes ? new TextEncoder().encode(pageText(same, "index.html")) : pageText(same, "index.html"),
    "api.js": "export default {};",
    ...(has("images/a.png") ? { "images/a.png": PNG } : {}),
    ...(has("images/n.css") ? { "images/n.css": NESTED } : {}),
    ...(has("style.css") ? { "style.css": styleText(same) } : {}),
    ...(has("second.html") ? { "second.html": "<p>2</p>" } : {}),
    ...(has("notes") ? { notes: notesText(same) } : {}),
    ...(has("logo.png") ? { "logo.png": LOGO } : {}),
    ...(has("a.html/n.txt") ? { "a.html/n.txt": NESTED } : {}),
  };
}
const filesOf = (h: Placing, t: Record<string, string | Uint8Array>) =>
  h.sub ? { ...Object.fromEntries(Object.entries(t).map(([p, d]) => [`t/${p}`, d])), "README.md": "Outside the page's folder." } : t;

const parentsOf = (p: string) =>
  p
    .split("/")
    .slice(0, -1)
    .map((_s, i, a) => a.slice(0, i + 1).join("/"));
const numberedName = (top: string, n: number) => (top.includes(".") ? top.replace(/\.([^.]+)$/, `-${n}.$1`) : `${top}-${n}`);
const PAGE_AT: Record<Placing["path"], string | { error: string }> = {
  "a.html": "a.html",
  "b/c": "b/c.html",
  "notes/x.md/p": "notes/x.md/p.html",
  api: {
    error: `"api.html" can't be a page or folder at the top of a document: /api and /doc are the document's own addresses. Pick another name.`,
  },
  "notes.txt": { error: "A page is an .html file, not notes.txt." },
};

function placingModel(h: Placing): { seen: PlacedSeen; reached: Set<string> } {
  const reached = new Set<string>();
  const t = templateOf(h);
  if ("second.html" in t) {
    reached.add("two-pages-place-nothing");
    const error = "That template has 2 pages: only a template of one page makes a page. create_document makes a document of it.";
    return { seen: { ok: false, status: 400, error }, reached };
  }
  const at = PAGE_AT[h.path];
  if (typeof at != "string") {
    reached.add("a-bad-path-places-nothing");
    return { seen: { ok: false, status: 400, error: at.error }, reached };
  }
  const fileSet = new Set(h.taken.filter((p) => !p.endsWith("/")).map((p) => p.toLowerCase()));
  const folderSet = new Set([
    ...h.taken.filter((p) => p.endsWith("/")).map((p) => p.slice(0, -1).toLowerCase()),
    ...[...fileSet].flatMap(parentsOf),
  ]);
  const isTaken = (p: string) => {
    const l = p.toLowerCase();
    return fileSet.has(l) || folderSet.has(l) || parentsOf(l).some((u) => fileSet.has(u));
  };
  if (isTaken(at)) {
    reached.add("a-taken-path-places-nothing");
    return { seen: { ok: false, status: 409, error: `${at} is taken: there's a file or folder there. Pick another path.` }, reached };
  }
  fileSet.add(at);
  const dir = at.includes("/") ? at.slice(0, at.lastIndexOf("/") + 1) : "";
  const rels = Object.keys(t).filter((p) => p != "index.html");
  const tops = [...new Set(rels.map((r) => r.split("/")[0]))].sort((a, b) => a.localeCompare(b));
  const renamed: Record<string, string> = {};
  for (const top of tops) {
    const mine = rels.filter((r) => r.split("/")[0] == top);
    let n = 1;
    const nameAt = () => (n == 1 ? top : numberedName(top, n));
    while (mine.some((r) => isTaken(dir + nameAt() + r.slice(top.length)))) n++;
    for (const r of mine) if (n > 1) renamed[r] = nameAt() + r.slice(top.length);
  }
  const w: Where = (rel) => renamed[rel] ?? rel;
  const text: Record<string, (w: Where) => string> = { "style.css": styleText, notes: notesText };
  const rest = rels.map((r): [string, string] => [
    dir + w(r),
    t[r] instanceof Uint8Array ? "bytes" : r.includes("/") ? NESTED : (text[r]?.(w) ?? String(t[r])),
  ]);
  const files: [string, string][] = [
    [at, h.pageBytes ? "bytes" : pageText(w, at.slice(dir.length))],
    ...rest.sort(([a], [b]) => a.localeCompare(b)),
  ];
  reached.add("placed");
  if (Object.values(renamed).some((x) => x.includes("-2"))) reached.add("a-taken-name-is-numbered");
  if (Object.values(renamed).some((x) => x.includes("-3"))) reached.add("numbered-again");
  if (renamed["api.js"] && h.taken.includes("API.JS") && !h.taken.includes("api.js")) reached.add("a-name-in-another-case-is-taken");
  if (renamed["images/a.png"] && h.taken.includes("images")) reached.add("a-file-where-a-folder-goes");
  if (!dir && "images/a.png" in t && !renamed["images/a.png"] && h.taken.includes("images/")) reached.add("into-a-folder-that-is-there");
  if (renamed.notes && h.taken.includes("notes/x.md")) reached.add("a-folder-where-a-file-goes");
  if (renamed["a.html/n.txt"] && at == "a.html") reached.add("a-template-folder-where-the-page-goes");
  if (dir == "b/") reached.add("into-a-new-folder");
  if (h.sub) reached.add("from-a-template-in-a-folder");
  if (h.pageBytes) reached.add("a-page-of-bytes");
  return { seen: { ok: true, files, renamed }, reached };
}

/** The real answer, as the model gives it: bytes the template's own ("bytes") or not ("copied"), the page first. */
function placedReally(h: Placing): PlacedSeen {
  const t = filesOf(h, templateOf(h));
  const entries = h.taken.map((p) => (p.endsWith("/") ? { path: p.slice(0, -1), type: "folder" } : { path: p, type: "file" }));
  const r = placeTemplatePage({ files: t }, h.path, entries);
  if (!r.ok) return { ok: false, status: r.status, error: r.error };
  const seen = ([p, d]: [string, FileData]): [string, string] => [
    p,
    typeof d == "string" ? d : Object.values(t).some((x) => x === d) ? "bytes" : "copied",
  ];
  const [first, ...rest] = Object.entries(r.files).map(seen);
  return { ok: true, files: [first, ...rest.sort(([a], [b]) => a.localeCompare(b))], renamed: r.renamed };
}

const plain = { sub: false, pageBytes: false };
defineOracle<Placing, Placing, PlacedSeen>({
  id: "api.page-template-placing",
  owns: ["server/documents/template-page.ts"],
  law: {
    id: PLACING,
    statement:
      "placeTemplatePage refuses a template of more pages, a path that is no page, and a taken path; else places the page at its path and each file of the page's folder beside it, under its own name or the first free numbered one (none where the document has a file or folder in any case, under a file, or at or under the page), with its bytes, and the page's and its top-level text files' quoted paths, ./ paths, url()s and the page's link to itself naming where each went.",
    authority: "server/documents/template-page.ts (placeTemplatePage, renameRefs)",
  },
  arbitrary: Arbitrary.schema(Placing),
  histories: {
    fixedSeeds: [1],
    runs: 60,
    fixed: [
      {
        name: "taken-names-are-numbered",
        enters: ["placed", "a-taken-name-is-numbered", "numbered-again", "a-file-where-a-folder-goes", "a-folder-where-a-file-goes"],
        history: {
          ...plain,
          taken: ["api.js", "api-2.js", "images", "style.css", "notes/x.md", "logo.png"],
          extra: ["images/a.png", "images/n.css", "style.css", "notes", "logo.png"],
          path: "a.html",
        },
      },
      {
        name: "another-case-and-folders-that-are-there",
        enters: ["placed", "a-name-in-another-case-is-taken", "into-a-folder-that-is-there", "a-template-folder-where-the-page-goes"],
        history: { ...plain, taken: ["API.JS", "images/"], extra: ["images/a.png", "a.html/n.txt", "notes"], path: "a.html" },
      },
      {
        name: "a-new-folder-keeps-the-names",
        enters: ["placed", "into-a-new-folder", "from-a-template-in-a-folder", "a-page-of-bytes"],
        history: {
          sub: true,
          pageBytes: true,
          taken: ["api.js", "style.css"],
          extra: ["images/a.png", "style.css", "logo.png"],
          path: "b/c",
        },
      },
      { name: "refused", enters: ["two-pages-place-nothing"], history: { ...plain, taken: [], extra: ["second.html"], path: "a.html" } },
      {
        name: "taken-path",
        enters: ["a-taken-path-places-nothing"],
        history: { ...plain, taken: ["notes/x.md"], extra: [], path: "notes/x.md/p" },
      },
      {
        name: "taken-folder",
        enters: ["a-taken-path-places-nothing"],
        history: { ...plain, taken: ["a.html/"], extra: [], path: "a.html" },
      },
      { name: "bad-path", enters: ["a-bad-path-places-nothing"], history: { ...plain, taken: [], extra: [], path: "notes.txt" } },
      { name: "reserved-path", enters: ["a-bad-path-places-nothing"], history: { ...plain, taken: [], extra: [], path: "api" } },
    ],
  },
  states: [
    "placed",
    "a-taken-name-is-numbered",
    "numbered-again",
    "a-name-in-another-case-is-taken",
    "a-file-where-a-folder-goes",
    "into-a-folder-that-is-there",
    "a-folder-where-a-file-goes",
    "a-template-folder-where-the-page-goes",
    "into-a-new-folder",
    "from-a-template-in-a-folder",
    "a-page-of-bytes",
    "two-pages-place-nothing",
    "a-taken-path-places-nothing",
    "a-bad-path-places-nothing",
  ],
  model: (h) => placingModel(h).seen,
  reached: (h) => placingModel(h).reached,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        observe("placed", placedReally(h));
      },
    },
  ],
  check: (_h, trace, expected) => differs(PLACING, "placed", trace.find((o) => o.checkpoint == "placed")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-a-file-written-over",
      law: PLACING,
      history: "taken-names-are-numbered",
      corrupt: (trace) =>
        trace.map((o) => {
          const v = o.value as Extract<PlacedSeen, { ok: true }>;
          return { ...o, value: { ...v, renamed: { ...v.renamed, "api.js": "api.js" } } };
        }),
    },
    {
      name: "catches-a-page-of-a-template-of-two-pages",
      law: PLACING,
      history: "refused",
      corrupt: (trace) => trace.map((o) => ({ ...o, value: { ok: true, files: [["a.html", ""]], renamed: {} } })),
    },
  ],
});
