// Every decision about who may pass is in gate/ (gate/core.ts says which file holds what). This test keeps it so: no
// other code of the app or its deploy names one of the gate's paths, the header of Cloudflare Access's proof, or the
// headers that the gate alone writes. Such code takes them from gate/core.ts, by name: a list of open paths, or a
// check of a proof, has one place to be.
//
// When this fails: move the check into gate/, or import the gate's constant (SIGN_IN, CALLBACK, RESOURCE, PATTERNS,
// ACCESS_OPEN, FRONT, CALLER) in place of the text.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, test } from "bun:test";
import { ALB_COOKIE_PREFIX, ALB_HEADERS, ALB_NONCE_COOKIE } from "../../gate/alb.ts";
import { ACCESS_OPEN, CALLER, FRONT, PATTERNS, PRIVATE } from "../../gate/core.ts";

const ROOT = resolve(import.meta.dir, "../..");
/** The app and its deploy. (dev/, deploy/verify/, deploy/live/ and tests/ check the gate from outside, by its addresses.) */
const FOLDERS = [
  "server",
  "worker",
  "deploy",
  "agents",
  "document",
  "contracts",
  "client",
  "page-runtime",
  "shared",
  "templates/shared/text",
  "templates/shared/steps",
];
/** The gate's own: its paths, Access/ALB proofs (headers and cookies), and the gate's headers to Erga. */
const OWN = [
  "/_edge/",
  ...PATTERNS.forms,
  "/.well-known/oauth-",
  "cf-access-jwt-assertion",
  "CF_Authorization",
  ...ALB_HEADERS,
  ALB_COOKIE_PREFIX,
  ALB_NONCE_COOKIE,
  FRONT,
  PRIVATE,
  CALLER,
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory())
      return name == "node_modules" || ["deploy/verify", "deploy/live"].includes(relative(ROOT, p)) ? [] : files(p);
    return /\.(ts|js|json|jsonc)$/.test(name) ? [p] : [];
  });
}

test("no code outside gate/ names a path of the gate's, Access's proof, or a header that the gate alone writes", () => {
  const found: string[] = [];
  for (const file of FOLDERS.flatMap((f) => files(join(ROOT, f))))
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        // (A comment may name them: it tells a reader where to look.)
        if (/^\s*(\/\/|\/?\*)/.test(line)) return;
        for (const text of OWN)
          if (line.toLowerCase().includes(text.toLowerCase())) found.push(`${relative(ROOT, file)}:${i + 1}: ${text}`);
      });
  expect(found).toEqual([]);
});

test("the gate's lists are whole: behind Access only /api/health is bypassed", () => {
  // Behind Cloudflare Access, Access itself handles agent OAuth metadata, registration, authorization, tokens, and
  // edge validation for /mcp and /api/* (except /api/health). Only /api/health (read-only deploy health check for
  // cloud deployers and `bun erga status`) needs a Bypass rule.
  expect(ACCESS_OPEN).toEqual(["/api/health"]);
});
