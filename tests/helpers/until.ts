// A wait for a state, in place of a fixed pause: a pause is slow when the code is fast, and too short when the machine
// is busy (tests/rules/test-habits.test.ts).

/** Waits until `ok()` gives something truthy, and returns it; scales with ERGA_TIME_FACTOR as e2e waits do. */
export async function until<T>(ok: () => T | Promise<T>, ms = 4_000): Promise<NonNullable<T>> {
  const factor = Math.max(1, Number(process.env.ERGA_TIME_FACTOR) || 1);
  const limit = Math.round(ms * factor);
  const end = Date.now() + limit;
  let v = await ok();
  for (; !v && Date.now() < end; v = await ok()) await new Promise((r) => setTimeout(r, 2));
  if (!v) throw new Error(`not within ${limit} ms: ${ok}`);
  return v;
}
