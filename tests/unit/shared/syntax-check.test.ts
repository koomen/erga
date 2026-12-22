// Unit tests and 100 KB speed measurements for shared/syntax-check.ts (JS, MJS, HTML, CSS).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, test } from "bun:test";
import { checkCss, checkFile, checkHtml, checkJs, isCheckablePath } from "../../../shared/syntax-check.ts";
import { calibrateCpuUs, cpuRatio } from "../../helpers/cpu.ts";

const ROOT = resolve(import.meta.dir, "../../..");

test("isCheckablePath matches .js, .mjs, .html, .htm, .css case-insensitively", () => {
  for (const p of ["app.js", "dir/mod.mjs", "index.html", "page.HTM", "STYLE.CSS"]) expect(isCheckablePath(p)).toBe(true);
  for (const p of ["notes.md", "data.json", "img.png", "main.typ", "script.ts"]) expect(isCheckablePath(p)).toBe(false);
});

test("checkJs catches syntax errors with accurate line numbers and token names", () => {
  const lines = Array.from({ length: 406 }, (_, i) => `const v${i} = ${i};`).join("\n");
  const broken = `${lines}\nfunction bad() { const const x = 1; }\n`;
  const errs = checkFile("projects/app/main.js", broken);
  expect(errs.length).toBe(1);
  expect(errs[0].line).toBe(407);
  expect(errs[0].kind).toBe("js");
  expect(errs[0].message).toContain("SyntaxError:");
  expect(errs[0].message).toContain("const");
  // Also matches acorn's "Unexpected token" formatting with the offending token name.
  const tokErr = checkFile("projects/app/main.js", `${lines}\nfoo(const x = 1);\n`);
  expect(tokErr[0].line).toBe(407);
  expect(tokErr[0].message).toBe("SyntaxError: Unexpected token 'const'");

  expect(checkFile("broken.mjs", "export const x = (1 + 2;\n")[0]).toMatchObject({ line: 1, kind: "js" });
  expect(checkFile("eof.js", "function f() {\n  return 1;\n")[0].message).toContain("SyntaxError:");
});

test("checkJs handles ESM, top-level await, regexes, template literals, and classic sloppy scripts without false positives", () => {
  const validAuto = [
    `import { a } from "./a.js"; export const x = await fetch("/api");`,
    `const re = /foo\\/bar\\d+/gi; const d = 10 / 2 / 5; const t = \`a \${ { k: 1 } } b\`;`,
    `class C { #priv = 1; static { this.v = 2; } get x() { return this.#priv?.toString() ?? ""; } }`,
    // Classic sloppy-mode script constructs that fail in module mode must still pass for .js (auto).
    `with (obj) { console.log(x); }`,
    `var await = 42; function dup(a, a) { return a; }`,
  ];
  for (const src of validAuto) expect(checkFile("app.js", src), src).toEqual([]);
  // .mjs enforces module mode strictly (sloppy `with` fails).
  expect(checkFile("mod.mjs", "with (obj) { x(); }").length).toBe(1);
  // Classic <script> rejects static `import`.
  expect(checkJs('import x from "./x.js";', "script").length).toBe(1);
});

test("checkCss accepts valid modern CSS and catches real CSS syntax errors", () => {
  const validCss = [
    `:root { --bg: #fff; --empty: ; --complex: { a: 1; b: 2 }; }`,
    `.card { color: red; background: url(https://example.com/a.png); mask: url("data:image/svg+xml,<svg/>"); }`,
    `.card { padding: calc(1rem + 2px); & > .title { font-weight: 700; } &:hover { opacity: 0.9; } @media (max-width: 600px) { padding: 8px; } }`,
    `@layer base, theme; @import url("fonts.css"); @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`,
    `@property --angle { syntax: "<angle>"; initial-value: 0deg; inherits: false; }`,
    `.a\\:b[data-x="a;b}"]::before { content: "line 1\\\nline 2"; }`,
    `/* block comment */ body { margin: 0 }`,
  ];
  for (const css of validCss) expect(checkCss(css), css).toEqual([]);

  expect(checkCss("body {\n  color: red;\n")[0]).toMatchObject({ line: 1, kind: "css" });
  expect(checkCss("body { color: red; }\n}\n")[0]).toMatchObject({ line: 2, kind: "css" });
  expect(checkCss("body {\n  color red;\n}")[0]).toMatchObject({ line: 2, kind: "css" });
  expect(checkCss("body {\n  color: ;\n}")[0]).toMatchObject({ line: 2, kind: "css" });
  expect(checkCss("body {\n  color: red\n  margin: 0;\n}")[0]).toMatchObject({ line: 3, kind: "css" });
  expect(checkCss('body { content: "unterminated;\n}')[0]).toMatchObject({ line: 1, kind: "css" });
  expect(checkCss("/* unclosed comment\nbody { color: red; }")[0]).toMatchObject({ line: 1, kind: "css" });
  expect(checkCss("color: red;")[0]).toMatchObject({ line: 1, kind: "css" });
  expect(checkCss("{ color: red; }")[0]).toMatchObject({ line: 1, kind: "css" });
});

test("checkHtml checks editor HTML faults plus inline <script> and <style> with accurate line offsets", () => {
  const html = [
    "<!doctype html>",
    "<html>",
    "<head>",
    "  <style>",
    "    body {",
    "      color red;",
    "    }",
    "  </style>",
    "</head>",
    "<body>",
    "  <div><p>ok</p>",
    '  <script type="application/json">not valid js {{{</script>',
    '  <script src="external.js">ignored broken {{{</script>',
    "  <script>",
    "    const ok = 1;",
    "    const const bad = 2;",
    "  </script>",
    '  <script type="module">',
    "    import { x } from './a.js';",
    "    console.log(x);",
    "  </script>",
    "</body>",
    "</html>",
  ].join("\n");

  const problems = checkHtml(html);
  expect(problems.some((p) => p.kind == "css" && p.line == 6)).toBe(true);
  expect(problems.some((p) => p.kind == "html" && p.line == 11 && p.message.includes("<div> is not closed"))).toBe(true);
  expect(problems.some((p) => p.kind == "js" && p.line == 16 && p.message.includes("const"))).toBe(true);
  // JSON script, src script, and valid module script produced no errors.
  expect(problems.length).toBe(3);

  // (A type with no quotes is read to its end.)
  expect(checkHtml("<script type=text/javascript>const const bad = 2;</script>")).toHaveLength(1);

  // Unclosed HTML comment, unclosed open tag, and stray closing tag.
  expect(checkHtml("<p>hi</p>\n<!-- forgot to close")[0]).toMatchObject({ line: 2, kind: "html" });
  expect(checkHtml('<div class="oops')[0].kind).toBe("html");
  expect(checkHtml("<p>hi</p>\n</div>\n")[0]).toMatchObject({
    line: 2,
    kind: "html",
    message: "HTML syntax error: unexpected closing tag </div>",
  });
});

test("real repo CSS and template HTML/JS/CSS files produce zero false syntax errors", () => {
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name != "node_modules" && name != "typst") out.push(...walk(p));
      } else if (isCheckablePath(name)) out.push(p);
    }
    return out;
  };
  const files = [...walk(join(ROOT, "templates")), ...walk(join(ROOT, "client"))].filter(
    (f) => !f.endsWith("editor.html") && !relative(ROOT, f).startsWith("templates/landing/")
  );
  expect(files.length).toBeGreaterThan(5);
  const bad: string[] = [];
  for (const f of files) {
    const rel = relative(ROOT, f);
    const errs = checkFile(rel, readFileSync(f, "utf8")).filter((e) => e.kind != "html" || !e.key);
    if (errs.length) bad.push(`${rel}: ${errs.map((e) => `L${e.line} ${e.message}`).join("; ")}`);
  }
  expect(bad).toEqual([]);
});

test("100 KB JS, CSS, and HTML files parse cheaply (process CPU cost relative to linear scan)", () => {
  const jsParts: string[] = [];
  for (let i = 0; i < 1200; i++)
    jsParts.push(`export function calc_${i}(a, b) { const r = (a + b) * 2; return r > 10 ? r - 1 : r + 1; }\n`);
  const bigJs = jsParts.join("");
  expect(bigJs.length).toBeGreaterThan(100_000);
  const cssRule = ".item-card > .title:hover { color: #123456; padding: calc(4px + 1rem); margin: 0 auto; }\n";
  const bigCss = cssRule.repeat(Math.ceil(102_400 / cssRule.length));
  const htmlBlock = '<section class="row"><h2>Heading</h2><p>Paragraph text for testing.</p></section>\n';
  const bigHtml = `<!doctype html><html><body>\n${htmlBlock.repeat(Math.ceil(102_400 / htmlBlock.length))}<script>const x = 1 + 2;</script></body></html>`;

  expect(checkFile("big.js", bigJs)).toEqual([]);
  expect(checkFile("big.css", bigCss)).toEqual([]);
  expect(checkFile("big.html", bigHtml)).toEqual([]);

  const baseUs = calibrateCpuUs();
  const js = cpuRatio(() => checkFile("big.js", bigJs), { baseUs });
  const css = cpuRatio(() => checkFile("big.css", bigCss), { baseUs });
  const html = cpuRatio(() => checkFile("big.html", bigHtml), { baseUs });

  expect(js.ratio, `js ${js.cpuMs.toFixed(1)} ms vs base ${js.baseMs.toFixed(1)} ms`).toBeLessThan(15);
  expect(css.ratio, `css ${css.cpuMs.toFixed(1)} ms vs base ${css.baseMs.toFixed(1)} ms`).toBeLessThan(5);
  expect(html.ratio, `html ${html.cpuMs.toFixed(1)} ms vs base ${html.baseMs.toFixed(1)} ms`).toBeLessThan(12);
});
