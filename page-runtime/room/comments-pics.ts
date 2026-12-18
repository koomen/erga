// A comment's pictures in its card (comments.ts draws the cards): small, under its text; a click opens one whole over
// the page, and a click or Esc closes it. Their bytes come from the window around the page (`picture`: comment-box.ts,
// with the person's session), once each: this page has no key to them.

import { esc } from "../../shared/html";

export function commentPictures(win: Window, root: ShadowRoot, picture: ((id: string) => Promise<Blob>) | undefined, drawn: () => void) {
  /** Each picture's address in this page (its Blob's), by id: "" while its bytes come. */
  const urls = new Map<string, string>();
  function at(id: string) {
    if (!urls.has(id) && picture) {
      urls.set(id, "");
      picture(id).then(
        (b) => {
          if (gone) return;
          urls.set(id, URL.createObjectURL(b));
          drawn();
        },
        // (Not now: the next drawing asks again.)
        () => urls.delete(id)
      );
    }
    return urls.get(id) || "";
  }
  let gone = false;
  /** The picture open whole over the page; none: null. */
  function open(id: string | null) {
    const whole = root.getElementById("whole");
    whole?.remove();
    const url = id && urls.get(id);
    if (whole || url) drawn();
    if (!url) return;
    const el = win.document.createElement("div"),
      img = win.document.createElement("img");
    el.id = "whole";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Picture");
    img.src = url;
    img.alt = "";
    el.append(img);
    el.onclick = () => open(null);
    root.append(el);
  }
  const onEsc = (e: KeyboardEvent) => {
    if (e.key == "Escape" && root.getElementById("whole")) {
      e.preventDefault();
      e.stopPropagation();
      open(null);
    }
  };
  win.addEventListener("keydown", onEsc, true);
  return {
    /** The addresses of the pictures of `comments` that have come: what their card's drawing depends on. */
    of: (comments: readonly { images?: readonly { id: string }[] }[]) =>
      comments.flatMap((c) => (c.images ?? []).map((p) => urls.get(p.id) ?? "")).join(),
    /** A comment's pictures, small, each a button that opens it. */
    html: (images: readonly { id: string }[] | undefined, mark: string) =>
      images?.length && picture
        ? `<p class="pics"${mark}>${images
            .filter((p) => /^[0-9a-f]{64}$/.test(p.id))
            .map((p, i) => {
              const url = at(p.id);
              return `<button type="button" class="pic" data-act="pic" data-pic="${p.id}" aria-label="Open picture ${i + 1}">${url ? `<img src="${esc(url)}" alt="">` : ""}</button>`;
            })
            .join("")}</p>`
        : "",
    open,
    remove() {
      gone = true;
      win.removeEventListener("keydown", onEsc, true);
      for (const url of urls.values()) if (url) URL.revokeObjectURL(url);
    },
  };
}
