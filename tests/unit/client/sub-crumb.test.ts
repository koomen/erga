// The last crumb (client/viewer/nav.ts, subCrumb): which page has one, and what it says.
import { expect, test } from "bun:test";
import { subCrumb } from "../../../client/viewer/nav";

test("the document's own page has no last crumb, whatever its head names it", () => {
  for (const path of ["", "index.html"]) {
    expect(subCrumb(path, "Home")).toBeNull();
    expect(subCrumb(path, "")).toBeNull();
  }
});

test("another page's crumb is the name its head says; with none, its file's name, a folder's for its index", () => {
  expect(subCrumb("projects/deploy/index.html", "Standard Erga at erga.example.com")).toBe("Standard Erga at erga.example.com");
  expect(subCrumb("notes.html", "Notes")).toBe("Notes");
  expect(subCrumb("blog/plain-page.html", "")).toBe("plain-page");
  expect(subCrumb("projects/deploy/index.html", "")).toBe("deploy");
});
