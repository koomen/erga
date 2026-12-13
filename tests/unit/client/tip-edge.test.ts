import { expect, test } from "bun:test";
import { tipShift } from "../../../client/common/tip-edge";

test("a label centred under its control stays 8px inside its room: it moves in at either side, and starts at 8px when wider than the room", () => {
  expect(tipShift(500, 100, 0, 1000)).toBe(0);
  expect(tipShift(20, 100, 0, 1000)).toBe(38);
  expect(tipShift(980, 100, 0, 1000)).toBe(-38);
  // A pane from 760 to 1180: its right side, not the window's.
  expect(tipShift(1150, 100, 760, 1180)).toBe(-28);
  expect(tipShift(100, 400, 0, 390)).toBe(108);
});
