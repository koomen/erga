// A page's own editor gets a click on a file in the file tree only for a file of the page's own folder with an
// ending that the page said (contracts/page/opens.ts). A page is anyone's text: it claims no file outside.
import { expect, test } from "bun:test";
import { claims } from "../../../contracts/page/opens";

test("a page claims only files of its own folder, with an ending that it said", () => {
  const got = claims;
  expect([
    got("paper/index.html", [".typ"], "paper/ch.typ"),
    got("paper/index.html", [".bib", ".typ"], "paper/sub/CH.TYP"),
    got("index.html", [".typ"], "ch.typ"),
  ]).toEqual([true, true, true]);
  expect([
    got("paper/index.html", [".typ"], "paper2/ch.typ"),
    got("paper/index.html", [".typ"], "ch.typ"),
    got("paper/sub/index.html", [".typ"], "paper/sub/../ch.typ"),
    got("paper/index.html", [".typ"], "paper/./ch.typ"),
    got("paper/index.html", [".typ"], "paper//ch.typ"),
    got("paper/index.html", [".html"], "paper/index.html"),
    got("index.html", [".typ"], "sub/.typ"),
    got("index.html", [".typ"], "refs.bib"),
  ]).toEqual(Array(8).fill(false));
});
