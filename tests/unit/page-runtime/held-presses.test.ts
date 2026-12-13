// A press held among the keys across a reload (templates/shared/text/ui/presses.ts), as the keys before it change the
// text; and the words of a page that turned read-only with a press among its keys (page-runtime/room/carry.ts).
import { expect, test } from "bun:test";
import { moved } from "../../../templates/shared/text/ui/presses";
import { reloadProblem } from "../../../page-runtime/room/carry";
import type { HeldInput } from "../../../contracts/page/editor";

test("a held press stays at its text as the keys before it change the text", () => {
  // A key after the press's place: the press stays.
  expect(moved(1, "abcdef", "abcdeQf")).toBe(1);
  // A key before it: the press moves on by it.
  expect(moved(4, "abcdef", "aQbcdef")).toBe(5);
  // A key at the press's own place went in before the press: the press is after it.
  expect(moved(3, "abcdef", "abcQdef")).toBe(4);
  // Inside text that a key replaced: the press is at the end of what came.
  expect(moved(4, "abcdef", "abXf")).toBe(3);
  // A deletion before it.
  expect(moved(4, "abcdef", "acdef")).toBe(3);
});

test("a page that turned read-only with a press among its held keys says so, with the typed words", () => {
  const key = (k: string) => ({ key: k, code: "", shift: false, alt: false, ctrl: false, meta: false });
  const held: HeldInput[] = [key("a"), { click: { x: 1, y: 2 } }, key("b"), { input: "insertText", data: "c" }];
  const raised: { actions?: { id: string }[] }[] = [];
  reloadProblem({ raise: (a: (typeof raised)[0]) => raised.push(a) } as never, true, held, false);
  expect(raised.map((a) => a.actions?.map((x) => x.id))).toEqual([["show"]]);
});
