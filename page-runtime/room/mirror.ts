// The binding between a parse of the page's HTML (shared/manuscript.ts, parseHtml) and the live page the browser made
// from it: each element and text node of the HTML's body that the page shows is tied to its live node, by object. A
// change to the HTML (a CodeMirror ChangeSet) then becomes the exact change to the page: the smallest element that holds
// the change is brought to its new content, and only it (reconcile).
//
// Invariants: identity is by WeakMap binding (never renumbered data-erga-id); structural edits change tags only so
// character-by-character Yjs merges keep concurrent typing; a region is parsed wrapped in its own tags (expanding to its
// parent if no longer one element); and foreign nodes (extensions, page scripts, editor layers) are skipped, never failed.
//
// A node is the same node after a change when its start is untouched and maps to the new node's start: an element by
// its open tag (its content can change), a text node by its first character. A node the same in all of its range is
// kept whole, with its subtree, its state, and what the page's script did to it. An element whose open tag changed and
// whose content did not (an agent's new style on a demo that the page's script mounted) is the same node, its attributes
// set. Nodes of others in the page (an extension's element, the editor's layers) are not bound, and stay where they are.

import { ChangeSet } from "@codemirror/state";
import * as M from "../../shared/manuscript";

/** Elements a change in which makes the page load again: the browser runs scripts / resolves base URLs only on load. */
const RUN = new Set(["script", "base"]);
/** Elements whose children the browser builds its own way (a <tbody> it adds, SVG's namespace): made from HTML, never in parts. */
const WHOLE = new Set(["table", "thead", "tbody", "tfoot", "tr", "colgroup", "svg", "math", "select", "template", "noscript"]);
/** Elements whose content the binding does not go into. */
const OPAQUE = new Set(["svg", "math", "select", "template", "noscript", "textarea", "title"]);
const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
/** The page's own parts: in a template the parser drops their tags, so none is made from its tag alone. */
const TOP = /^(html|head|body|frameset|frame)$/;

type Range = { fa: number; ta: number };
type ReconcilePlan =
  | { kind: "attrs"; target: M.ElementNode; live: Element; was: Map<string, string>; now: Map<string, string> }
  | { kind: "text"; target: M.ElementNode; live: Element; paint?: () => void }
  | {
      kind: "region";
      target: M.ElementNode;
      live: Node;
      fresh: M.ElementNode;
      old: M.SourceNode[];
      keep: Map<number, M.SourceNode[]>;
      wholeOld: Map<M.SourceNode, { from: number; to: number }>;
      same: Same;
    };
/**
 * Old elements whose open tag a change touched, by where their content starts now, with their open tag and content:
 * a new element there of the same tag and content is the same live node with new attributes (a demo that the page's
 * script mounted in it, a shadow root, stays).
 */
type Same = Map<number, { node: M.ElementNode; open: string; content: string }>;

export class Mirror {
  /** Source node to live node. */
  private dom = new Map<M.SourceNode, Node>();
  /** Live node to source node. */
  private live = new WeakMap<Node, M.SourceNode>();
  /** Text nodes created or bound by this mirror, so foreign text nodes added by scripts/extensions are never deleted. */
  private ownedText = new WeakSet<Text>();

  private constructor(
    readonly doc: Document,
    readonly root: M.ElementNode,
    readonly body: M.ElementNode,
    readonly head: M.ElementNode | null
  ) {}

  /** Binds a parse of `src` to the page in `doc`; null if the page has no body. */
  static bind(doc: Document, root: M.ElementNode, src: string): Mirror | null {
    const body = findBody(root);
    if (!doc.body) return null;
    // The <html> and the <head> too, where the source has them: their attributes, its styles and title change in place.
    const html = root.children.find((c): c is M.ElementNode => c.kind == "element" && c.tag == "html");
    const head = (html ?? root).children.find((c): c is M.ElementNode => c.kind == "element" && c.tag == "head") ?? null;
    const m = new Mirror(doc, root, body, head);
    if (html) m.set(html, doc.documentElement);
    if (head && doc.head) {
      m.set(head, doc.head);
      m.bindChildren(head, doc.head, src);
    } else {
      // A leading data-copy script goes into the browser's implicit head. Bind it here so it
      // cannot take the place of the first executable script in the body.
      const copy = doc.head?.querySelector("script[data-copy]");
      if (copy) {
        const node = (html ?? root).children.find(
          (n) => n.kind == "element" && n.tag == "script" && m.attrsOf(src.slice(n.from, n.openTo), n.tag)?.has("data-copy")
        );
        if (node) m.set(node, copy);
      }
    }
    m.set(body, doc.body);
    m.bindChildren(body, doc.body, src);
    return m;
  }

  nodeOf(n: M.SourceNode): Node | undefined {
    return this.dom.get(n);
  }

  sourceOf(n: Node): M.SourceNode | undefined {
    return this.live.get(n);
  }

  /** Only pages with a phrase editor can patch a script in place. Null asks for a reload. */
  planCopy?: (node: M.ElementNode, src: string, text: string) => (() => void) | null;

  /**
   * Draws a bound element's content again from the HTML, keeping none of it: what others put in it goes too (their
   * nodes in place of ours). The source nodes stay the same objects, bound to the new live nodes.
   */
  redraw(s: M.ElementNode, src: string, decode: M.EntityDecoder): void {
    const el = this.dom.get(s);
    if (!el) return;
    const unbind = (n: M.ElementNode) => {
      for (const c of n.children) {
        const l = this.dom.get(c);
        this.dom.delete(c);
        if (l) this.live.delete(l);
        if (c.kind == "element") unbind(c);
      }
    };
    unbind(s);
    (el as Element).replaceChildren();
    s.children = this.build(s.children, s, el, src, new Map(), new Map(), new Map(), decode, new Set());
    for (const k of s.children) if (k.kind == "element") k.parent = s;
  }

  private set(s: M.SourceNode, n: Node): void {
    this.dom.set(s, n);
    this.live.set(n, s);
    ours.add(n);
    if (n.nodeType == 3) this.ownedText.add(n as Text);
  }

  /** Binds the children of a source element to those of its live element, in order, passing over nodes of others. */
  private bindChildren(s: M.ElementNode, el: Node, src: string): void {
    if (OPAQUE.has(s.tag)) return;
    let cur = el.firstChild;
    for (const c of s.children) {
      if (c.kind == "text") {
        // Past the elements of others to the text; a text of only whitespace the browser can drop has no live node.
        if (/\S/.test(src.slice(c.from, c.to))) while (cur && cur.nodeType != 3) cur = cur.nextSibling;
        if (cur?.nodeType == 3) {
          this.set(c, cur);
          cur = cur.nextSibling;
        }
        continue;
      }
      if (c.tag == "#comment" || c.tag.startsWith("!") || (c.tag == "script" && this.dom.has(c))) continue;
      // Past the nodes of others (an extension's element, or Erga's own injected head/control nodes) to the element of this name.
      // A row of a table whose HTML has no <tbody> is in the one the browser adds.
      let at = cur;
      while (
        at &&
        !(
          at.nodeType == 1 &&
          (at as Element).localName == c.tag &&
          !(at as Element).hasAttribute("data-erga") &&
          !(at as Element).localName.startsWith("erga-")
        )
      )
        at = c.tag == "tr" && at.nodeName == "TBODY" && s.tag == "table" ? at.firstChild : at.nextSibling;
      // Not in the page here (an element the browser put in the head: a page with no <body> tag): left unbound.
      if (!at) continue;
      this.set(c, at);
      this.bindChildren(c, at, src);
      cur = at.nextSibling;
    }
  }

  /**
   * Whether the tree is `want`, the parse of the source: each element, by its tag and its start. After a change went
   * in place it is; if not, the page does not show the source (render.ts loads it again).
   */
  agrees(want: M.ElementNode): boolean {
    const els = (n: M.ElementNode) => n.children.filter((c): c is M.ElementNode => c.kind == "element");
    const same = (a: M.ElementNode, b: M.ElementNode): boolean => {
      const x = els(a),
        y = els(b);
      return x.length == y.length && x.every((c, i) => c.tag == y[i].tag && c.from == y[i].from && same(c, y[i]));
    };
    return same(this.root, want);
  }

  /** Moves the tree's positions through a change that the page does not show (render.ts, follow). */
  move(changes: ChangeSet): void {
    mapTree(this.root, changes);
  }

  /**
   * Whether `changes` from `oldSrc` to `newSrc` can be reconciled in place without mutating the DOM or binding.
   */
  canReconcile(changes: ChangeSet, oldSrc: string, newSrc: string): boolean {
    return this.plan(changes, oldSrc, newSrc) != null;
  }

  /**
   * Brings the page to `newSrc`, the HTML after `changes`, in place: the smallest bound element that holds every change
   * gets its new content. The tree (`root`) is the parse of `newSrc` after it. Returns that element, or null, with
   * nothing changed, if the change can't be made in place (a script or style changed, or the change is outside the
   * body): the page must then load again.
   */
  reconcile(changes: ChangeSet, oldSrc: string, newSrc: string, decode: M.EntityDecoder): M.ElementNode | null {
    const planned = this.plan(changes, oldSrc, newSrc);
    if (!planned) return null;
    if (planned.kind == "attrs") {
      const { target, live, was, now } = planned;
      mapTree(this.root, changes);
      setAttrs(live, was, now);
      return target;
    }
    if (planned.kind == "text") {
      const { target, live } = planned;
      mapTree(this.root, changes);
      for (const c of target.children) {
        c.from = target.openTo;
        c.to = target.closeFrom;
      }
      const text = newSrc.slice(target.openTo, target.closeFrom);
      planned.paint?.();
      live.textContent = target.tag == "title" ? M.decodeText(newSrc, target.openTo, target.closeFrom, false, decode).text : text;
      return target;
    }
    const { target: e, live: liveE, fresh, old, keep, wholeOld, same } = planned;
    // The tree's positions, outside the region and in what is kept whole, move through the change.
    mapTree(this.root, changes);
    // Keep old live bindings available during `build` so elements and text nodes whose open tag / start wasn't
    // touched are reused in place (preserving script state like `.hidden` and avoiding needless DOM replacements).
    const keptWhole = new Set<M.SourceNode>();
    const kids = this.build(fresh.children, e, liveE, newSrc, keep, wholeOld, same, decode, keptWhole);
    for (const n of old) {
      if (keptWhole.has(n)) continue;
      const l = this.dom.get(n);
      if (!l) continue;
      this.dom.delete(n);
      this.live.delete(l);
    }
    e.children = kids;
    for (const k of kids) if (k.kind == "element") k.parent = e;
    return e;
  }

  /** Pure planning phase for `reconcile`: validates targets and live DOM connectivity without mutating anything. */
  private plan(changes: ChangeSet, oldSrc: string, newSrc: string): ReconcilePlan | null {
    const ranges: Range[] = [];
    changes.iterChangedRanges((fa, ta) => ranges.push({ fa, ta }));
    if (!ranges.length) return null;
    const lo = ranges[0].fa,
      hi = ranges[ranges.length - 1].ta;
    // The deepest bound element that holds every change, its tags included.
    let t: M.ElementNode | null = null;
    for (let at = this.root; ; ) {
      const c = at.children.find((c): c is M.ElementNode => c.kind == "element" && c.from <= lo && hi <= c.to);
      if (!c) break;
      if (this.dom.has(c)) t = c;
      at = c;
    }
    const live = t && (this.dom.get(t) as Element | undefined);
    // Its attributes alone (a theme's class on the <body>, a to-do's style): set in place, those that changed. Only
    // while its tag is still one open tag: new text in the tag can end it and start elements of its own (an element
    // put in before this one, as '<section| id="a">…</section>\n<section|>': wholeTags). Those are the region's.
    if (t && live?.isConnected && lo > t.from + t.tag.length && hi < t.openTo) {
      const from = changes.mapPos(t.from, 1),
        openTo = changes.mapPos(t.openTo, -1);
      const open = M.parseHtml(newSrc.slice(from, openTo)).children;
      const was = this.attrsOf(oldSrc.slice(t.from, t.openTo), t.tag),
        now = this.attrsOf(newSrc.slice(from, openTo), t.tag);
      if (was && now && open.length == 1 && open[0].kind == "element" && open[0].openTo == openTo - from)
        return { kind: "attrs", target: t, live, was, now };
    }
    // Only the marked JSON is inert. Executable script changes still need a reload.
    if (t && live?.isConnected && (t.tag == "style" || t.tag == "title" || t.tag == "script") && t.openTo <= lo && hi <= t.closeFrom) {
      const text = newSrc.slice(changes.mapPos(t.openTo, -1), changes.mapPos(t.closeFrom, 1));
      if (text.toLowerCase().includes(`</${t.tag}`)) return null;
      if (t.tag != "script") return { kind: "text", target: t, live };
      const paint = this.planCopy?.(t, oldSrc, text);
      return paint ? { kind: "text", target: t, live, paint } : null;
    }
    // The region: the deepest bound element in <body> or <head> whose content holds every change.
    const inBody = this.body.openTo <= lo && hi <= this.body.closeFrom;
    const inHead = !inBody && !!this.head && this.dom.has(this.head) && this.head.openTo <= lo && hi <= this.head.closeFrom;
    if (!inBody && !inHead) return null;
    const container = inHead ? this.head! : this.body;
    let e = container;
    if (inBody) {
      for (;;) {
        const c = e.children.find((c): c is M.ElementNode => c.kind == "element" && !c.selfClosing && c.openTo <= lo && hi <= c.closeFrom);
        if (!c || !this.dom.has(c) || WHOLE.has(c.tag) || RUN.has(c.tag) || M.ATOMIC.has(c.tag) || c.tag == "textarea" || c.tag == "title")
          break;
        if (!this.dom.get(c)!.isConnected) return null;
        e = c;
      }
    }
    /** A change strictly inside [from, to): it overlaps it, or inserts inside it. */
    const touches = (from: number, to: number) =>
      ranges.some((r) => (r.fa < to && r.ta > from) || (r.fa == r.ta && from < r.fa && r.fa < to));
    // Its new content, parsed with its own tags around it: in context, so a tag the change typed that closes the
    // element (Enter in a paragraph: "</p><p>") shows as it does in the page. If the element is no longer one
    // element there, its parent is the region.
    let fresh: M.ElementNode;
    for (;;) {
      if (e == container) {
        const openTo = changes.mapPos(e.openTo, -1);
        fresh = M.parseHtml(newSrc.slice(openTo, changes.mapPos(e.closeFrom, 1)));
        shift(fresh, openTo);
        break;
      }
      const from = changes.mapPos(e.from, 1),
        to = changes.mapPos(e.to, -1);
      const alone = M.parseHtml(newSrc.slice(from, to)).children;
      const one = alone.length == 1 && alone[0].kind == "element" ? alone[0] : null;
      if (one && one.tag == e.tag && one.from == 0 && one.to == to - from && one.closeFrom == changes.mapPos(e.closeFrom, 1) - from) {
        fresh = one;
        shift(fresh, from);
        break;
      }
      let up = e.parent;
      while (up && up != container && !this.dom.has(up)) up = up.parent;
      if (!up) return null;
      e = up;
    }
    const liveE = this.dom.get(e);
    if (!liveE?.isConnected) return null;

    // The old nodes in the region that can be kept, by where their start is now.
    const keep = new Map<number, M.SourceNode[]>();
    const same: Same = new Map();
    const old: M.SourceNode[] = [];
    let runs = false;
    const collect = (n: M.ElementNode) => {
      for (const c of n.children) {
        old.push(c);
        if (c.kind == "text") {
          if (!touches(c.from, c.from + 1) && this.dom.has(c)) add(keep, changes.mapPos(c.from, 1), c);
          continue;
        }
        const whole = !touches(c.from, c.to);
        if (RUN.has(c.tag) && !whole) runs = true;
        if (this.dom.has(c) && !touches(c.from, c.openTo)) add(keep, changes.mapPos(c.from, 1), c);
        else if (this.dom.has(c))
          same.set(changes.mapPos(c.openTo, 1), {
            node: c,
            open: oldSrc.slice(c.from, c.openTo),
            content: oldSrc.slice(c.openTo, c.closeFrom),
          });
        collect(c);
      }
    };
    collect(e);
    if (runs) return null;
    // Planned before anything changes: a script or style that would be new is a reason to load the page again.
    const wholeOld = new Map<M.SourceNode, { from: number; to: number }>();
    for (const list of keep.values())
      for (const n of list) if (!touches(n.from, n.to)) wholeOld.set(n, { from: changes.mapPos(n.from, 1), to: changes.mapPos(n.to, -1) });
    const isKept = (n: M.SourceNode) => {
      const o = keep
        .get(n.from)
        ?.find((o) => o.kind == n.kind && (o.kind == "text" || (o as M.ElementNode).tag == (n as M.ElementNode).tag));
      const w = o && wholeOld.get(o);
      return !!w && w.from == n.from && w.to == n.to;
    };
    // (And a new <head>, <body> or <html>, in a page that had none: `build` can't make one from its tag alone.)
    const checkFresh = (n: M.ElementNode): boolean =>
      n.children.every((c) => c.kind == "text" || (RUN.has(c.tag) || TOP.test(c.tag) ? isKept(c) : isKept(c) || checkFresh(c)));
    if (!checkFresh(fresh)) return null;
    return { kind: "region", target: e, live: liveE, fresh, old, keep, wholeOld, same };
  }

  /** An open tag's attributes, as the browser reads them; null if it is not an open tag of `tag`. */
  attrsOf(open: string, tag: string): Map<string, string> | null {
    const m = new RegExp(`^<${tag}(?=[\\s/>])`, "i").exec(open);
    if (!m) return null;
    const tpl = this.doc.createElement("template");
    tpl.innerHTML = "<span" + open.slice(m[0].length);
    const el = tpl.content.firstElementChild;
    return el ? new Map([...el.attributes].map((a) => [a.name, a.value])) : null;
  }

  /** The new children of a live element, kept or made, in place in it; returns their source nodes. */
  private build(
    nodes: M.SourceNode[],
    owner: M.ElementNode,
    parent: Node,
    src: string,
    keep: Map<number, M.SourceNode[]>,
    wholeOld: Map<M.SourceNode, { from: number; to: number }>,
    same: Same,
    decode: M.EntityDecoder,
    keptWhole: Set<M.SourceNode>
  ): M.SourceNode[] {
    const out: M.SourceNode[] = [],
      liveKids: Node[] = [];
    const markWhole = (n: M.SourceNode) => {
      keptWhole.add(n);
      if (n.kind == "element") for (const c of n.children) markWhole(c);
    };
    const take = (n: M.SourceNode) => {
      const list = keep.get(n.from);
      const i =
        list?.findIndex((o) => o.kind == n.kind && (o.kind == "text" || (o as M.ElementNode).tag == (n as M.ElementNode).tag)) ?? -1;
      return i >= 0 ? list!.splice(i, 1)[0] : undefined;
    };
    for (const n of nodes) {
      const o = take(n);
      if (n.kind == "text") {
        const dropNl = (owner.tag == "pre" || owner.tag == "listing") && n.from == owner.openTo;
        const { text } = M.decodeText(src, n.from, n.to, false, decode, dropNl);
        if (!text) continue;
        let l = o && this.dom.get(o);
        if (l && l.nodeValue != text && l.nodeValue!.replace(/ /g, " ") != text) l.nodeValue = text;
        if (!l) l = this.doc.createTextNode(text);
        if (o) this.dom.delete(o);
        this.set(n, l);
        out.push(n);
        liveKids.push(l);
        continue;
      }
      if (n.tag == "#comment" || n.tag.startsWith("!")) {
        out.push(n);
        continue;
      }
      // Its open tag changed, and its content did not: the same live node, its attributes set, and all in it kept.
      const was = same.get(n.openTo);
      if (was?.node.tag == n.tag && was.content == src.slice(n.openTo, n.closeFrom)) {
        const el = this.dom.get(was.node) as Element;
        const forget = (x: M.SourceNode) => {
          this.dom.delete(x);
          if (x.kind == "element") x.children.forEach(forget);
        };
        forget(was.node);
        setAttrs(el, this.attrsOf(was.open, n.tag)!, this.attrsOf(src.slice(n.from, n.openTo), n.tag)!);
        this.set(n, el);
        this.bindChildren(n, el, src);
        out.push(n);
        liveKids.push(el);
        continue;
      }
      const w = o && wholeOld.get(o);
      // A table, an SVG, a select, or an opaque/atomic element whose content changed is made again from its HTML.
      const o2 =
        o && (WHOLE.has(n.tag) || OPAQUE.has(n.tag) || M.ATOMIC.has(n.tag)) && !(w && w.from == n.from && w.to == n.to) ? undefined : o;
      if (o && !o2) {
        const gone = this.dom.get(o);
        if (gone) this.live.delete(gone);
        this.dom.delete(o);
      }
      if (o2 && w && w.from == n.from && w.to == n.to) {
        // The same in all of its range: kept whole, with its subtree and its binding.
        markWhole(o);
        out.push(o);
        liveKids.push(this.dom.get(o)!);
        continue;
      }
      let l = o2 && (this.dom.get(o2) as Element | undefined);
      if (o2) this.dom.delete(o2);
      if (!l) {
        const tpl = this.doc.createElement("template");
        if (WHOLE.has(n.tag) || OPAQUE.has(n.tag) || M.ATOMIC.has(n.tag)) {
          // Made from its HTML whole, as the browser makes it, and bound inside the same way as at the start.
          tpl.innerHTML = src.slice(n.from, n.to);
          l = tpl.content.firstElementChild!;
          this.set(n, l);
          this.bindChildren(n, l, src);
          out.push(n);
          liveKids.push(l);
          continue;
        }
        tpl.innerHTML = src.slice(n.from, n.openTo);
        l = tpl.content.firstElementChild!;
        if (!l || l.localName != n.tag) throw new Error(`<${n.tag}> did not parse alone`);
      }
      this.set(n, l);
      if (!VOID.test(n.tag)) {
        const kids = this.build(n.children, n, l, src, keep, wholeOld, same, decode, keptWhole);
        n.children = kids;
        for (const k of kids) if (k.kind == "element") k.parent = n;
      }
      out.push(n);
      liveKids.push(l);
    }
    this.place(parent, liveKids);
    return out;
  }

  /** Puts `kids` in `parent` in this order, the bound nodes no longer there out, others' nodes where they are. */
  private place(parent: Node, kids: Node[]): void {
    const want = new Set(kids);
    let cur = parent.firstChild;
    for (const k of kids) {
      while (cur && cur != k && !want.has(cur) && !this.live.has(cur) && !this.wasOurs(cur)) cur = cur.nextSibling;
      // Already further on, past only nodes that go and others' nodes: it stays where it is. (Pete's bug: a paragraph
      // made a heading left its old node at `cur`, and every block after it was taken out and put back, each demo too.)
      let n = cur;
      while (n && n != k && !want.has(n)) n = n.nextSibling;
      if (n == k) cur = n;
      if (cur == k) {
        cur = cur.nextSibling;
        continue;
      }
      parent.insertBefore(k, cur);
    }
    for (let n = parent.firstChild; n; ) {
      const next = n.nextSibling;
      if (!want.has(n) && this.wasOurs(n)) n.parentNode!.removeChild(n);
      n = next;
    }
  }

  /** Whether a live node was drawn from the HTML (only text nodes and elements this mirror created or bound). */
  private wasOurs(n: Node): boolean {
    if (n.nodeType == 3) return this.ownedText.has(n as Text);
    return n.nodeType == 1 && !(n as Element).localName.startsWith("erga-") && !(n as Element).hasAttribute("data-erga") && ours.has(n);
  }
}

/**
 * A change as whole tags, where it can be one. A diff of two texts (document/model/changes.ts) can put new text into
 * the open tag of the element after it ('<section| id="a">…</section>\n<section|>' for a section put in before
 * another), or take text out up to there: the element after it would not be the same node (its start is touched),
 * and would lose what the page's script did to it. The same change, before the tag, leaves that element whole.
 */
export function wholeTags(changes: ChangeSet, old: string): ChangeSet {
  const out: { from: number; to: number; insert: string }[] = [];
  let moved = false,
    lo = 0;
  changes.iterChanges((from, to, _fb, _tb, inserted) => {
    let insert = inserted.toString();
    // The open tag that an insertion or a deletion ends in, up to there (`head`). If the change's own text ends with
    // it, the text at the change's end is the text before the change: the change is the same one, that much sooner.
    const end = from == to ? from : insert ? -1 : to;
    const tag = end < 0 ? -1 : old.lastIndexOf("<", end - 1);
    const head = old.slice(tag, end),
      k = head.length;
    const sooner =
      tag >= 0 &&
      /^<[a-z]/i.test(old.slice(tag, tag + 2)) &&
      !head.includes(">") &&
      (from == to ? tag >= lo && insert.endsWith(head) : from < tag && from - k >= lo && old.slice(from - k, from) == head);
    lo = to;
    if (sooner) {
      moved = true;
      if (from == to) insert = head + insert.slice(0, -k);
      from -= k;
      to -= k;
    }
    out.push({ from, to, insert });
  });
  return moved ? ChangeSet.of(out, changes.length) : changes;
}

/** Brings a live element's attributes from those of its old open tag (`was`) to its new one's: others' attributes stay. */
function setAttrs(live: Element, was: Map<string, string>, now: Map<string, string>): void {
  for (const [name] of was) if (!now.has(name)) live.removeAttribute(name);
  for (const [name, value] of now) if (was.get(name) !== value) live.setAttribute(name, value);
}

/** Every live element the mirror ever bound (a WeakSet: a node unbound by a change is still ours to remove). */
const ours = new WeakSet<Node>();

function add(map: Map<number, M.SourceNode[]>, at: number, n: M.SourceNode): void {
  const list = map.get(at);
  if (list) list.push(n);
  else map.set(at, [n]);
}

/** The source's <body>; with no <body> tag, the element the page's content is in (the <html>, or the whole source). */
function findBody(root: M.ElementNode): M.ElementNode {
  for (const c of root.children) {
    if (c.kind != "element") continue;
    if (c.tag == "body") return c;
    if (c.tag == "html") return findBody(c);
  }
  return root;
}

function shift(n: M.ElementNode, by: number): void {
  for (const c of n.children) {
    c.from += by;
    c.to += by;
    if (c.kind == "element") {
      c.openTo += by;
      c.closeFrom += by;
      shift(c, by);
    }
  }
}

/** Moves every position in the tree through `changes`: an insertion at an element's edge goes outside it, at its content's edge inside. */
function mapTree(n: M.ElementNode, changes: ChangeSet): void {
  n.from = changes.mapPos(n.from, 1);
  n.openTo = changes.mapPos(n.openTo, -1);
  n.closeFrom = changes.mapPos(n.closeFrom, 1);
  n.to = changes.mapPos(n.to, -1);
  for (const c of n.children) {
    if (c.kind == "text") {
      c.from = changes.mapPos(c.from, 1);
      c.to = changes.mapPos(c.to, -1);
    } else mapTree(c, changes);
  }
}
