import { expect, test } from "bun:test";
import { scrollBack } from "../../../page-runtime/reader/scroll-back";

test("a page brought back to its end as it got taller goes back to where it was as it gets shorter, then forgets it", () => {
  // Scrolled to 102 of 182 in a window 800 px high; laid out 941 high, it scrolls only to 41: the browser took it there.
  let s = scrollBack(null, 102, 800, 41, 941, 41);
  expect(s).toEqual({ wanted: { y: 102, h: 800 }, to: null });
  // Shorter, part of the way: as far as it goes; back at 800 px, all the way, and nothing more is wanted.
  s = scrollBack(s.wanted, 102, 941, 41, 880, 80);
  expect(s).toEqual({ wanted: { y: 102, h: 800 }, to: 80 });
  expect(scrollBack(s.wanted, 102, 880, 80, 800, 182)).toEqual({ wanted: null, to: 102 });
  // Back at its height, though the page is now shorter: as far as it goes, and forgotten.
  expect(scrollBack({ y: 102, h: 800 }, 102, 880, 41, 800, 60)).toEqual({ wanted: null, to: 60 });
  // A page that was not at its end, or a window that got shorter: nothing to go back to.
  expect(scrollBack(null, 102, 800, 102, 941, 300)).toEqual({ wanted: null, to: null });
  expect(scrollBack(null, 102, 800, 41, 700, 41)).toEqual({ wanted: null, to: null });
});
