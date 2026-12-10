// Pure executable toy models for Text Editor Core & Shared Pure Logic.
// Zero IO, zero runtime production imports (`import type` only).

import type { Part } from "../../../shared/diff.ts";
import type { PhaseEffect, PhaseEvent, PhaseRules, SocketPhase } from "../../../shared/socket-phase.ts";

// ============================================================================
// 1. Socket Phase Transition Model (`shared/socket-phase.ts`)
// ============================================================================

export function toySocketStep(rules: PhaseRules, phase: SocketPhase, event: PhaseEvent): { phase: SocketPhase; effects: PhaseEffect[] } {
  const stay = { phase, effects: [] as PhaseEffect[] };
  switch (event.type) {
    case "start":
      if (phase.at !== "stopped") return stay;
      return { phase: { at: "connecting", tries: 0 }, effects: [{ do: "connect" }] };
    case "opened":
      if (phase.at !== "connecting") return stay;
      return { phase: { at: "open", ready: false, tries: phase.tries }, effects: [{ do: "up" }] };
    case "ready":
      if (phase.at !== "open") return stay;
      return { phase: { at: "open", ready: true, tries: 0 }, effects: [] };
    case "timer":
      if (phase.at !== "backoff") return stay;
      return { phase: { at: "connecting", tries: phase.tries }, effects: [{ do: "connect" }] };
    case "stop":
      if (phase.at === "stopped") return stay;
      return { phase: { at: "stopped" }, effects: [{ do: "shut" }] };
    case "out":
      if (phase.at !== "backoff") return stay;
      return { phase: { at: "ended", why: "signed-out" }, effects: [{ do: "end", why: "signed-out", open: false }] };
    case "closed": {
      if (phase.at !== "connecting" && phase.at !== "open") return stay;
      const wasOpen = phase.at === "open";
      const finalWhy = event.code !== undefined ? rules.final?.[event.code] : undefined;
      if (finalWhy) return { phase: { at: "ended", why: finalWhy }, effects: [{ do: "end", why: finalWhy, open: wasOpen }] };
      if (event.out) return { phase: { at: "ended", why: "signed-out" }, effects: [{ do: "end", why: "signed-out", open: wasOpen }] };
      // A socket that had its first exchange starts the count again; one that closed before it is one more failure.
      // A server that asks to be tried later (1013) is tried after the owner's longest wait: at least 5 failures.
      const counted = phase.at === "open" && phase.ready ? 0 : phase.tries;
      const tries = event.code === 1013 ? Math.max(counted, 5) : counted;
      if (rules.refuseAfter !== undefined && !wasOpen && !event.known && tries >= rules.refuseAfter) {
        return { phase: { at: "ended", why: "refused" }, effects: [{ do: "end", why: "refused", open: false }] };
      }
      return {
        phase: { at: "backoff", tries: tries + 1 },
        effects: [
          { do: "down", open: wasOpen },
          { do: "retry", tries },
        ],
      };
    }
  }
}

// ============================================================================
// 2. Offline Cache Address Model (`shared/offline.ts`)
// ============================================================================

export function toyKeptAddress(url: string): string {
  const u = new URL(url);
  u.hash = "";
  const kept: [string, string][] = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (!k.startsWith("erga-")) kept.push([k, v]);
  }
  u.search = "";
  for (const [k, v] of kept) u.searchParams.append(k, v);
  u.searchParams.set("erga-page", "");
  return u.href;
}

export function toyPencilAddress(kept: string): string {
  const u = new URL(kept);
  const hadEdit = u.searchParams.has("edit");
  const rest: [string, string][] = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (k !== "edit" && k !== "erga-page") rest.push([k, v]);
  }
  u.search = "";
  for (const [k, v] of rest) u.searchParams.append(k, v);
  if (!hadEdit) u.searchParams.set("edit", "");
  u.searchParams.set("erga-page", "");
  return u.href;
}

// ============================================================================
// 3. Diff & Unified Patch Reference Model (`shared/diff.ts`)
// ============================================================================

/** Exact minimum edit distance (insertions + deletions) via classic O(NM) DP. */
export function toyEditDistance<T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean = (x, y) => x === y): number {
  const n = a.length;
  const m = b.length;
  let prev = new Int32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const curr = new Int32Array(m + 1);
    curr[0] = i;
    for (let j = 1; j <= m; j++) {
      curr[j] = eq(a[i - 1]!, b[j - 1]!) ? prev[j - 1]! : 1 + Math.min(prev[j]!, curr[j - 1]!);
    }
    prev = curr;
  }
  return prev[m]!;
}

/** Reconstructs the original and target lists from diff parts, verifying removed-before-added invariant. */
export function toyReconstructParts<T>(parts: readonly Part<T>[]): { left: T[]; right: T[]; edits: number; orderOk: boolean } {
  const left: T[] = [];
  const right: T[] = [];
  let edits = 0;
  let orderOk = true;
  let prevWasAdded = false;
  for (const p of parts) {
    if (p.added && p.removed) orderOk = false;
    if (p.removed) {
      if (prevWasAdded) orderOk = false;
      left.push(...p.value);
      edits += p.value.length;
      prevWasAdded = false;
    } else if (p.added) {
      right.push(...p.value);
      edits += p.value.length;
      prevWasAdded = true;
    } else {
      left.push(...p.value);
      right.push(...p.value);
      prevWasAdded = false;
    }
  }
  return { left, right, edits, orderOk };
}

/** Independent unified-patch applier: applies `diff -u` output to `oldText` and returns reconstructed `newText` or error. */
export function toyApplyUnifiedPatch(oldText: string, patch: string): { ok: true; text: string } | { ok: false; error: string } {
  const rawLines = patch.split("\n");
  if (rawLines.length < 3 || !rawLines[0]!.startsWith("--- ") || !rawLines[1]!.startsWith("+++ ")) {
    return { ok: false, error: "missing unified patch header" };
  }
  const srcLines = oldText.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const out: string[] = [];
  let srcIdx = 0;
  let i = 2;
  while (i < rawLines.length) {
    const line = rawLines[i]!;
    if (line === "") {
      i++;
      continue;
    }
    const hm = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line);
    if (!hm) return { ok: false, error: `unexpected patch line: ${line}` };
    const oldStart = Number(hm[1]);
    const oldCount = Number(hm[2]);
    const newStart = Number(hm[3]);
    const newCount = Number(hm[4]);
    const targetSrcIdx = oldCount === 0 ? oldStart : oldStart - 1;
    if (targetSrcIdx < srcIdx || targetSrcIdx > srcLines.length) {
      return { ok: false, error: `hunk oldStart out of range: ${oldStart} vs cursor ${srcIdx}` };
    }
    while (srcIdx < targetSrcIdx) out.push(srcLines[srcIdx++]!);
    const expectedNewStart = newCount === 0 ? out.length : out.length + 1;
    if (expectedNewStart !== newStart) {
      return { ok: false, error: `hunk newStart mismatch: got ${newStart}, expected ${expectedNewStart}` };
    }
    i++;
    let seenOld = 0;
    let seenNew = 0;
    while (i < rawLines.length && !rawLines[i]!.startsWith("@@ ") && rawLines[i] !== "") {
      const l = rawLines[i]!;
      const sign = l[0];
      let body = l.slice(1) + "\n";
      if (rawLines[i + 1] === "\\ No newline at end of file") {
        body = l.slice(1);
        i++;
      }
      if (sign === " ") {
        if (srcLines[srcIdx] !== body) return { ok: false, error: `context mismatch at line ${srcIdx + 1}` };
        out.push(body);
        srcIdx++;
        seenOld++;
        seenNew++;
      } else if (sign === "-") {
        if (srcLines[srcIdx] !== body) return { ok: false, error: `deletion mismatch at line ${srcIdx + 1}` };
        srcIdx++;
        seenOld++;
      } else if (sign === "+") {
        out.push(body);
        seenNew++;
      } else {
        return { ok: false, error: `bad hunk prefix: ${l}` };
      }
      i++;
    }
    if (seenOld !== oldCount || seenNew !== newCount) {
      return { ok: false, error: `hunk count mismatch: old ${seenOld}/${oldCount}, new ${seenNew}/${newCount}` };
    }
  }
  while (srcIdx < srcLines.length) out.push(srcLines[srcIdx++]!);
  return { ok: true, text: out.join("") };
}

// ============================================================================
// 4. Zero-Backtracking DP Glob Matcher (`shared/glob.ts`)
// ============================================================================

type GlobTok =
  | { k: "lit"; s: string }
  | { k: "any1" } // ? -> any char except /
  | { k: "star" } // * -> 0+ chars except /
  | { k: "globstar" } // ** -> 0+ any chars
  | { k: "globstarSlash" } // **/ -> empty OR (any chars + /)
  | { k: "alt"; opts: string[] }; // {a,b} literal alternatives

function tokenizeGlob(glob: string): GlobTok[] {
  const toks: GlobTok[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        while (glob[i + 1] === "*") i++;
        if (glob[i + 1] === "/") {
          toks.push({ k: "globstarSlash" });
          i++;
        } else {
          toks.push({ k: "globstar" });
        }
      } else {
        toks.push({ k: "star" });
      }
    } else if (c === "?") {
      toks.push({ k: "any1" });
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end > i) {
        toks.push({ k: "alt", opts: glob.slice(i + 1, end).split(",") });
        i = end;
      } else {
        toks.push({ k: "lit", s: "{" });
      }
    } else {
      toks.push({ k: "lit", s: c });
    }
  }
  return toks;
}

/** Independent O(|toks| * |path|) DP matcher (no RegExp, zero backtracking). */
export function toyGlobMatch(glob: string, path: string): boolean {
  const toks = tokenizeGlob(glob);
  const anchored = glob.includes("/");
  const matchFrom = (startPos: number): boolean => {
    const n = path.length;
    let reachable = new Uint8Array(n + 1);
    reachable[startPos] = 1;
    for (const tok of toks) {
      const next = new Uint8Array(n + 1);
      for (let p = startPos; p <= n; p++) {
        if (!reachable[p]) continue;
        switch (tok.k) {
          case "lit":
            if (path.startsWith(tok.s, p)) next[p + tok.s.length] = 1;
            break;
          case "any1":
            if (p < n && path[p] !== "/") next[p + 1] = 1;
            break;
          case "star": {
            next[p] = 1;
            for (let q = p; q < n && path[q] !== "/"; q++) next[q + 1] = 1;
            break;
          }
          case "globstar": {
            for (let q = p; q <= n; q++) next[q] = 1;
            break;
          }
          case "globstarSlash": {
            next[p] = 1;
            for (let q = p; q < n; q++) {
              if (path[q] === "/") next[q + 1] = 1;
            }
            break;
          }
          case "alt":
            for (const o of tok.opts) {
              if (path.startsWith(o, p)) next[p + o.length] = 1;
            }
            break;
        }
      }
      reachable = next;
    }
    return reachable[n] === 1;
  };
  if (anchored) return matchFrom(0);
  if (matchFrom(0)) return true;
  for (let i = 0; i < path.length; i++) {
    if (path[i] === "/" && matchFrom(i + 1)) return true;
  }
  return false;
}

// ============================================================================
// 5. HTML Well-Formedness & List Tree Model (`templates/shared/text/api/*`)
// ============================================================================

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

/** Independent strict HTML tag-balance verifier for editor output. */
export function toyHtmlWellFormed(html: string): { ok: true } | { ok: false; reason: string } {
  const stack: string[] = [];
  let i = 0;
  while (i < html.length) {
    if (html[i] !== "<") {
      i++;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end < 0) return { ok: false, reason: "unclosed comment" };
      i = end + 3;
      continue;
    }
    if (html.startsWith("<!", i)) {
      const end = html.indexOf(">", i + 2);
      if (end < 0) return { ok: false, reason: "unclosed doctype" };
      i = end + 1;
      continue;
    }
    const closeM = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>/.exec(html.slice(i));
    if (closeM) {
      const tag = closeM[1]!.toLowerCase();
      const top = stack.pop();
      if (top !== tag) return { ok: false, reason: `mismatched close </${tag}> (expected </${top ?? "none"}>)` };
      i += closeM[0].length;
      continue;
    }
    const openM = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(i));
    if (!openM) return { ok: false, reason: `stray '<' at ${i}` };
    const tag = openM[1]!.toLowerCase();
    let j = i + openM[0].length;
    let selfClose = false;
    while (j < html.length) {
      const ch = html[j]!;
      if (ch === '"' || ch === "'") {
        const endQ = html.indexOf(ch, j + 1);
        if (endQ < 0) return { ok: false, reason: `unclosed quote in <${tag}>` };
        j = endQ + 1;
        continue;
      }
      if (ch === "/" && html[j + 1] === ">") {
        selfClose = true;
        j += 2;
        break;
      }
      if (ch === ">") {
        j++;
        break;
      }
      j++;
    }
    if (j > html.length || html[j - 1] !== ">") return { ok: false, reason: `unclosed tag <${tag}>` };
    if (!VOID_TAGS.has(tag) && !selfClose) stack.push(tag);
    i = j;
  }
  if (stack.length) return { ok: false, reason: `unclosed tags: ${stack.join(",")}` };
  return { ok: true };
}

/** Flat list item with nesting depth (0 = top-level) and list kind for list indent/outdent differential model. */
export interface ToyListItem {
  text: string;
  depth: number;
  kind: "ul" | "ol";
}

/** Independent model of Tab (indent) / Shift+Tab (outdent) on a flat-represented nested list tree. */
export function toyListIndent(items: readonly ToyListItem[], fromIdx: number, toIdx: number, out: boolean): ToyListItem[] | "stay" {
  // Find the smallest ancestor depth covering [fromIdx, toIdx]
  const baseDepth = Math.min(...items.slice(fromIdx, toIdx + 1).map((x) => x.depth));
  // Expand selection to full sibling subtrees at baseDepth
  let start = fromIdx;
  while (start > 0 && items[start]!.depth > baseDepth) start--;
  let end = toIdx;
  while (end + 1 < items.length && items[end + 1]!.depth > baseDepth) end++;
  // Verify all selected roots share the exact same parent (no lower depth between start and end)
  for (let i = start; i <= end; i++) {
    if (items[i]!.depth < baseDepth) return "stay";
  }
  if (!out) {
    // Must have a preceding sibling at baseDepth
    let prevSib = -1;
    for (let i = start - 1; i >= 0; i--) {
      if (items[i]!.depth < baseDepth) break;
      if (items[i]!.depth === baseDepth) {
        prevSib = i;
        break;
      }
    }
    if (prevSib < 0) return "stay";
    // Check if prevSib already ends with a nested list at baseDepth + 1
    let existingNestedKind: "ul" | "ol" | null = null;
    for (let i = prevSib + 1; i < start; i++) {
      if (items[i]!.depth === baseDepth + 1) existingNestedKind = items[i]!.kind;
    }
    return items.map((it, idx) => {
      if (idx < start || idx > end) return { ...it };
      if (it.depth === baseDepth) {
        return { ...it, depth: it.depth + 1, kind: existingNestedKind ?? it.kind };
      }
      return { ...it, depth: it.depth + 1 };
    });
  }
  // Outdent: must be nested (baseDepth > 0)
  if (baseDepth === 0) return "stay";
  // Find parent list kind (the parent item at baseDepth - 1)
  let parentKind: "ul" | "ol" = "ul";
  for (let i = start - 1; i >= 0; i--) {
    if (items[i]!.depth === baseDepth - 1) {
      parentKind = items[i]!.kind;
      break;
    }
  }
  // Following siblings at baseDepth under the same parent stay nested under the last moved item!
  // Their depth stays `baseDepth`, which is now one level deeper than the moved items (`baseDepth - 1`).
  return items.map((it, idx) => {
    if (idx < start || idx > end) return { ...it };
    if (it.depth === baseDepth) return { ...it, depth: it.depth - 1, kind: parentKind };
    return { ...it, depth: it.depth - 1 };
  });
}

/** Renders a ToyListItem[] list forest into canonical indented HTML. */
export function toyRenderList(items: readonly ToyListItem[]): string {
  const build = (from: number, to: number, depth: number): string => {
    const pad = "  ".repeat(depth * 2);
    const kind = items[from]!.kind;
    const parts: string[] = [`${pad}<${kind}>`];
    let i = from;
    while (i < to) {
      let j = i + 1;
      while (j < to && items[j]!.depth > depth) j++;
      if (j === i + 1) {
        parts.push(`${pad}  <li>${items[i]!.text}</li>`);
      } else {
        parts.push(`${pad}  <li>${items[i]!.text}\n${build(i + 1, j, depth + 1)}\n${pad}  </li>`);
      }
      i = j;
    }
    parts.push(`${pad}</${kind}>`);
    return parts.join("\n");
  };
  return items.length ? build(0, items.length, 0) : "";
}

/** Parses HTML list tree back into flat ToyListItem[] (independent of production parser). */
export function toyExtractListItems(html: string): ToyListItem[] {
  const out: ToyListItem[] = [];
  const listStack: ("ul" | "ol")[] = [];
  let i = 0;
  while (i < html.length) {
    if (html[i] !== "<") {
      i++;
      continue;
    }
    const m = /^<(\/?)(ul|ol|li)\b[^>]*>/i.exec(html.slice(i));
    if (!m) {
      const gt = html.indexOf(">", i + 1);
      i = gt < 0 ? html.length : gt + 1;
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2]!.toLowerCase() as "ul" | "ol" | "li";
    i += m[0].length;
    if (tag === "ul" || tag === "ol") {
      if (closing) listStack.pop();
      else listStack.push(tag);
    } else if (!closing && listStack.length > 0) {
      // Read text up to next `<` (ignoring nested tags/whitespace)
      const nextTag = html.indexOf("<", i);
      const raw = (nextTag < 0 ? html.slice(i) : html.slice(i, nextTag)).trim();
      out.push({ text: raw, depth: listStack.length - 1, kind: listStack[listStack.length - 1]! });
    }
  }
  return out;
}
