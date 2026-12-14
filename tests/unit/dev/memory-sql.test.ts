// The tests' database refuses what D1 refuses (tests/helpers/memory-sql.ts). A fault planted in a write that sends an
// undefined value (dev/oracles/gaps.ts) is caught only so: bun's SQLite stores it as NULL, D1 answers D1_TYPE_ERROR.

import { expect, test } from "bun:test";
import { memory } from "../../helpers/memory-sql.ts";

test("a value that is undefined is refused in a read, a write and a batch, as D1 refuses it; null is taken", async () => {
  const sql = memory();
  const none = undefined as unknown as null;
  await expect(sql.all("SELECT ?1 AS v", none)).rejects.toThrow("D1_TYPE_ERROR");
  await expect(sql.run("SELECT ?1 AS v", none)).rejects.toThrow("D1_TYPE_ERROR");
  await expect(sql.batch([["SELECT ?1 AS v", none]])).rejects.toThrow("D1_TYPE_ERROR");
  expect(await sql.all("SELECT ?1 AS v", null)).toEqual([{ v: null }]);
});
