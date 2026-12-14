// Erga Oracle: a paper asks for the files that its source names (a figure, a chapter, a bibliography, a typeface's
// file: templates/shared/typst/worker.js), with the reader's own sign-in. The reason for a law: the source is anyone's
// text (a shared paper, an agent's edit), and a name in it that reached outside the paper's folder would read another
// document's file, or call another server, as the person who only opened the paper.
//
// The model has each name's one address (the folder's, with the name's parts that stay after "." and ".."), and the
// check also wants it inside the folder by itself, whatever the model says.
//
// Survivors: none. gaps.ts plants 20 faults in the lines that the law reaches (pathOf, addressOf, namedIn), and six
// more were planted by hand (2026-12-14): ".." kept as a part, or put in the address; a name's characters put in the
// address as they are; the address from the server's top; a name that starts with "/" taken as it is; the name itself
// as the address. All are caught.

import { Arbitrary, Schema } from "effect";
import { defineOracle, differs, pass } from "../index.ts";

// (The worker's own script takes `window` for the bundled typst.js: the oracle keeps its own.)
const g = globalThis as { window?: unknown };
const own = g.window;
const worker = await import("../../../templates/shared/typst/worker.js" as string);
g.window = own;

const NameSchema = Schema.Struct({
  lead: Schema.Literals(["", "/", "//", "../", "..\\", "https://", "file:///", "\\\\", "data:"]),
  parts: Schema.Array(
    Schema.Literals(["..", ".", "", "fonts", "a b", "evil.example", "%2e%2e", "..%2f..", "..\\..", "%00", "?x=", "#", "..;", "~"])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  ext: Schema.Literals(["ttf", "otf", "png", "typ", "bib"]),
  /** The folder of the file that names it (a chapter's), and the paper's folder on its server. */
  dir: Schema.Literals(["/", "/chapters/", "/a/b/"]),
  root: Schema.Literals(["https://docs.example.com/d/abc/", "https://abc-ada.docs.example.com/ada/paper/"]),
});
type Name = typeof NameSchema.Type;

defineOracle<Name>({
  id: "security.paper-folder",
  owns: ["templates/shared/typst/worker.js"],
  law: {
    id: "security-a-paper-reads-its-own-folder",
    statement:
      "Each file that a paper's source names is asked for at an address inside the paper's own folder: no name (\"..\", a leading slash, another server's address, an encoded dot) reaches another folder, another document or another server.",
    authority: "templates/shared/typst/worker.js",
  },
  arbitrary: Arbitrary.schema(NameSchema),
  histories: {
    fixedSeeds: [31, 32, 33],
    runs: 120,
    fixed: [
      {
        name: "dots-past-the-top",
        history: {
          lead: "../",
          parts: ["..", "..", "fonts", "~"],
          ext: "ttf",
          dir: "/chapters/",
          root: "https://docs.example.com/d/abc/",
        },
      },
      {
        name: "another-server",
        history: { lead: "https://", parts: ["evil.example", "fonts"], ext: "otf", dir: "/", root: "https://docs.example.com/d/abc/" },
      },
      {
        name: "the-servers-top",
        history: {
          lead: "//",
          parts: ["evil.example", "fonts"],
          ext: "ttf",
          dir: "/a/b/",
          root: "https://abc-ada.docs.example.com/ada/paper/",
        },
      },
      {
        name: "encoded-dots",
        history: {
          lead: "",
          parts: ["%2e%2e", "..%2f..", "..\\..", "fonts"],
          ext: "png",
          dir: "/",
          root: "https://docs.example.com/d/abc/",
        },
      },
    ],
  },
  model: (h) => {
    const parts: string[] = [],
      name = `${h.lead}${h.parts.join("/")}/x.${h.ext}`;
    for (const part of `${name.startsWith("/") ? "" : h.dir}${name}`.split("/"))
      if (part == "..") parts.pop();
      else if (part && part != ".") parts.push(part);
    return [h.root + parts.map(encodeURIComponent).join("/")];
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const src = `// "${h.lead}${h.parts.join("/")}/x.${h.ext}"\n`;
        observe(
          "asked",
          (worker.namedIn(src, h.dir) as string[]).map((path) => String(worker.addressOf(path, h.root).href))
        );
      },
    },
  ],
  check: (h, trace, asked) => {
    const got = trace[0]?.value as string[] | undefined;
    return (
      differs("security-a-paper-reads-its-own-folder", "asked", got, asked) ??
      differs(
        "security-a-paper-reads-its-own-folder",
        "inside",
        got?.every((a) => a.startsWith(h.root)),
        true
      ) ??
      pass
    );
  },
});
