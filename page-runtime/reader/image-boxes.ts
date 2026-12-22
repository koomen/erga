// An image that fails to load, with a size in its element: its file may be on its way (an upload's element comes
// before its bytes: page-runtime/room/pending.ts draws it for an editor). It keeps its place meanwhile: an empty picture
// of that size, by a style of the page's own (never a change of its elements), until it loads after all.
//
// Trap: an element's load event never comes to the window, though its error event does (the browser stops a load at the
// document). A listener for an image that loads is on the document.

export function keepImageBoxes(): void {
  const boxes = new Map<string, string>();
  let boxSheet: CSSStyleSheet | null = null;
  const sized = (e: Event) => {
    const i = e.target as Element | null;
    if (i?.localName != "img") return;
    const src = i.getAttribute("src"),
      w = Number(i.getAttribute("width")),
      h = Number(i.getAttribute("height"));
    if (!src || /["\\\n]/.test(src)) return;
    if (e.type == "load" ? !boxes.delete(src) : !(w > 0 && h > 0)) return;
    if (e.type == "error")
      boxes.set(
        src,
        `img[src="${src}"] { content: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'/%3E"); background: rgba(128, 128, 128, 0.12); border-radius: 4px; }`
      );
    if (!boxSheet) document.adoptedStyleSheets = [...document.adoptedStyleSheets, (boxSheet = new CSSStyleSheet())];
    boxSheet.replaceSync([...boxes.values()].join("\n"));
  };
  document.addEventListener("error", sized, true);
  document.addEventListener("load", sized, true);
}
