// window.erga (contracts/page/address.ts): frozen page contract with live getters for slug renames and clean public URL resolution.

import { expect, test } from "bun:test";
import { makeErgaPage, prefixAt, resolvePageUrl } from "../../../contracts/page/address.ts";

test("makeErgaPage returns a frozen object with live address and page getters", () => {
  let addr = "https://example.com/ada/notes/";
  let pg = "index.html";
  const erga = makeErgaPage(
    () => addr,
    () => pg
  );
  expect(Object.isFrozen(erga)).toBe(true);
  expect(erga.address).toBe("https://example.com/ada/notes");
  expect(erga.page).toBe("index.html");
  expect(erga.url("projects/demo/index.html")).toBe("https://example.com/ada/notes/projects/demo");

  // Live slug rename updates address and url() immediately without replacing the frozen object.
  addr = "https://example.com/ada/renamed";
  pg = "projects/demo/index.html";
  expect(erga.address).toBe("https://example.com/ada/renamed");
  expect(erga.page).toBe("projects/demo/index.html");
  expect(erga.url("../other/index.html")).toBe("https://example.com/ada/renamed/projects/other");
  expect(erga.url("../../index.html")).toBe("https://example.com/ada/renamed");
});

test("resolvePageUrl canonicalizes HTML pages, preserves non-HTML files, queries, hashes, root-relative and external links", () => {
  const addr = "https://example.com/ada/notes";
  expect(resolvePageUrl(addr, "index.html", "index.html")).toBe(addr);
  expect(resolvePageUrl(addr, "index.html", "")).toBe(addr);
  expect(resolvePageUrl(addr, "index.html", "about.html")).toBe(`${addr}/about`);
  expect(resolvePageUrl(addr, "index.html", "projects/a/index.html")).toBe(`${addr}/projects/a`);
  expect(resolvePageUrl(addr, "index.html", "projects/a/")).toBe(`${addr}/projects/a`);
  expect(resolvePageUrl(addr, "index.html", "projects/a/index.html?tab=2#sec")).toBe(`${addr}/projects/a?tab=2#sec`);
  expect(resolvePageUrl(addr, "projects/a/post.html", "#top")).toBe(`${addr}/projects/a/post#top`);
  expect(resolvePageUrl(addr, "projects/a/post.html", "?v=1")).toBe(`${addr}/projects/a/post?v=1`);
  expect(resolvePageUrl(addr, "projects/a/post.html", "../../data/secrets.json")).toBe(`${addr}/data/secrets.json`);
  expect(resolvePageUrl(addr, "index.html", "docs/my report.pdf")).toBe(`${addr}/docs/my%20report.pdf`);
  expect(resolvePageUrl(addr, "index.html", "/documents")).toBe("https://example.com/documents");
  expect(resolvePageUrl(addr, "index.html", "https://other.example/x?y=1")).toBe("https://other.example/x?y=1");
  expect(resolvePageUrl(addr, "index.html", "mailto:ada@example.com")).toBe("mailto:ada@example.com");

  // Published site at domain root (no document path prefix).
  const site = "https://site.example.com";
  expect(resolvePageUrl(site, "index.html", "index.html")).toBe(site);
  expect(resolvePageUrl(site, "index.html", "?x=1")).toBe(`${site}/?x=1`);
  expect(resolvePageUrl(site, "index.html", "blog/post.html")).toBe(`${site}/blog/post`);
  expect(resolvePageUrl(site, "blog/post.html", "../about.html")).toBe(`${site}/about`);
  expect(resolvePageUrl(site, "blog/post.html", "/contact")).toBe(`${site}/contact`);
});

test("a page in a frame at the document's old address has its files under that address, not under the new one", () => {
  // (Seen in WebKit: a paper's title changed its address as it loaded; the page then said it was index.html of
  // "/ada/thesis/" at "/ada/untitled-paper/notes/a.html".)
  expect(prefixAt("/ada/untitled-paper/notes/a.html", "/ada/thesis/")).toBe("/ada/untitled-paper/");
  expect(prefixAt("/ada/untitled-paper/", "/ada/thesis/")).toBe("/ada/untitled-paper/");
  expect(prefixAt("/ada/thesis/notes/a.html", "/ada/thesis/")).toBe("/ada/thesis/");
  expect(prefixAt("/_home/index.html", "/_home/")).toBe("/_home/");
});
