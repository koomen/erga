// The band above the page takes its background (its own colour; else a gradient's colour at the top), and the canvas
// around the frame its background's layers: what the browser gives the canvas (the root's, or the body's when the
// root has none), placed against the root's box. An image goes as its file, fetched here; one that can't be is left out.

import { clearColor } from "../../shared/browser/page-color";

/** The page's canvas, as it goes to the viewer (client/viewer/band.ts draws it). */
type Canvas = {
  color: string;
  image: string;
  files: Blob[];
  urls?: string[];
  size?: string;
  position?: string;
  repeat?: string;
  tile?: boolean;
  fixed?: boolean;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
};

/** The page has a body to measure, or it has none and is parsed. */
export const ready = () => !!document.body || document.readyState != "loading";

/** The colour of a background: its own, else its gradient's at the top; "" for none. */
function solid(cs: CSSStyleDeclaration) {
  const c = cs.backgroundColor;
  if (!clearColor(c)) return c;
  const img = cs.backgroundImage,
    stops = img && img != "none" && /gradient/.test(img) ? img.match(/rgba?\([^)]*\)/g) : null;
  if (stops) return /^linear-gradient\((to top|0deg|360deg)[,)]/.test(img) ? stops[stops.length - 1] : stops[0];
  return "";
}

/** A background property's value, layer by layer. */
function layers(v: string) {
  const out: string[] = [];
  let depth = 0,
    quote = "",
    from = 0;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (quote) {
      if (ch == "\\") i++;
      else if (ch == quote) quote = "";
    } else if (ch == '"' || ch == "'") quote = ch;
    else if (ch == "(") depth++;
    else if (ch == ")") depth--;
    else if (ch == "," && !depth) {
      out.push(v.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(v.slice(from).trim());
  return out;
}

/** `changed`: a picture of the background came. */
export function pageBackground(changed: () => void) {
  const root = document.documentElement;
  function colour() {
    if (!ready()) return null;
    let c = solid(getComputedStyle(root));
    if (!c && document.body) c = solid(getComputedStyle(document.body));
    return c;
  }
  const pictures: Record<string, Blob | null | undefined> = {};
  function picture(u: string) {
    if (u in pictures) return pictures[u];
    pictures[u] = undefined;
    fetch(u)
      .then((r) => (r.ok ? r.blob() : null))
      .then(
        (b) => {
          pictures[u] = b && /^image\//.test(b.type) && b.size < 4e6 ? b : null;
        },
        () => {
          pictures[u] = null;
        }
      )
      .then(changed);
    return undefined;
  }
  function canvas(): Canvas | null {
    if (!ready()) return null;
    let cs = getComputedStyle(root);
    if (cs.backgroundImage == "none" && clearColor(cs.backgroundColor) && document.body) cs = getComputedStyle(document.body);
    const c: Canvas = { color: clearColor(cs.backgroundColor) ? "" : cs.backgroundColor, image: "", files: [], urls: [] };
    if (cs.backgroundImage == "none") return c;
    const images = layers(cs.backgroundImage),
      sizes = layers(cs.backgroundSize),
      repeats = layers(cs.backgroundRepeat);
    let tile = false;
    for (let i = 0; i < images.length; i++) {
      const m = /^url\("((?:[^"\\]|\\.)*)"\)$/.exec(images[i]);
      if (m) {
        const file = picture(m[1]);
        if (file === undefined) return null;
        if (!file) {
          images[i] = "none";
          continue;
        }
        images[i] = 'url("erga-file:' + c.files.length + '")';
        c.files.push(file);
        c.urls!.push(m[1]);
      } else if (!/^(repeating-)?(linear|radial|conic)-gradient\(/.test(images[i])) {
        images[i] = "none";
        continue;
      }
      const size = sizes[i % sizes.length],
        whole = /^(cover|contain|100%( 100%| auto)?|auto( 100%| auto)?)$/.test(size) && !(m && /^auto( auto)?$/.test(size));
      if ((!whole || /^repeating-/.test(images[i])) && repeats[i % repeats.length] != "no-repeat") tile = true;
    }
    if (images.every((v) => v == "none")) return c;
    const r = root.getBoundingClientRect(),
      fixed = /fixed/.test(cs.backgroundAttachment);
    c.image = images.join(", ");
    c.size = cs.backgroundSize;
    c.position = cs.backgroundPosition;
    c.repeat = cs.backgroundRepeat;
    c.tile = tile;
    c.fixed = fixed;
    c.x = fixed ? 0 : r.left + scrollX;
    c.y = fixed ? 0 : r.top + scrollY;
    c.w = fixed ? innerWidth : r.width;
    c.h = fixed ? innerHeight : r.height;
    return c;
  }

  return { colour, canvas };
}
