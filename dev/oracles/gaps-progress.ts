// How far a run of gaps.ts is, while it runs: a long run (hours) can be judged without stopping it.

/** "gaps: 200/800 faults (25%), about 2h00m left": the time left at the pace so far. */
export function progressLine(done: number, total: number, elapsedMs: number): string {
  const head = `gaps: ${done}/${total} faults (${total ? Math.floor((done / total) * 100) : 100}%)`;
  if (!done) return `${head}, no estimate yet`;
  const m = Math.round(((total - done) * elapsedMs) / done / 60_000);
  return `${head}, about ${m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`} left`;
}
