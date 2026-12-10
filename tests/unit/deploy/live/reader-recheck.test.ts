// `bun erga live` (deploy/live/reader-recheck.ts): the sign-in rule it changes and puts back.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("reader-recheck keeps the sign-in rule's first value in the instance's file before it changes it, and a round puts back what a killed one left", async () => {
  const { checkReaderRecheck, restorePending } = await import("../../../../deploy/live/reader-recheck.ts");
  const { loadLive, setPending } = await import("../../../../deploy/live/setup.ts");
  const { until } = await import("../../../../deploy/live/session.ts");
  const dir = mkdtempSync(join(tmpdir(), "erga-live-pending-"));
  const host = "staging.example.com";
  mkdirSync(join(dir, "live"));
  writeFileSync(join(dir, "live", `${host}.json`), JSON.stringify({ host, mode: "open", password: "p" }));
  const remember = (p: Parameters<typeof setPending>[1]) => setPending(host, p, dir);

  // The check: the file has the value before the first change, and loses it once it is back.
  const calls: string[] = [];
  const deps = (backFails: boolean) =>
    ({
      remember,
      tool: async (name: string, args: Record<string, unknown>) => {
        if (name == "people") return { signIn: "group" };
        calls.push(`${name}:${args.rule}:${JSON.stringify(loadLive(host, dir)?.pendingRestore ?? null)}`);
        if (backFails && args.rule == "group") throw new Error("the round was killed");
        return {};
      },
      newDoc: async () => ({ address: "/d/x/", id: "x", marker: "m" }),
      fresh: async () => ({ close: async () => {} }),
      until,
      signIn: async () => {
        throw new Error("dee can't sign in");
      },
    }) as unknown as Parameters<typeof checkReaderRecheck>[0];
  await expect(checkReaderRecheck(deps(false))).rejects.toThrow("dee can't sign in");
  expect(calls).toEqual([
    'set_access:anyone:{"signIn":"group"}',
    'share_document:undefined:{"signIn":"group"}',
    'set_access:group:{"signIn":"group"}',
  ]);
  expect(loadLive(host, dir)?.pendingRestore).toBeUndefined();
  expect(loadLive(host, dir)?.password).toBe("p");

  // Put back fails (the round dies): the value stays, and the next round's first act puts it back and clears it.
  calls.length = 0;
  await expect(checkReaderRecheck(deps(true))).rejects.toThrow("dee can't sign in");
  expect(loadLive(host, dir)?.pendingRestore).toEqual({ signIn: "group" });
  const asked: unknown[] = [];
  const line = await restorePending(loadLive(host, dir)?.pendingRestore, async (name, args) => asked.push([name, args]), remember);
  expect(asked).toEqual([["set_access", { action: "sign_in", rule: "group" }]]);
  expect(line).toContain("(group)");
  expect(loadLive(host, dir)?.pendingRestore).toBeUndefined();
  // Nothing pending: nothing asked. A put-back that fails stays pending.
  expect(await restorePending(undefined, async () => asked.push("no"), remember)).toBeNull();
  remember({ signIn: "anyone" });
  await expect(
    restorePending(
      { signIn: "anyone" },
      async () => {
        throw new Error("down");
      },
      remember
    )
  ).rejects.toThrow("down");
  expect(loadLive(host, dir)?.pendingRestore).toEqual({ signIn: "anyone" });

  // Each isolate of the server may remember open sign-in as off for 10 s after it goes on (staging, 13:07Z: share_document
  // 403): the check asks again while the server still says Dee has no access, and signs her in again while it refuses her.
  remember(null);
  calls.length = 0;
  let shares = 0,
    signIns = 0;
  const remembering = {
    ...deps(false),
    tool: async (name: string, args: Record<string, unknown>) => {
      if (name == "people") return { signIn: "group" };
      calls.push(`${name}:${args.rule}`);
      if (name == "share_document" && ++shares < 3) throw new Error("share_document: 403 dee doesn't have access to this Erga server yet.");
      return {};
    },
    signIn: async () => {
      if (++signIns < 2) throw new Error("dee's sign-in ended at https://staging.example.com/auth/refused");
      throw new Error("dee can't sign in");
    },
  } as unknown as Parameters<typeof checkReaderRecheck>[0];
  await expect(checkReaderRecheck(remembering)).rejects.toThrow("dee can't sign in");
  expect([calls, signIns]).toEqual([
    ["set_access:anyone", "share_document:undefined", "share_document:undefined", "share_document:undefined", "set_access:group"],
    2,
  ]);
  // Another refusal is not waited out.
  calls.length = 0;
  const refused = {
    ...remembering,
    tool: async (name: string, args: Record<string, unknown>) => {
      if (name == "people") return { signIn: "group" };
      calls.push(`${name}:${args.rule}`);
      if (name == "share_document") throw new Error("share_document: 404 No such document");
      return {};
    },
  } as unknown as Parameters<typeof checkReaderRecheck>[0];
  await expect(checkReaderRecheck(refused)).rejects.toThrow("404 No such document");
  expect(calls).toEqual(["set_access:anyone", "share_document:undefined", "set_access:group"]);
});
