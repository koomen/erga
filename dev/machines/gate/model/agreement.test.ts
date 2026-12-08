// The nine inputs against the model's table (agreement.ts): each settlement of settled.ts names, as its first side,
// the inputs that agree with its first row. `bun run test` runs it in every run (dev/unit.ts, MODEL).
//
//   bun test dev/machines/gate/model/agreement.test.ts     about 8 seconds: a thread for each deployment (30 s of one core)

import { expect, test } from "bun:test";
import { agreement } from "./agreement.ts";
import { NAMES } from "./compare.ts";
import { SETTLED } from "./settled.ts";

test("a settlement's first side is the inputs that agree with its first row", async () => {
  const a = await agreement();
  expect(a.situations).toBe(237_408);
  // Four settlements are about a part of their rows (a token at the device addresses, the cookie's holder, Access's
  // agents, an open deployment behind Access), where the row's count says nothing.
  for (const s of SETTLED.filter((x) => !["device", "sign-out", "access-agents", "open-access"].includes(x.theme))) {
    const r = a.rows[s.rows[0]];
    expect([s.rows[0], NAMES.filter((n) => r.sides[n] == "agrees").sort()]).toEqual([s.rows[0], [...s.sides[0][1]].sort()]);
  }
}, 240_000);
