// The person's reading in the page reaches the shell (page-runtime/reader/reading.ts): it holds a release's reload of the
// tab, so a person who reads is not away. A fault here loses no text, but reloads the tab under a reader's eyes.
import { expect, test } from "bun:test";
import { READ_MS, READS, tellReading } from "../../../page-runtime/reader/reading";

test("a scroll, the wheel, a touch and a press each tell the shell, at most once every READ_MS", () => {
  expect([...READS]).toEqual(["scroll", "wheel", "touchmove", "pointerdown"]);
  for (const type of READS) {
    const on = new EventTarget();
    let now = 1000;
    let told = 0;
    tellReading(
      on,
      () => told++,
      () => now
    );
    on.dispatchEvent(new Event(type));
    on.dispatchEvent(new Event(type));
    now += READ_MS - 1;
    on.dispatchEvent(new Event(type));
    expect([type, told]).toEqual([type, 1]);
    now += 1;
    on.dispatchEvent(new Event(type));
    expect([type, told]).toEqual([type, 2]);
  }
  expect(READ_MS).toBe(5000);
});

test("its times scale as the shell's do", () => {
  const g = globalThis as { __ergaTimescale?: number };
  g.__ergaTimescale = 0.1;
  try {
    const on = new EventTarget();
    let now = 0;
    let told = 0;
    tellReading(
      on,
      () => told++,
      () => now
    );
    on.dispatchEvent(new Event("wheel"));
    now += READ_MS * 0.1;
    on.dispatchEvent(new Event("wheel"));
    expect(told).toBe(2);
  } finally {
    delete g.__ergaTimescale;
  }
});
