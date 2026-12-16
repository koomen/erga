// Files dropped, pasted or picked for the page in the editor (frame.ts hands them here): each gets its path in the
// document's files and its element on the page at once, and the viewer sends its bytes (client/shell/uploads.ts). This
// keeps what is on its way: where a drop goes in the text (`drops`, mapped through the edits meanwhile), the paths that
// were on their way while the page was open (`awaited`: when one comes, its elements load it in place), and the files
// this editor put on the page that are still on their way, each with its address there (`placed`: Undo cancels one).

import type { Collab } from "./collab";
import type { Page } from "./page";
import type { pageAlerts } from "./alerts";
import type { mountPending } from "./pending";
import type { TextEditor } from "../../contracts/page/editor";
import { LOADING_AGAIN, type PlacedFile } from "./drop";
import { imageSize, pathFor } from "./uploads";
import { baseName, encodePath } from "../../document/model/pages";
import { filePaths, stamp, texts, type DocSet } from "../../document/model/content";
import { elementOf } from "../../shared/browser/uploads";
import type { Author } from "../../shared/author";

export function dropFilesOf(o: {
  alerts: ReturnType<typeof pageAlerts>;
  pending: Pick<ReturnType<typeof mountPending>, "add">;
  shell: string;
  /** From the page's folder to the document's (a page in blog/: "../"). */
  up: string;
  /** The room, while the editor is on the page and takes files; else null. */
  ready: () => Collab | null;
  page: () => Page | null;
  editor: () => TextEditor | null;
}) {
  const drops = new Set<{ at: number }>(),
    awaited = new Set<string>(),
    placed = new Map<string, string>();
  /** Files dropped or pasted can't go in: an alert says why. */
  function refused(why: string) {
    o.alerts.raise({ key: `drop:${why}`, kind: "error", source: "upload", title: "The file wasn't added", detail: why });
  }

  /** The page puts a file in itself (its answer's `take`: drop.ts): why not, if it says so or throws. */
  function took(take: (file: PlacedFile, bytes: File) => unknown, file: PlacedFile, bytes: File): string | null {
    try {
      const said = take(file, bytes);
      return typeof said == "string" ? said : null;
    } catch (e) {
      console.error("window.ergaDrop's take:", e);
      return "the page could not take the file";
    }
  }

  /**
   * Files dropped, pasted or picked for the page: each gets its path in the document's files and its element on the page
   * at once (an image with its size), and the viewer sends its bytes (client/shell/uploads.ts). Its element goes into
   * the text at `at`; or, dropped at a `point` that isn't the text's, where the page itself places it (its
   * window.ergaDrop names one of its own edits, or takes the file itself: drop.ts). A file with no place on the page goes to the document's files
   * all the same, and the viewer says so.
   */
  async function drop(list: File[], to: { at: number } | { point: { x: number; y: number } | null }) {
    // (Its state is on its way to the page that comes: what's dropped now would have nowhere to go in.)
    const collab = o.ready();
    if (!collab) return refused(LOADING_AGAIN);
    const place = "at" in to ? { at: to.at } : null;
    if (place) drops.add(place);
    const taken = new Set([...filePaths(collab.doc), ...awaited].map((p) => p.toLowerCase()));
    const named: { file: File; path: string; noPlace?: string }[] = list.slice(0, 50).map((file) => ({ file, path: pathFor(file, taken) }));
    for (const f of named) awaited.add(f.path);
    const was = o.page();
    const sizes = await Promise.all(named.map((f) => imageSize(f.file)));
    if (place) drops.delete(place);
    // The editor stopped (or another took its place) while they were measured: no place on the page is theirs now. They
    // go to the document's files all the same, and the viewer says so (client/shell/uploads.ts, noPlace).
    const page = o.page();
    if (!page || page != was) {
      for (const f of named) f.noPlace = "the editor closed before the file went in";
      window.parent?.postMessage({ type: "erga-upload", files: named }, o.shell);
      return;
    }
    const items = named.map((f, i) => ({
      href: o.up + encodePath(f.path),
      name: baseName(f.path),
      image: f.path.startsWith("images/"),
      ...sizes[i],
    }));
    let own = false;
    if (place) {
      if (!o.editor()?.insertFiles(place.at, items))
        return refused("The text where the file was dropped changed meanwhile. Drop it again.");
    } else {
      // The page's own place for them, now that their names and sizes are known; each goes in by the page's own edit.
      const point = "point" in to ? to.point : null;
      const where =
        point &&
        page.placeAt(
          point.x,
          point.y,
          items.map((i, n) => ({
            kind: i.image ? "image" : "file",
            type: named[n].file.type,
            name: i.name,
            width: i.width,
            height: i.height,
          })),
          true
        );
      let why = where ? null : "";
      for (const [n, i] of items.entries()) {
        const file = { src: i.href, name: i.name, width: i.width, height: i.height };
        // (A page that takes the files itself has a word on each; its own edit that fails, fails for the rest too.)
        if (where && "take" in where) {
          why = took(where.take, file, named[n].file);
          // (It shows the file from its bytes, and asked for none: it hears when the file is there, and of each change.)
          if (why == null) window.__ergaReader?.took?.(named[n].path);
        } else why ??= await page.dropEdit(where!.edit, { ...where!.input, file, index: n });
        if (why != null) named[n].noPlace = why;
      }
      // (What the page put in itself is in none of its elements: nothing shows it on its way, and no Undo of the
      // page's text takes it out.)
      own = !!where && "take" in where;
    }
    named.forEach((f, i) => {
      if (f.noPlace != null || own) return;
      placed.set(f.path, items[i].href);
      o.pending.add(f.path, f.file);
    });
    window.parent?.postMessage({ type: "erga-upload", files: named, ...("point" in to && to.point ? { point: to.point } : {}) }, o.shell);
  }
  return { drops, awaited, placed, refused, drop };
}

/** An upload taken back: each page that this tab holds (its own, and those it opened) shows it no more. */
export function takeOutUpload(doc: DocSet, path: string, me: Author): void {
  doc.transact(() => {
    for (const [pg, text] of texts(doc)) {
      if (!/\.html?$/i.test(pg)) continue;
      const at = elementOf(text.toString(), "../".repeat(pg.split("/").length - 1) + encodePath(path));
      if (!at) continue;
      text.delete(at.from, at.to - at.from);
      stamp(text.doc!, me);
    }
  });
}
