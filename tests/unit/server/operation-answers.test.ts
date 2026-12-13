// An operation's answer is the one its contract writes (contracts/tools/, by the operation's name): `byContract`
// (server/operations/operation.ts) takes each group's operations only when the types prove it. Each
// `@ts-expect-error` is a refusal: the typecheck fails when the line under it compiles.

import { expect, test } from "bun:test";
import { FEEDBACK_TOOL_SPECS } from "../../../contracts/tools/index.ts";
import { byContract, type Operation } from "../../../server/operations/index.ts";

test("what the compiler refuses: an operation whose answer is not its contract's", () => {
  const spec = FEEDBACK_TOOL_SPECS.send_feedback;
  const answer = { sent: true as const, id: "fb-1", message: "Thanks." };
  // The contract's answer: taken.
  const taken = byContract([
    { ...spec, run: async () => answer },
    { ...FEEDBACK_TOOL_SPECS.feedback, run: async () => ({ feedback: [] }) },
  ]);
  expect(taken.map((o) => o.name)).toEqual(["send_feedback", "feedback"]);

  // A field left out.
  // @ts-expect-error send_feedback's answer has an id
  byContract([{ ...spec, run: async () => ({ sent: true as const, message: "Thanks." }) }]);
  // A field of another type, in the second operation of a group.
  byContract([
    { ...spec, run: async () => answer },
    // @ts-expect-error the id is a string
    { ...spec, run: async () => ({ ...answer, id: 1 }) },
  ]);
  // An operation whose own type is lost: its name is any text, so no contract is its own.
  const plain: Operation = { ...spec, run: async () => answer };
  // @ts-expect-error a plain Operation proves no answer
  byContract([plain]);
});
