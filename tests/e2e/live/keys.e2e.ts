// The Editor oracle's central law in a browser, for many seeds (tests/e2e/editor/keys-helpers.ts): each seed's keys
// go into a new copy of the page of plain blocks (tests/e2e/fixtures/editing), and the page must then be the page that
// its file renders, in elements, boxes and pixels. The suite runs one seed, as a step of a journey
// (tests/e2e/editor/typing.e2e.ts); this is the long run, by name only:
//
//   ERGA_KEYS=7:40:30 bun run test:e2e tests/e2e/live/keys.e2e.ts     from seed 7, 40 seeds, 30 keys each
//
// A seed that fails prints its keys; the two pictures are in .e2e/shots/.

import { openEditor } from "../helpers/editor";
import { servers, test } from "../helpers/fixtures";
import { keysOf, looksAsItsFile, pressKeys } from "../editor/keys-helpers";

const RUN = process.env.ERGA_KEYS?.trim() || "";
const [from = 1, count = 0, length = 14] = RUN.split(":").map(Number);
if (RUN) await servers.main();

if (!RUN) test("the long check of keys", { skip: "ERGA_KEYS=<first seed>:<seeds>:<keys each> runs it" }, () => {});

for (let seed = from; seed < from + count; seed++) {
  test(`keys of seed ${seed} leave the page that its file renders`, async ({ tab }) => {
    const ed = await openEditor(tab, await servers.main(), "editing");
    const keys = keysOf(seed, length);
    try {
      await pressKeys(ed, keys);
      await looksAsItsFile(ed, `keys-${seed}`);
    } catch (e) {
      (e as Error).message += `\nseed ${seed}: ${JSON.stringify(keys)}`;
      throw e;
    }
  });
}
