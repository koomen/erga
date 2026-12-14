// The uploads' owner (client/shell/uploads.ts) with a fake server: what it does with the requests' answers.
//
// Was a bug (2026-12-14, found beside main's uploads seed): a path added again while its first file was still being
// checked (the page's drop can name a path that the file tree's file has on its way) stayed "sending" forever. The
// new check did not go, as the first one's was still asked, and the first one's answer was taken for the new file,
// whose hash was gone: no bytes were sent. And a first file's hash that came after the path was added again was
// taken for the new file's.

import { expect, test } from "bun:test";
import { sha256Hex } from "../../../shared/bytes";
import { until } from "../../helpers/until";

/** The writes the server is asked for, each with its answer to give; the other tools asked for; and the PUTs of bytes. */
const writes: { blob: string; answer: (waiting: boolean) => void; lose: () => void }[] = [];
const tools: string[] = [];
const puts: string[] = [];
/** The files the page was told have landed, and those it was told to take out. */
const landed: string[] = [],
  removed: string[] = [];

const g = globalThis as Record<string, unknown>;
g.document = { querySelector: () => null };
g.location = { pathname: "/d/x", search: "" };
g.window = globalThis;
// (The connection is tried again after 30 ms, not 3 s; and the browser has one.)
g.__ergaTimescale = 0.01;
Object.defineProperty(globalThis.navigator, "onLine", { value: true });
g.fetch = (url: string, init: { body: string }) => {
  if (!url.endsWith("/api/tools/write")) {
    tools.push(`${url.slice(url.lastIndexOf("/") + 1)} ${init.body}`);
    return Promise.resolve(new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }));
  }
  const [path, f] = Object.entries((JSON.parse(init.body) as { files: Record<string, { blob: string }> }).files)[0];
  return new Promise((resolve, reject) =>
    writes.push({
      blob: f.blob,
      answer: (waiting) => resolve(new Response(JSON.stringify({ ok: true, result: { waiting: waiting ? [path] : [] } }), { status: 200 })),
      lose: () => reject(new TypeError("Failed to fetch")),
    })
  );
};
g.XMLHttpRequest = class {
  upload = {};
  open(_method: string, url: string) {
    puts.push(url);
  }
  send() {}
  abort() {}
};

const { mountUploads } = await import("../../../client/shell/uploads");
const quiet = () => {};
const hashOf2 = await sha256Hex(new TextEncoder().encode("the second bytes"));
const shell = {
  info: { maxFileMb: 50, userId: "ada" },
  people: { accountLinks: {} },
  page: { uploads: (_: unknown, now: string[]) => landed.push(...now), uploadsOf: quiet, removeUpload: (id: string) => removed.push(id) },
  alerts: { raise: quiet, row: quiet, end: quiet },
  toast: { flash: quiet },
  treeEntries: [],
  docId: "d1",
  pagePath: "index.html",
};

test("a path added again while its first file is checked: the first answer is not the new file's, which is checked and sent", async () => {
  const uploads = mountUploads(shell as never);
  const first = new File(["the first bytes"], "a.png", { type: "image/png" }),
    second = new File(["the second bytes"], "a.png", { type: "image/png" });
  uploads.add([{ file: first, path: "images/a.png" }]);
  await until(() => writes.length == 1);
  uploads.add([{ file: second, path: "images/a.png" }]);
  // (Its answer says the server has the bytes: taken for the new file, that would end it with nothing sent.)
  writes[0].answer(false);
  // The new file is asked about, by its own bytes; the server waits for them, and they go.
  (await until(() => writes.find((w) => w.blob == hashOf2))).answer(true);
  expect(await until(() => puts.length && puts)).toEqual([`/d/x/api/blobs/${hashOf2}`]);
});

test("a check with no answer: when the connection is back the file is asked about again, and one whose check is on its way is not asked twice", async () => {
  const uploads = mountUploads(shell as never),
    n = writes.length;
  const [c, d] = ["bytes of c", "bytes of d"];
  uploads.add([
    { file: new File([c], "c.png", { type: "image/png" }), path: "images/c.png" },
    { file: new File([d], "d.png", { type: "image/png" }), path: "images/d.png" },
  ]);
  await until(() => writes.length == n + 2);
  const [hc, hd] = await Promise.all([c, d].map((t) => sha256Hex(new TextEncoder().encode(t))));
  writes.find((w) => w.blob == hc)!.lose();
  await until(() => writes.filter((w) => w.blob == hc).length == 2);
  expect(writes.filter((w) => w.blob == hd).length).toBe(1);
});

test("a path added again while its first file is hashed, the new one too large: once the limit is raised it is checked by its own bytes", async () => {
  /** The card's alerts' answers to an action, by their key. */
  const acts = new Map<string, (action: string) => void>();
  const uploads = mountUploads({
    ...shell,
    // (A limit of 1 byte: the first file fits, the second does not.)
    info: { ...shell.info, maxFileMb: 1 / 1_000_000 },
    people: { accountLinks: { admin: true } },
    alerts: { ...shell.alerts, raise: (a: { key: string }, act: (action: string) => void) => acts.set(a.key, act) },
  } as never);
  const second = "the larger second file",
    n = writes.length;
  uploads.add([{ file: new File(["1"], "e.png", { type: "image/png" }), path: "images/e.png" }]);
  uploads.add([{ file: new File([second], "e.png", { type: "image/png" }), path: "images/e.png" }]);
  // (The first file's hash is known when its write is asked for: the limit is raised after.)
  await until(() => writes.length == n + 1);
  (await until(() => acts.get("upload-file:images/e.png")))("raise");
  const own = await sha256Hex(new TextEncoder().encode(second));
  expect(await until(() => writes.find((w) => w.blob == own)?.blob)).toBe(own);
});

test("the first file's late answer, after the new one at its path landed, takes nothing out", async () => {
  const uploads = mountUploads(shell as never),
    n = writes.length;
  uploads.add([{ file: new File(["first of f"], "f.png", { type: "image/png" }), path: "images/f.png" }]);
  await until(() => writes.length == n + 1);
  uploads.add([{ file: new File(["second of f"], "f.png", { type: "image/png" }), path: "images/f.png" }]);
  // The server has the new file's bytes: it lands.
  (await until(() => writes[n + 1])).answer(false);
  await until(() => landed.includes("images/f.png"));
  // Then the first one's answer: it waits for bytes. And after it, another file's, which lands.
  uploads.add([{ file: new File(["g"], "g.png", { type: "image/png" }), path: "images/g.png" }]);
  await until(() => writes.length == n + 3);
  writes[n].answer(true);
  writes[n + 2].answer(false);
  await until(() => landed.includes("images/g.png"));
  expect([removed, tools.filter((t) => t.startsWith("rm "))]).toEqual([[], []]);
});
