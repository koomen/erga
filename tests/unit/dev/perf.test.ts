// bun run perf's verdict (dev/perf.ts): from the paired differences' 95% interval, as shares of the base's mean.
import { expect, test } from "bun:test";
import { compare } from "../../../dev/perf";

const pairs = (base: number[], head: number[]) => base.map((b, i) => [b, head[i]] as [number, number]);

test("a head that is slower in every round, by more than the noise, is slower; the other way, faster", () => {
  const base = [10, 11, 10, 12, 10, 11];
  expect(compare(pairs(base, [13, 14, 13, 15, 13, 14])).verdict).toBe("slower");
  expect(compare(pairs(base, [7, 8, 7, 9, 7, 8])).verdict).toBe("faster");
});

test("a difference whose whole interval is within 2% of the base is the same; one that goes either way is inconclusive", () => {
  expect(compare(pairs([100, 100, 100, 100], [100.5, 100.4, 100.6, 100.5])).verdict).toBe("the same");
  expect(compare(pairs([10, 10, 10, 10], [12, 8, 13, 7])).verdict).toBe("inconclusive");
});

test("the interval narrows with more rounds: Student's t, not 1.96, for few", () => {
  // Differences 1, 3: mean 2, sd √2, half-width 12.71 · √2/√2 = 12.71 on a base of 10.
  const c = compare(pairs([10, 10], [11, 13]));
  expect(c.lo).toBeCloseTo((2 - 12.71) / 10, 3);
  expect(c.hi).toBeCloseTo((2 + 12.71) / 10, 3);
  expect(c.verdict).toBe("inconclusive");
});

test("one round alone is not evidence", () => {
  expect(compare([[10, 20]]).verdict).toBe("inconclusive");
});
