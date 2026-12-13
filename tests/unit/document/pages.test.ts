// A document's file tree without a server: which page an address is,
// the tree as entries, the names it takes, and its operations in the room
// on storage in memory: files and folders made, moved
// and deleted, storage following, and everyone hearing of it.

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Y from "yjs";
import { Awareness } from "../../../contracts/room/yjs";
import { Room } from "../../../document/room/room";
import { FileStore, StateStore } from "../../../document/store/storage";
import { joinLocal, participant } from "../../helpers/join-local";
import { relativeUrl } from "../../../document/api/http";
import { runTreeOp } from "../../../document/api/operations";
import {
  checkNewName,
  cleanTreePath,
  pageAddress,
  pageCandidates,
  pageUrl,
  resolvePage,
  titleOf,
  TreeError,
  treeEntries,
} from "../../../document/model/pages";
import { filePaths, folders, dropFile, textAt } from "../../../document/model/content";
import { person, server, tool as overHttp } from "../../helpers/app";
import { until } from "../../helpers/until";

test("an address is <path>.html, then <path>/index.html; never with a slash added", () => {
  const all = new Set(["index.html", "about.html", "blog/index.html", "blog/post.html", "notes/index.md", "style.css", "deep/a/b.html"]);
  const has = (p: string) => all.has(p);
  expect(resolvePage(has, "")).toEqual({ file: "index.html", canonical: "" });
  expect(resolvePage(has, "/")).toEqual({ file: "index.html", canonical: "" });
  expect(resolvePage(has, "about")).toEqual({ file: "about.html", canonical: "about" });
  expect(resolvePage(has, "blog")).toEqual({ file: "blog/index.html", canonical: "blog" });
  expect(resolvePage(has, "blog/")).toEqual({ file: "blog/index.html", canonical: "blog" });
  expect(resolvePage(has, "blog/post")).toEqual({ file: "blog/post.html", canonical: "blog/post" });
  expect(resolvePage(has, "notes")).toBeNull();
  expect(resolvePage(has, "deep/a/b")).toEqual({ file: "deep/a/b.html", canonical: "deep/a/b" });
  // A page by its file's name is that page, at its own address.
  expect(resolvePage(has, "blog/post.html")).toEqual({ file: "blog/post.html", canonical: "blog/post" });
  expect(resolvePage(has, "blog/index")).toEqual({ file: "blog/index.html", canonical: "blog" });
  expect(resolvePage(has, "index")).toEqual({ file: "index.html", canonical: "" });
  // Not pages, and nothing there.
  expect(resolvePage(has, "style")).toBeNull();
  expect(resolvePage(has, "style.css")).toBeNull();
  expect(resolvePage(has, "nope")).toBeNull();
  expect(resolvePage(has, "deep")).toBeNull();
  expect(resolvePage(has, "../etc/passwd")).toBeNull();
  expect(resolvePage(has, ".git/config")).toBeNull();
  // blog.html wins over blog/index.html; the shadowed one is still that page by its own name.
  all.add("blog.html");
  expect(resolvePage(has, "blog")).toEqual({ file: "blog.html", canonical: "blog" });
  expect(resolvePage(has, "blog/index")).toEqual({ file: "blog/index.html", canonical: "blog/index" });
  expect(resolvePage(has, "blog/post")).toEqual({ file: "blog/post.html", canonical: "blog/post" });
  expect(resolvePage(has, "caf%C3%A9")).toBeNull();
  expect(resolvePage((p) => p == "café.html", "caf%C3%A9")).toEqual({ file: "café.html", canonical: "café" });
});

test("pageCandidates lists the storage keys resolvePage checks for an address", () => {
  expect(pageCandidates("")).toEqual(["index.html"]);
  expect(pageCandidates("///")).toEqual(["index.html"]);
  expect(pageCandidates("", "home.html")).toEqual(["home.html", "index.html"]);
  expect(pageCandidates("about")).toEqual(["about.html", "about/index.html"]);
  expect(pageCandidates("projects/plan/")).toEqual(["projects/plan.html", "projects/plan/index.html"]);
  expect(pageCandidates("blog/index")).toEqual(["blog/index.html", "blog/index/index.html", "blog.html"]);
  expect(pageCandidates("blog/index.html")).toEqual(["blog/index.html.html", "blog/index.html/index.html", "blog/index.html", "blog.html"]);
  expect(pageCandidates("index", "home.html")).toEqual(["index.html", "index/index.html", "home.html"]);
  expect(pageCandidates("about.html")).toEqual(["about.html.html", "about.html/index.html", "about.html"]);
  expect(pageCandidates("caf%C3%A9")).toEqual(["café.html", "café/index.html"]);
  for (const bad of ["../etc/passwd", "./about", ".git/config", "node_modules/a", "%E0%A4%A"]) {
    expect(pageCandidates(bad)).toEqual([]);
  }
});

test("a page's title: its h1, its <title>, then its first heading; a <title> of Untitled is no name", () => {
  expect(titleOf("<title>T</title><h1>One</h1>")).toBe("One");
  expect(titleOf("<title>Notes &amp; more</title><h2>Two</h2>")).toBe("Notes & more");
  // A deck like Pete's: slides with h2s, and a blank page's <title>.
  expect(titleOf("<title>Untitled</title><section><h2>How we use AI at work</h2></section>")).toBe("How we use AI at work");
  expect(titleOf("<title>Untitled</title><p>No heading</p>")).toBe(null);
});

test("a page's address", () => {
  expect(pageAddress("index.html")).toBe("");
  expect(pageAddress("about.html")).toBe("about");
  expect(pageAddress("blog/index.html")).toBe("blog");
  expect(pageAddress("blog/post.html")).toBe("blog/post");
  expect(pageUrl("/ada/site", "index.html")).toBe("/ada/site");
  expect(pageUrl("/ada/site", "blog/index.html")).toBe("/ada/site/blog");
  expect(pageUrl("/ada/site", "blog/my post.html")).toBe("/ada/site/blog/my%20post");
});

test("the tree lists every folder, folders first, then by name", () => {
  const entries = treeEntries(
    ["index.html", "style.css", "blog/post.html", "blog/index.html", "img/a/logo.png", "about.html"],
    ["drafts", "blog/old"]
  );
  expect(entries).toEqual([
    { path: "blog", type: "folder" },
    { path: "blog/old", type: "folder" },
    { path: "blog/index.html", type: "page" },
    { path: "blog/post.html", type: "page" },
    { path: "drafts", type: "folder" },
    { path: "img", type: "folder" },
    { path: "img/a", type: "folder" },
    { path: "img/a/logo.png", type: "file" },
    { path: "about.html", type: "page" },
    { path: "index.html", type: "page" },
    { path: "style.css", type: "file" },
  ]);
});

test("names: inside the document, sensible, and not the document's own addresses", () => {
  expect(cleanTreePath("/blog//post.html/")).toBe("blog/post.html");
  expect(cleanTreePath("./a\\b")).toBe("a/b");
  for (const bad of ["../x.html", "a/../../b", "", "/", ".git", "a/.hidden", "node_modules/x", "a?b", "a<b", "trailing.", " lead", 42]) {
    expect(() => cleanTreePath(bad)).toThrow(TreeError);
  }
  expect(() => checkNewName("api", "folder")).toThrow(/own addresses/);
  expect(() => checkNewName("doc.html", "page")).toThrow(/own addresses/);
  expect(() => checkNewName("edit.html", "page")).not.toThrow();
  expect(() => checkNewName("blog/edit", "folder")).not.toThrow();
  expect(() => checkNewName("blog/api", "folder")).not.toThrow();
  expect(() => checkNewName("api.json", "file")).not.toThrow();
  expect(() => checkNewName("docs", "folder")).not.toThrow();
});

test("a redirect to a page's file is relative, keeping what's before the document", () => {
  expect(relativeUrl("blog", "blog/index.html")).toBe("blog/index.html");
  expect(relativeUrl("blog", "blog.html")).toBe("blog.html");
  expect(relativeUrl("blog/", "blog/index.html")).toBe("index.html");
  expect(relativeUrl("blog/", "blog.html")).toBe("../blog.html");
  expect(relativeUrl("a/b", "a/b/index.html")).toBe("b/index.html");
  expect(relativeUrl("", "index.html")).toBe("index.html");
  expect(relativeUrl("my blog", "my blog/index.html")).toBe("my%20blog/index.html");
});

// ------------------------------------------------------------ the room

/** Files and folders in memory, as a Durable Object keeps them. */
function memoryStore(init: Record<string, string>, dirs: string[] = []) {
  const data = new Map<string, Uint8Array>(Object.entries(init).map(([k, v]) => [k, new TextEncoder().encode(v)]));
  const folderSet = new Set(dirs);
  const layer = StateStore.none.pipe(
    Layer.provideMerge(
      Layer.succeed(FileStore, {
        list: Effect.sync(() => [...data.keys()]),
        read: (p) => Effect.sync(() => data.get(p) ?? null),
        write: (p, text) =>
          Effect.sync(() => {
            data.set(p, new TextEncoder().encode(text));
          }),
        writeBytes: (p, bytes) =>
          Effect.sync(() => {
            data.set(p, bytes);
          }),
        remove: (p) =>
          Effect.sync(() => {
            data.delete(p);
          }),
        folders: Effect.sync(() => [...folderSet]),
        mkdir: (p) =>
          Effect.sync(() => {
            p.split("/").forEach((_, i, a) => folderSet.add(a.slice(0, i + 1).join("/")));
          }),
        rmdir: (p) =>
          Effect.sync(() => {
            for (const d of [...folderSet]) if (d == p || d.startsWith(p + "/")) folderSet.delete(d);
            for (const f of [...data.keys()]) if (f.startsWith(p + "/")) data.delete(f);
          }),
      })
    )
  );
  return { layer, data, folders: folderSet, text: (p: string) => (data.has(p) ? new TextDecoder().decode(data.get(p)) : null) };
}

const withRoom = (m: ReturnType<typeof memoryStore>, f: (room: Room) => Promise<void>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const room = yield* Room.make({ writeDelay: 5 });
        yield* Effect.promise(() => f(room));
      })
    ).pipe(Effect.provide(m.layer))
  );

const tick = () => new Promise((r) => setTimeout(r, 0));
const opts = { by: participant("ada"), index: "index.html", newPage: "<h1>New</h1>" };
const op = (room: Room, o: unknown) => Effect.runPromise(runTreeOp(room, o, opts));
const tree = (room: Room) =>
  treeEntries(room.paths(), room.folderPaths()).map((e) => `${e.path}${e.type == "folder" ? "/" : e.type == "page" ? "" : "*"}`);

test("tree operations change storage and the room together, and everyone hears", async () => {
  const m = memoryStore({ "index.html": "<h1>Home</h1>", "style.css": "body{}", "img/logo.png": "\u0089PNG\u0000" }, ["empty"]);
  await withRoom(m, async (room) => {
    // A peer's replica sees the same tree, empty folders included.
    const doc = new Y.Doc();
    joinLocal(room, doc, new Awareness(doc));
    await tick();
    expect(tree(room)).toEqual(["empty/", "img/", "img/logo.png*", "index.html", "style.css*"]);
    expect([...folders(doc).keys()]).toEqual(["empty"]);
    let heard = 0;
    room.onTree(() => heard++);

    expect(await op(room, { op: "new_page", path: "blog/index" })).toEqual({ op: "new_page", path: "blog/index.html" });
    expect(m.text("blog/index.html")).toBe("<h1>New</h1>");
    await op(room, { op: "new_page", path: "blog/post.html" });
    await op(room, { op: "new_folder", path: "blog/drafts/old" });
    await tick();
    expect(heard).toBeGreaterThan(0);
    expect(textAt(doc, "blog/post.html")?.toString()).toBe("<h1>New</h1>");
    expect(m.folders.has("blog/drafts/old") && m.folders.has("blog/drafts")).toBe(true);

    // Refused, saying why.
    const refused = async (o: unknown, status: number, why: RegExp) => {
      const e = await op(room, o).then(
        () => null,
        (err) => err
      );
      expect(e).toBeInstanceOf(TreeError);
      expect([e.status, e.message]).toEqual([status, expect.stringMatching(why)]);
    };
    await refused({ op: "new_page", path: "blog/post.html" }, 409, /already a file/);
    await refused({ op: "new_folder", path: "blog" }, 409, /already a folder/);
    await refused({ op: "new_page", path: "style.css/x.html" }, 409, /is a file/);
    await refused({ op: "new_page", path: "notes.txt" }, 400, /an \.html file/);
    await refused({ op: "new_page", path: "../up.html" }, 400, /leaves the document/);
    await refused({ op: "new_folder", path: "api" }, 400, /own addresses/);
    await refused({ op: "delete", path: "index.html" }, 400, /own page/);
    await refused({ op: "move", from: "index.html", to: "home.html" }, 400, /own page/);
    await refused({ op: "move", from: "blog", to: "blog/inner" }, 400, /inside itself/);
    await refused({ op: "move", from: "nothing", to: "x" }, 404, /nothing at/);
    await refused({ op: "move", from: "blog/post.html", to: "style.css" }, 409, /already a file/);
    await refused({ op: "delete", path: "nothing" }, 404, /nothing at/);
    await refused({ op: "rename", path: "x" }, 400, /no operation/);
    await refused(null, 400, /JSON/);

    // A page's unsaved edits go with it; renamed without an extension, it keeps its own.
    textAt(doc, "blog/post.html")!.insert(0, "<!-- edited -->");
    await tick();
    expect(await op(room, { op: "move", from: "blog/post.html", to: "blog/hello" })).toEqual({
      op: "move",
      from: "blog/post.html",
      to: "blog/hello.html",
    });
    expect(m.text("blog/hello.html")).toBe("<!-- edited --><h1>New</h1>");
    expect(m.text("blog/post.html")).toBeNull();
    await tick();
    expect(!!textAt(doc, "blog/post.html")).toBe(false);
    expect(textAt(doc, "blog/hello.html")?.toString()).toBe("<!-- edited --><h1>New</h1>");

    // A folder moves with everything in it: pages, images, empty folders.
    await op(room, { op: "move", from: "img", to: "blog/img" });
    await op(room, { op: "move", from: "blog", to: "posts" });
    expect(tree(room)).toEqual([
      "empty/",
      "posts/",
      "posts/drafts/",
      "posts/drafts/old/",
      "posts/img/",
      "posts/img/logo.png*",
      "posts/hello.html",
      "posts/index.html",
      "index.html",
      "style.css*",
    ]);
    expect(m.text("posts/img/logo.png")).toBe("\u0089PNG\u0000");
    expect([...m.data.keys()].sort()).toEqual(["index.html", "posts/hello.html", "posts/img/logo.png", "posts/index.html", "style.css"]);
    expect([...m.folders].sort()).toEqual(["empty", "posts", "posts/drafts", "posts/drafts/old", "posts/img"]);

    // Deleting a file leaves its folder; deleting a folder takes everything in it.
    await op(room, { op: "delete", path: "posts/img/logo.png" });
    expect(tree(room)).toContain("posts/img/");
    await op(room, { op: "delete", path: "posts" });
    await op(room, { op: "delete", path: "empty" });
    expect(tree(room)).toEqual(["index.html", "style.css*"]);
    expect([...m.data.keys()].sort()).toEqual(["index.html", "style.css"]);
    expect([...m.folders]).toEqual([]);
    await tick();
    expect(filePaths(doc)).toEqual(["index.html", "style.css"]);
  });
});

test("a file a participant deletes from the room is deleted from storage too", async () => {
  const m = memoryStore({ "index.html": "<h1>Home</h1>", "extra.html": "<p>x</p>" });
  await withRoom(m, async (room) => {
    const doc = new Y.Doc();
    joinLocal(room, doc, new Awareness(doc));
    await tick();
    dropFile(doc, "extra.html");
    await until(() => m.text("extra.html") === null);
    expect(m.text("index.html")).toBe("<h1>Home</h1>");
  });
});

test("a single file opened on its own has no tree to change", async () => {
  const m = memoryStore({ "notes.html": "<h1>Notes</h1>" });
  await withRoom(m, async (room) => {
    const e = await Effect.runPromise(
      runTreeOp(room, { op: "new_page", path: "x.html" }, { by: participant("ada"), index: "notes.html", only: "notes.html" })
    ).catch((err) => err);
    expect(e).toBeInstanceOf(TreeError);
    expect(e.status).toBe(403);
  });
});

// On the whole app in memory (tests/helpers/app.ts): ls and open_page as an agent with a token calls them.
test("ls: every page with its title and address, the folders and the other files; open_page with no editor open says so", async () => {
  const s = server();
  const token = await (await person(s)).token("Pages test");
  const page = (title: string, body: string, up = "") =>
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${title}</title>\n<link rel="stylesheet" href="${up}style.css">\n</head>\n<body>\n${body}\n</body>\n</html>\n`;
  const nav = (links: string) => `<nav data-erga-noedit>${links}</nav>`;
  // A project: a home page, a blog folder with its own stylesheet, and an about page.
  const files = {
    "index.html": page(
      "Home",
      `${nav('<a href="blog">Blog</a> · <a href="about.html">About</a>')}\n<h1>Home</h1>\n<p>The first page of a document with several.</p>`
    ),
    "style.css":
      "body { background: rgb(250, 246, 236); font-family: Georgia, serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; } nav a { margin-right: .5rem; }\n",
    "blog/index.html": page(
      "Blog",
      `<link rel="stylesheet" href="blog.css">\n${nav('<a href="post.html">A post</a> · <a href="../about.html">About</a> · <a href="../">Home</a>')}\n<h1>Blog</h1>\n<p>Posts, one page each, in this folder.</p>`,
      "../"
    ),
    "blog/post.html": page(
      "A post",
      `<link rel="stylesheet" href="blog.css">\n${nav('<a href="./">Blog</a> · <a href="../about.html">About</a>')}\n<h1>A post</h1>\n<p>A page two folders down, styled by its folder's stylesheet and the document's.</p>`,
      "../"
    ),
    "blog/blog.css": "h1 { color: rgb(180, 40, 30); }\n",
    "about.html": page(
      "About",
      `${nav('<a href="index.html">Home</a> · <a href="blog/post.html">A post</a>')}\n<h1>About</h1>\n<p>Who made this.</p>`
    ),
  };
  const made = await overHttp(s, token, "create_document", { title: "Pages test", slug: "site", files });
  expect(made.ok, made.text).toBe(true);
  const { id: document, address: a } = made.data as { id: string; address: string };
  const tool = (name: string, args: Record<string, unknown>) => overHttp(s, token, name, { document, ...args });
  const lp = await tool("ls", {});
  expect(lp.ok).toBe(true);
  type Ls = { entries: { path: string; type: string; title?: string; address?: string }[] };
  const entries = (JSON.parse(lp.text) as Ls).entries;
  const pages = entries.filter((e) => e.type == "page").map((e) => `${e.path} "${e.title}" ${e.address}`);
  for (const line of [
    `index.html "Home" ${a}`,
    `about.html "About" ${a}/about`,
    `blog/index.html "Blog" ${a}/blog`,
    `blog/post.html "A post" ${a}/blog/post`,
  ])
    expect(pages).toContain(line);
  expect(
    entries
      .filter((e) => e.type != "page")
      .map((e) => `${e.path} ${e.type}`)
      .sort()
  ).toEqual(["blog folder", "blog/blog.css file", "style.css file"]);
  const none = await tool("open_page", { path: "about" });
  expect(none.ok).toBe(true);
  expect(none.text).toContain("no editor open");
  expect(none.text).toContain(`${a}/about?edit`);
  expect((await tool("open_page", { path: "nope.html" })).ok).toBe(false);
});
