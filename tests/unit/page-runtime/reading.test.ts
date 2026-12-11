// The person's reading in the page reaches the shell (page-runtime/reader/reading.ts): it holds a release's reload of the
// tab, so a person who reads is not away. A fault here loses no text, but reloads the tab under a reader's eyes.
import { expect, test } from "bun:test";
import { COMPOSE_MAX, COMPOSE_MS, READ_MS, READS, tellEditing, tellReading } from "../../../page-runtime/reader/reading";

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

test("while editing, the focus and an input method's word tell the shell, and again each COMPOSE_MS while the word is open", () => {
  const g = globalThis as { setInterval: unknown; clearInterval: unknown };
  const was = [g.setInterval, g.clearInterval];
  const timers = new Map<number, () => void>();
  let next = 0;
  g.setInterval = (fn: () => void, at: number) => (expect(at).toBe(COMPOSE_MS), timers.set(++next, fn), next);
  g.clearInterval = (id: number) => timers.delete(id);
  try {
    const on = new EventTarget();
    let editing = false;
    const told: string[] = [];
    tellEditing(
      on,
      () => editing,
      (kind) => told.push(kind)
    );
    for (const type of ["focus", "compositionstart", "compositionupdate", "compositionend"]) on.dispatchEvent(new Event(type));
    expect(told).toEqual([]);
    for (const fn of timers.values()) fn();
    expect(told).toEqual([]);
    expect(timers.size).toBe(0);
    editing = true;
    on.dispatchEvent(new Event("focus"));
    on.dispatchEvent(new Event("compositionstart"));
    on.dispatchEvent(new Event("compositionupdate"));
    expect(told).toEqual(["focus", "key", "key"]);
    // (A pause in the word, the candidates open: the shell still hears of it.)
    for (const fn of timers.values()) fn();
    expect(told).toEqual(["focus", "key", "key", "key"]);
    on.dispatchEvent(new Event("compositionend"));
    expect(told).toEqual(["focus", "key", "key", "key", "key"]);
    expect(timers.size).toBe(0);
    expect(COMPOSE_MS).toBeLessThan(2500);
  } finally {
    [g.setInterval, g.clearInterval] = was;
  }
});

test("a word whose end never comes holds no reload for long: the beat stops on blur, as the tab hides or goes, and after COMPOSE_MAX", () => {
  const g = globalThis as { setInterval: unknown; clearInterval: unknown };
  const was = [g.setInterval, g.clearInterval];
  const timers = new Map<number, () => void>();
  let next = 0;
  g.setInterval = (fn: () => void) => (timers.set(++next, fn), next);
  g.clearInterval = (id: number) => timers.delete(id);
  try {
    for (const type of ["blur", "visibilitychange", "pagehide"]) {
      const on = new EventTarget();
      tellEditing(
        on,
        () => true,
        () => {}
      );
      on.dispatchEvent(new Event("compositionstart"));
      expect(timers.size).toBe(1);
      on.dispatchEvent(new Event(type));
      expect([type, timers.size]).toEqual([type, 0]);
    }
    const on = new EventTarget();
    let told = 0;
    tellEditing(
      on,
      () => true,
      () => told++
    );
    on.dispatchEvent(new Event("compositionstart"));
    for (let i = 0; i < 100 && timers.size; i++) for (const fn of [...timers.values()]) fn();
    expect(timers.size).toBe(0);
    expect(told).toBe(1 + COMPOSE_MAX / COMPOSE_MS);
  } finally {
    [g.setInterval, g.clearInterval] = was;
  }
});
