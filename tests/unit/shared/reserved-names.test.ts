// The reserved names (shared/reserved-names.ts): which words are on the list, and how a name is read against it.

import { expect, test } from "bun:test";
import { RESERVED_NAMES, reservedAs, reservedProblem, skeleton } from "../../../shared/reserved-names.ts";

test("the list has Erga's routes, Erga's own names, the well-known paths, and the agents' names", () => {
  const wanted = [
    ...["agent", "erga", "admin", "root", "system", "support", "help", "api", "docs", "documents", "new", "settings"],
    ...["login", "logout", "auth", "static", "assets", "trash", "templates"],
    ...["www", "mail", ".well-known", "robots.txt", "favicon.ico"],
    ...["d", "s", "mcp", "oauth", "tokens", "setup", "bridge", "disk", "bot", "anyone", "everyone", "me"],
  ];
  expect(wanted.filter((name) => !RESERVED_NAMES.includes(name))).toEqual([]);
  // Each word on the list reads as itself, or as a word on the list.
  expect(RESERVED_NAMES.filter((name) => reservedAs(name) != name)).toEqual([]);
});

test("a name is reserved whatever its case, punctuation, accents, width, script or digits", () => {
  const reads: [string, string][] = [
    ["agent", "agent"],
    ["Admin", "admin"],
    ["ADMIN", "admin"],
    ["admin.", "admin"],
    [".admin", "admin"],
    ["a-d-m-i-n", "admin"],
    ["admin_", "admin"],
    [" admin ", "admin"],
    ["@agent", "agent"],
    ["ádmin", "admin"],
    ["ａｄｍｉｎ", "admin"],
    ["𝐚𝐝𝐦𝐢𝐧", "admin"],
    ["аdmin", "admin"], // Cyrillic а
    ["аdmіn", "admin"], // Cyrillic а and і
    ["ѕуѕtеm", "system"], // Cyrillic ѕ, у, е
    ["rοοt", "root"], // Greek ο
    ["r00t", "root"],
    ["adm1n", "admin"],
    ["he1p", "help"],
    ["ap1", "api"],
    ["pub11c", "public"], // one 1 an l, the other an i
    ["1nsta11", "install"],
    ["a​gent", "agent"], // a zero-width space
    ["well-known", ".well-known"],
    ["robots-txt", "robots.txt"],
    ["erga_bridge", "erga-bridge"],
  ];
  for (const [name, reserved] of reads) expect(`${name}: ${reservedAs(name)}`).toBe(`${name}: ${reserved}`);
  expect(skeleton("Ａd-mіn.")).toBe("admin");
});

test("a name that only holds, starts or ends with a reserved word is free, as is one a letter away", () => {
  for (const name of ["koomen", "agent-smith", "erga-fan", "admin2", "administer", "mall", "roots", "apis", "t-rex", "s3"])
    expect(`${name}: ${reservedAs(name)}`).toBe(`${name}: null`);
  // The people that the scripts write with no check: a test instance's (deploy/live/setup.ts, deploy/verify/run.ts), the tests' admin.
  for (const name of ["ada", "bob", "cy", "dee", "tester"]) expect(`${name}: ${reservedAs(name)}`).toBe(`${name}: null`);
});

test("the refusal names the word, and the reserved word that it reads as", () => {
  expect(reservedProblem("agent")).toBe('"agent" is reserved: choose another.');
  expect(reservedProblem("admin.")).toBe('"admin." reads as "admin", which is reserved: choose another.');
  expect(reservedProblem("adm1n")).toBe('"adm1n" reads as "admin", which is reserved: choose another.');
  expect(reservedProblem("frank")).toBeNull();
});
