// A page's head (shared/page-head.ts): its title, description, icon and link picture, read from its <head> and written
// back into it, the rest of the page as it was.

import { expect, test } from "bun:test";
import { headOf, headUrl, ownIcon, tabTitle, withHead } from "../../../shared/page-head";

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Old &amp; tired</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
<h1>Hi</h1>
<svg><title>Not the page's</title></svg>
</body>
</html>
`;

test("reads only the head's tags, decoded, and leaves out what it hasn't", () => {
  expect(headOf(PAGE)).toEqual({ title: "Old & tired" });
  const full = `<head><meta content='A "fine" page' NAME=description><link href="i.png" rel="shortcut icon"><meta property="og:image" content="card.png"></head>`;
  expect(headOf(full)).toEqual({ description: 'A "fine" page', icon: "i.png", image: "card.png" });
  // (With no quotes, a value ends at a space or the tag's end: its "=" and its last "/" are its own.)
  expect(headOf(`<head><link rel=icon href=/i.png?v=2><meta property=og:image content=https://example.com/a/>`)).toEqual({
    icon: "/i.png?v=2",
    image: "https://example.com/a/",
  });
  expect(headOf("<body><title>x</title></body>")).toEqual({});
});

test("sets, replaces and removes each tag, with the head's indent, and changes nothing else", () => {
  const set = withHead(PAGE, { title: "New <one>", description: "About it", icon: "favicon.png", image: "card.png" });
  expect(headOf(set)).toEqual({ title: "New <one>", description: "About it", icon: "favicon.png", image: "card.png" });
  expect(set).toContain(
    `  <title>New &lt;one&gt;</title>\n  <meta name="description" content="About it">\n  <link rel="icon" href="favicon.png">\n  <meta property="og:image" content="card.png">\n  <link rel="stylesheet"`
  );
  expect(set.slice(set.indexOf("<body>"))).toBe(PAGE.slice(PAGE.indexOf("<body>")));
  // "" removes a tag, with its line; what isn't given stays.
  const back = withHead(set, { description: "", icon: "", image: "" });
  expect(headOf(back)).toEqual({ title: "New <one>" });
  expect(back).toBe(PAGE.replace("Old &amp; tired", "New &lt;one&gt;"));
  // The same value changes nothing.
  expect(withHead(PAGE, { title: "Old & tired" })).toBe(PAGE);
});

test("a page with no head, or no title, gets one", () => {
  const bare = "<!doctype html>\n<html>\n<body><p>x</p></body>\n</html>";
  const out = withHead(bare, { title: "T" });
  expect(out).toBe("<!doctype html>\n<html>\n<head>\n<title>T</title>\n</head>\n<body><p>x</p></body>\n</html>");
  expect(headOf(withHead("<p>x</p>", { description: "D" }))).toEqual({ description: "D" });
  expect(withHead("<head><meta charset=utf-8></head>", { title: "T" })).toBe("<head><meta charset=utf-8>\n<title>T</title></head>");
});

test("the tab's title, and the head's addresses as the viewer loads them", () => {
  expect(tabTitle({ title: "Mine" }, "Doc")).toBe("Mine");
  expect(tabTitle({ title: "Untitled" }, "Doc")).toBe("Doc");
  expect(tabTitle({}, "Doc")).toBe("Doc");
  const files = "https://p.example/t/tok/";
  expect(headUrl("favicon.png", "index.html", files)).toBe(files + "favicon.png");
  expect(headUrl("../img/a.png", "blog/post.html", files)).toBe(files + "img/a.png");
  expect(headUrl("/img/a.png", "blog/post.html", files)).toBe(files + "img/a.png");
  expect(headUrl("https://cdn.example/a.png", "index.html", files)).toBe("https://cdn.example/a.png");
  expect(headUrl("data:image/png;base64,AAAA", "index.html", files)).toBe("data:image/png;base64,AAAA");
  expect(headUrl("javascript:alert(1)", "index.html", files)).toBeNull();
});

test("the icon the documents list shows is a file of the document or a small picture in the head, never another site's", () => {
  const icon = (href: string, file = "index.html") => ownIcon(`<head><link rel="icon" href="${href}"></head>`, file);
  // A file: its path from the document's top, whatever page names it, and never above the top.
  expect([icon("pin.svg"), icon("../art/pin%20a.svg?v=2", "notes/week.html"), icon("../../../pin.svg")]).toEqual([
    "pin.svg",
    "art/pin%20a.svg?v=2",
    "pin.svg",
  ]);
  const dot = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E";
  expect([icon(dot), icon(`data:image/png;base64,${"A".repeat(6000)}`), icon("data:text/html,x")]).toEqual([dot, null, null]);
  // Another site's is never loaded from the list: opening one's documents would tell that site.
  expect([icon("https://example.com/i.png"), icon("//example.com/i.png"), ownIcon("<h1>None</h1>", "index.html")]).toEqual([
    null,
    null,
    null,
  ]);
});
