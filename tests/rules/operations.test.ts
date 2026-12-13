// The rules of an operation's refusals (server/operations/operation.ts), where the types can't hold them.
//
// 1. No code throws a refusal, or dies with one (Effect.die): it fails with it, so the kind is in the type of every
//    caller, and the typecheck names the one that forgot it. A thrown one is in no type, and reaches a person as "The
//    tool failed".
// 2. In the operations, a call to a document's own object is `ofDocument`, never Effect.promise or a plain await. An
//    object that still runs the code from before a deploy refuses the call by a rejected promise (DocumentBehind:
//    worker/objects/document-stub.ts), the one refusal that still comes so.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

const ROOT = `${import.meta.dir}/../../`;
const DIR = `${ROOT}server/operations/`;

/** Where a refusal is still thrown, and why. */
const THROWN: Record<string, string> = {
  "agents/tools.ts": "NOBODY, the caller of a tool that needs no one: a tool that reads it is wrong, and a getter can only throw.",
  "server/directory/settings.ts": "a setting's parse throws; Config.parse fails with it. A deploy's bad config stops the start.",
};

test("no code throws a refusal", () => {
  const thrown =
    /(throw|\bdie\(\s*)\s*new (OperationError|NotFound|NotAllowed|ConfigError|CredentialError|AuthError|ScopeError|DocumentBehind|DocumentReset)\b/;
  const files = ["server", "agents", "worker", "document"].flatMap((dir) =>
    (readdirSync(ROOT + dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => `${dir}/${f}`)
  );
  expect(files.length).toBeGreaterThan(100);
  expect(files.filter((file) => thrown.test(readFileSync(ROOT + file, "utf8"))).sort()).toEqual(Object.keys(THROWN).sort());
  // (The pattern sees `throw new` and `die(new` only. In the operations there is one throw at all: ofDocument's, of what is no refusal.)
  const inOperations = readdirSync(DIR).flatMap((file) =>
    (
      readFileSync(DIR + file, "utf8")
        .replace(/^\s*(\/\/|\/?\*).*$/gm, "")
        .match(/\bthrow\b.*/g) ?? []
    ).map((t) => `${file}: ${t}`)
  );
  expect(inOperations).toEqual(["operation.ts: throw e;"]);
});
/** What reaches a document's object: its calls (platform.docs), and what makes or copies a document. */
const REACHES = /platform\??\.docs\??\.\w+|\bmakeDoc\(|\bstartingFiles\(/g;
const TYPED = "ofDocument(";

/** The index after the bracket that closes the one before `from`. */
function closes(text: string, from: number): number {
  for (let depth = 1, i = from; i < text.length; i++) {
    if ("([{".includes(text[i]!)) depth++;
    else if (")]}".includes(text[i]!) && --depth == 0) return i + 1;
  }
  return text.length;
}

test("a call to a document's object in an operation is ofDocument", () => {
  const missed = readdirSync(DIR)
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => {
      const text = readFileSync(DIR + file, "utf8");
      const typed: [number, number][] = [];
      for (let at = text.indexOf(TYPED); at >= 0; at = text.indexOf(TYPED, at + 1)) typed.push([at, closes(text, at + TYPED.length)]);
      return (
        [...text.matchAll(REACHES)]
          .filter((m) => !typed.some(([from, to]) => m.index > from && m.index < to))
          // (A guide that reads the page's kind, and takes any failure as "no page": documents.ts, resolveDocumentGuide.)
          .filter((m) => !/^[^;]*\.catch\(\(\) => null\)/.test(text.slice(m.index)))
          .map((m) => `${file}:${text.slice(0, m.index).split("\n").length} ${m[0]}`)
      );
    });
  expect(missed).toEqual([]);
});
