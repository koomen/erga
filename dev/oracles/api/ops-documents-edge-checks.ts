// Edge cases of server/operations/documents.ts, each the fixed case of a fault planted by hand (ops-docs-files-laws.ts
// runs them as the history "docs-c"): what a caller sees, on a real server, with a signed-in person for the pages.
// Survivors: in pageOf(), `Object.hasOwn(files, index)` as `index in files` changes no answer: the page's name ends in
// .htm or .html, and no name that an object inherits does. In save_document, keeping the document before the refusal
// of a saved one changes nothing either: the document keeps itself only from scratch (document/life/expiry.ts), and
// tells the row of a kept one what the row holds already.

import * as Effect from "effect/Effect";
import { OPERATIONS } from "../../../server/operations/index.ts";
import { runOperation, type Caller } from "../../../server/operations/operation.ts";
import { DocumentBehind } from "../../../server/platform.ts";
import { person, ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";
import { assert, docOp, safe } from "./ops-documents-checks.ts";

export async function runDocumentsEdgeChecks(): Promise<void> {
  const s = server();
  try {
    const p = await person(s, "ada");
    const ada: Caller = { dir: s.dir, who: { login: "ada" }, name: "Ada", origin: ROOT, platform: s.platform };
    const run = <T>(name: string, args: Record<string, unknown>, caller: Caller = ada) =>
      runOperation(docOp(name), args, caller) as Promise<T>;
    const refused = async (name: string, args: Record<string, unknown>, caller: Caller = ada) => {
      const r = await safe(() => run(name, args, caller));
      return r.ok ? "taken" : `${r.status}: ${r.message}`;
    };

    // 1. create_document: every file is kept under its own name (also "__proto__", as JSON gives it), and listed sorted.
    const files = JSON.parse('{"z.txt":"z","index.html":"<h1>P</h1>","__proto__":"x","a.txt":"a"}') as Record<string, unknown>;
    const made = await run<{ id: string; files: string[] }>("create_document", { files });
    assert(made.files.join() === "__proto__,a.txt,index.html,z.txt", `create lists its files sorted, each by its name: ${made.files}`);

    // 2. The page: its ending in any case, .htm too, and only at the end of the name.
    const upper = await run<{ page: string }>("create_document", { files: { "HOME.HTML": "<h1>H</h1>" }, index: "HOME.HTML" });
    const htm = await run<{ page: string }>("create_document", { files: { "p.htm": "<h1>H</h1>" }, index: "p.htm" });
    assert(upper.page === "HOME.HTML" && htm.page === "p.htm", "the page's ending counts in any case, and .htm");
    assert(
      (await refused("create_document", { files: { "a.html.txt": "x" }, index: "a.html.txt" })) ===
        "400: The page must be an .html file, not a.html.txt.",
      "a page's name ends in .html"
    );

    // 3. write: a blob is exactly 64 hex digits.
    for (const blob of ["a".repeat(63), "a".repeat(65)])
      assert(
        (await refused("write", { document: made.id, files: { "x.bin": { blob } } })) === "400: x.bin: a blob is a sha-256, 64 hex digits.",
        `a blob of ${blob.length} hex digits is refused`
      );

    // 4. delete_document with no document named asks for one, also on the page of a document; and a delete takes what
    //    the edge's cache holds of the document's address (a page's answer here is 404 with or without: no page shows it).
    const kept = await run<{ id: string; address: string }>("create_document", { title: "Kept" });
    assert(
      (await refused("delete_document", {}, { ...ada, here: kept.id })) ===
        "400: Name the document: its address (/<owner>/<slug>), URL or id.",
      "delete names no document by the open page"
    );
    const dropped: string[] = [];
    const cache = { match: async () => undefined, put: async () => {}, delete: async (key: string) => dropped.push(key) > 0 };
    const edged = { ...ada, platform: { ...s.platform, edge: { ...s.platform.edge, cache } } as unknown as Caller["platform"] };
    await run("delete_document", { document: kept.id }, edged);
    assert(dropped.includes(`${ROOT}/_erga-cache/view${kept.address}?who=`), "a delete drops the address's decisions at the edge");

    // 5. save_document: the scratch address, seen before, leads to the new address at once.
    const scratch = await run<{ id: string; address: string }>("create_document", { scratch: true, title: "Scratchy" });
    assert((await p.get(scratch.address)).status === 200, "the owner sees the scratch document");
    const { saved } = await run<{ saved: { address: string } }>("save_document", { document: scratch.id });
    const old = await p.get(scratch.address);
    assert(
      old.status === 302 && old.headers.get("location") === saved.address,
      "a saved document's scratch address leads to its new one at once"
    );

    // 6. whoami: 20 tokens if not told, at most 100, never from before the first.
    for (let i = 0; i < 101; i++)
      await Effect.runPromise(s.platform.grants.make({ login: "ada", provider: "github", subject: "1" }, `T${i}`, { scope: "documents" }));
    for (const [args, shown, more] of [
      [{}, 20, 81],
      [{ limit: 5000 }, 100, 1],
      [{ offset: -3 }, 20, 81],
    ] as const) {
      const w = await run<{ tokens: unknown[]; moreTokens: number }>("whoami", args);
      assert(
        w.tokens.length === shown && w.moreTokens === more,
        `whoami ${JSON.stringify(args)}: ${w.tokens.length} tokens, ${w.moreTokens} more`
      );
    }

    // 7. list_documents: 20 if not told; the query in any case.
    for (let i = 0; i < 22; i++)
      await s.dir.add({
        id: `ls${String(i).padStart(6, "0")}`,
        owner: "ada",
        title: `Listed ${i}`,
        slug: `listed-${i}`,
        created: 1000 + i,
      });
    const all = await run<{ documents: unknown[]; moreDocuments: number }>("list_documents", {});
    assert(all.documents.length === 20 && all.moreDocuments > 0, "list_documents gives 20 if not told");
    const found = await run<{ documents: { title: string }[] }>("list_documents", { query: " LISTED 21 " });
    assert(found.documents.length === 1 && found.documents[0]!.title === "Listed 21", "list_documents finds a title in any case");

    // 8. A document whose object still runs the code from before a deploy refuses each call (DocumentBehind). An
    //    operation that calls it says so, a 503 to try again: never a server fault ("The tool failed"). One call for
    //    each way into a document: its own call, the tables of its comments, a new document, a copy of one, and the
    //    export. (A copy of the shared parts: ops-editor-shared-checks.ts. A tool that runs in the document:
    //    ops-operation-checks.ts. That no operation calls one another way: tests/rules/operations.test.ts.)
    const own = await run<{ id: string }>("create_document", { title: "Behind", files: { "index.html": "<h1>B</h1>", "a.txt": "a" } });
    const docs = new Proxy(s.platform.docs, { get: (_, call) => () => Promise.reject(new DocumentBehind(String(call))) });
    const stale = { ...ada, platform: { ...s.platform, docs } };
    const document = own.id;
    for (const [name, args] of [
      ["rm", { document, path: "a.txt" }],
      ["comments", { document }],
      ["create_document", { title: "New" }],
      ["create_document", { from: document }],
      ["export_document", { document }],
    ] as const) {
      const op = OPERATIONS.find((o) => o.name === name)!;
      const r = await safe(() => runOperation(op, args, stale));
      assert(
        !r.ok && r.status === 503 && r.message.includes("still runs the code from before the last update"),
        `${name} ${JSON.stringify(args)} in a document that is behind: ${JSON.stringify(r)}`
      );
    }
  } finally {
    await disposeServer(s);
  }
}
