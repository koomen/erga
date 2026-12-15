// The Typst template on a plain server, with no Erga: the page typesets the file beside it, says what it waits for and
// what went wrong, and has a pencil of its own that keeps an edit in the browser. (In Erga: typst.e2e.ts.)
//
// T10, budget 3.5 s (tests/e2e/budget.ts). The risk it covers: The paper does not run on a plain server. Someone who
// reads has the source's markup for the paper while the engine is slow to come, when it does not come or when the
// source does not compile, with no word of what the paper waits for, no way to the source or to another try. The
// page's own pencil does not count the pages, or loses an edit. A font file that the paper names gives it no typeface,
// or stays its typeface when the name is gone; text that will print as boxes, or a font file that is none, has no word.
// A paper of Latin text asks for a script's typeface, one of Korean or Chinese text asks for none, or the paper waits
// for a large one with no word of it. A paper that names a package of Typst's registry is not typeset.
// (From typst.e2e.ts, T4, when that file passed 48 KB: 1.5 s alone, 2026-12-14; 1.7 s with the typefaces; 3.0 s with
// the second that the paper waits for a slow typeface before it says so.)
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect, journey, servers, test } from "../helpers/fixtures";
import { tar } from "../../helpers/tar";
import { servedAsItIs } from "./templates";

const s = await servers.main();

journey("the Typst template served as it is, on a plain server", () => {
  const SITE = "https://site.example/";
  // (The line that the manual gives for Devanagari: Typst knows the typeface that comes for it by this name.)
  const HINDI = '#set text(font: ("Libertinus Serif", "Noto Serif Devanagari"))';

  test("the page typesets its file with a pencil of its own, and keeps an edit in the browser", async ({ tab }) => {
    const page = tab.page;
    await servedAsItIs(page, s, SITE);
    const paper = <T>(expr: string) =>
      page.evaluate(
        `(() => { const r = document.querySelector("[data-typeset]")?.shadowRoot; return r ? (${expr}) : null; })()`
      ) as Promise<T>;
    // The engine is slow to come, and then a file of it is not there; with the engine, the source does not compile.
    // Someone who reads never has the source in the paper's place: the paper says that it is being typeset (no line
    // over the bar says it too), then that it is not, with the reason and the way to its source.
    let come!: () => void,
      there = false,
      wrong = true;
    const slow = new Promise<void>((done) => (come = done));
    await page.route(/renderer\.wasm$/, async (r) => {
      await slow;
      return there ? r.fallback() : r.fulfill({ status: 404, body: "" });
    });
    // The paper's own file names three font files of its folder at its end (one is there, one is no typeface, one is
    // not there), and has text that no typeface has, as its chapter has. (Its Bengali and the chapter's Thai have one:
    // the engine brings a typeface for a script when the paper first has it.)
    const own = `${readFileSync("templates/typst/main.typ", "utf8")}\n// "fonts/Type.ttf"\n// "fonts/No.ttf" "fonts/Gone.otf"\n#text(font: "Special Elite")[Typed 你好 ওহে 🙂.]\n#include "ch.typ"\n`;
    await page.route(/typst\/main\.typ$/, (r) => r.fulfill({ body: wrong ? "= Notes\n\nThe sum is #total.\n" : own }));
    await page.route(/typst\/fonts\/Type\.ttf$/, (r) => r.fulfill({ path: "shared/logo/SpecialElite-Regular.ttf" }));
    await page.route(/typst\/fonts\/No\.ttf$/, (r) => r.fulfill({ body: "no typeface" }));
    // (The chapter has a function of a package of Typst's registry, which has it from another package: each one's
    // archive comes from beside the engine, where Erga has it, before Typst starts: Typst asks one time, and keeps a "none".)
    const toml = (name: string) => `[package]\nname = "${name}"\nversion = "0.1.0"\nentrypoint = "lib.typ"\n`;
    const libs = { mine: '#import "@preview/other:0.1.0": two\n#let twice(x) = two * x\n', other: "#let two = 2\n" };
    const packages: string[] = [];
    await page.route(/typst\/packages\/preview\/(mine|other)-0\.1\.0\.tar\.gz$/, (r) => {
      const name = /(mine|other)-/.exec(r.request().url())![1] as keyof typeof libs;
      packages.push(name);
      return r.fulfill({ body: gzipSync(tar({ "typst.toml": toml(name), "lib.typ": libs[name] })) });
    });
    await page.route(/typst\/ch\.typ$/, (r) => r.fulfill({ body: `#import "@preview/mine:0.1.0": twice\n${HINDI}\n한 ไทย हि #twice(21)` }));
    const warned: string[] = [],
      named = own.slice(0, own.indexOf("// ")).split("\n").length;
    page.on("console", (m) => m.type() == "warning" && warned.push(m.text().replace(/^.*typst\/|: put .*$/g, "")));
    // (The typefaces that the engine asks for by a script of the paper's text, each one time: the folder has four of
    // them; those for Korean and Chinese are not in it, and no plain server has them: Erga would fetch them.)
    const asked = new Set<string>();
    page.on("request", (r) => {
      const name = /typst\/fonts\/(Noto\w+)-Regular/.exec(r.url())?.[1];
      if (name) asked.add(name);
    });
    await page.route(/typst\/fonts\/NotoSerif(KR|SC|TC)/, (r) => r.fulfill({ status: 404, body: "" }));
    // (The one for Japanese is slow to say that it is not there.)
    let kana!: () => void;
    const slowKana = new Promise<void>((done) => (kana = done));
    await page.route(/typst\/fonts\/NotoSerifJP/, async (r) => {
      await slowKana;
      return r.fulfill({ status: 404, body: "" });
    });
    await page.goto(`${SITE}typst/index.html`);
    const shows = () =>
      paper<[string, boolean, string | null]>(
        `[getComputedStyle(r.querySelector(".paper"), "::before").content, [...r.querySelectorAll(".plainb")].some((e) => e.getClientRects().length > 0), r.querySelector(".news.say").hidden ? null : r.querySelector(".news.say").textContent]`
      );
    const NOT = '"This paper is not typeset."';
    await expect.poll(shows).toEqual([expect.stringMatching(/^"Typesetting the paper…/), false, null]);
    come();
    await expect.poll(shows).toEqual([NOT, false, "Typst did not load (renderer.wasm: 404). Try again Show source"]);
    // Try again, and the engine's file is there.
    there = true;
    await page.locator("[data-typeset] .news.say .act").first().click();
    await expect.poll(shows).toEqual([NOT, false, "Line 3: Unknown variable: total. Show source"]);
    await page.locator("[data-typeset] .news.say .act").click();
    expect(await shows()).toEqual(["none", true, "Line 3: Unknown variable: total."]);
    // (A paper of Latin text asks for no typeface but Typst's own: it holds no more than it did.)
    expect([...asked]).toEqual([]);
    // The paper's own file, which compiles: the paper is typeset.
    wrong = false;
    await page.reload();
    await expect
      .poll(() => paper<boolean>(`!!r.querySelector(".master svg") && !r.querySelector(".paper.plain")`), { timeout: 20_000 })
      .toBe(true);
    // The typeface is the paper's now: Typst knows its family. The text that no typeface has is said, with its line.
    await expect
      .poll(() => warned)
      .toEqual([
        `main.typ:${named + 1}: file not found (hint: "fonts/Gone.otf" is not in the paper's folder)`,
        `main.typ:${named + 1}: "fonts/No.ttf" is no typeface (hint: Typst reads TTF and OTF files)`,
        `main.typ:${named + 2}: no typeface of this paper has 你 好 (hint: they print as boxes or not at all`,
        "ch.typ:3: no typeface of this paper has 한 (hint: it prints as a box or not at all",
      ]);
    expect(packages).toEqual(["mine", "other"]);
    expect([...asked]).toEqual([
      "NotoSerifBengali",
      "NotoSerifThai",
      "NotoSerifKR",
      "NotoSerifSC",
      "NotoSerifTC",
      "NotoSerifDevanagari",
      "NotoEmoji",
    ]);
    expect(await paper<string>(`r.querySelector(".bar").textContent`)).toBe("EditPDF");
    await page.locator("[data-typeset] .erga-btn").first().click();
    // (The pencil's bar counts the pages, which nobody asked for while the paper was only read.)
    await expect.poll(() => paper<string>(`r.querySelector(".count").textContent`)).toMatch(/^1 page · \d+ words$/);
    await page.locator("[data-typeset] .blk").nth(1).click();
    // (The caret is in the word that the click was on: to the block's end.)
    await page.keyboard.press("ControlOrMeta+ArrowDown");
    await page.keyboard.type(" Kept.");
    await expect
      .poll(() =>
        page.evaluate(() => (JSON.parse(localStorage.getItem("erga-typeset:/typst/main.typ") ?? "null") as { text: string } | null)?.text)
      )
      .toContain("a new section. Kept.\n");
    expect(await paper<string>(`r.querySelector(".news.draft .kept").textContent`)).toBe("Edits are kept in this browser only.");
    // A script that the paper had not: its typeface is asked for, and while the answer is long in coming the line
    // over the bar says what the paper waits for, with the page as it was. Then the paper is typeset, with its warning.
    const says = async () => (await shows())[2];
    await page.keyboard.type("あ");
    await expect.poll(says).toBe("Loading a typeface for this paper's text…");
    kana();
    await expect.poll(says).not.toBe("Loading a typeface for this paper's text…");
    await page.keyboard.press("Backspace");
    expect([...asked].slice(7)).toEqual(["NotoSerifJP"]);
    // (The files that were not there, and the error that the page said on purpose, are not the test's.)
    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 404|main\.typ:3: /.test(e)));
    // The line that names the typeface's file leaves the source: the typeface is the paper's no longer.
    // (Its file is the last of the paper's font files: the others are as they were, and one fewer.)
    await page.locator("[data-typeset] .blk").last().click();
    for (const key of ["Meta+ArrowUp", "Shift+ArrowDown", "Backspace"]) await page.keyboard.press(key);
    await expect
      .poll(() => warned.slice(-4))
      .toEqual([
        `main.typ:${named + 1}: unknown font family: special elite (hint`,
        `main.typ:${named}: file not found (hint: "fonts/Gone.otf" is not in the paper's folder)`,
        `main.typ:${named}: "fonts/No.ttf" is no typeface (hint: Typst reads TTF and OTF files)`,
        `main.typ:${named + 1}: no typeface of this paper has 你 好 (hint: they print as boxes or not at all`,
      ]);
  });
});
