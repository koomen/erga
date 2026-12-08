// The gate's CloudFront Functions build check (gate/build.ts, `refused`): cloudfront-js-2.0 refuses spread,
// destructuring, default parameters, `?.`, `??`, `??=`, `for...of`, `catch {}`, unsettled awaits, and `.normalize()`.
// The gate is written in CloudFront-compatible JS directly; Vite's parseAst checks every built bundle.
// (tests/unit/gate/gate-mounts.test.ts and tests/unit/gate/gate-cloudfront.test.ts run the gate's own functions as built.)

import { expect, test } from "bun:test";
import { buildFunction, FUNCTION_MAX, PARTS, refused } from "../../../gate/build.ts";

test("each kind of syntax that CloudFront refuses is named", () => {
  const kinds: [string, string][] = [
    ["f(...a)", "spread"],
    ["({ ...a })", "spread"],
    ["function f(...a) {}", "rest"],
    ["const { a } = b", "destructuring"],
    ["const [a] = b", "destructuring"],
    ["function f(a = 1) {}", "a default parameter"],
    ["a?.b", "?."],
    ["a?.()", "?."],
    ["a ?? b", "??"],
    ["a ??= b", "??="],
    ["a ||= b", "||="],
    ["for (const a of b);", "for...of"],
    ["try {} catch {}", "catch {}"],
    ["async function f() { g(await h()); }", "an await inside an expression"],
    ["async function f() { return (await h()).a; }", "an await inside an expression"],
    ["async function f() { for (let a = await h(); ; ); }", "an await inside an expression"],
    ["async function f() { if (await h()) g(); }", "an await inside an expression"],
    ["async function f() { return a && (await h()); }", "an await inside an expression"],
    // A method that the runtime does not have: an app's registration got a 503 on a real distribution.
    ['a.normalize("NFKD")', ".normalize()"],
  ];
  for (const [code, kind] of kinds) expect([code, refused(code)]).toEqual([code, [kind]]);
  // What the runtime takes: an await that is a statement, a declaration's value, a return's value or an assignment's.
  expect(refused("async function f(a) { await g(); const b = await g(); a = await g(); try {} catch (e) {} return await g(); }")).toEqual(
    []
  );
});

test("all four built CloudFront Functions have no refused syntax and stay under 10 KB", async () => {
  const config = {
    shell: "app.example.com",
    content: "pages.example.net",
    https: true,
    open: false,
    agents: "oauth" as const,
    idp: { sso: { authorize: "https://idp.example/authorize", client: "erga", scope: "openid email profile" } },
  };
  for (const part of PARTS) {
    const code = await buildFunction(part, config);
    expect(refused(code)).toEqual([]);
    expect(new TextEncoder().encode(code).length).toBeLessThanOrEqual(FUNCTION_MAX);
  }
});
