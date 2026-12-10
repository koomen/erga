// Fast syntax check for document code files (.js, .mjs, .html, .htm, .css), run on save without blocking.
// Pure and zero-DOM: runs identically in Cloudflare Workers, Bun (local bridge), and unit tests.
// Uses acorn for ECMAScript parsing (including inline <script> in HTML), shared/manuscript.ts for HTML
// well-formedness matching the editor's own rules, and a single-pass CSS parser for .css and inline <style>.

import { parse as parseJs } from "acorn";
import * as M from "./manuscript.ts";

/** One syntax or structural problem found in a file. */
export interface SyntaxProblem {
  /** 1-based line number in the file. */
  line: number;
  /** 1-based column number, when known. */
  column?: number;
  /** Human-readable error message. */
  message: string;
  /** Which language check produced this problem. */
  kind: "js" | "css" | "html";
  /** Stable key for diffing HTML structural faults against pre-existing ones in the file. */
  key?: string;
}

/** Whether `path` is a code file checked on save (.js, .mjs, .html, .htm, .css). */
export const isCheckablePath = (path: string): boolean => /\.(?:m?js|html?|css)$/i.test(path);

/** Elements whose end tag HTML lets a page leave out: the browser closes them where the page means it to. */
const MAY_OMIT = new Set("html head body p li dt dd tr td th thead tbody tfoot colgroup caption option optgroup rt rp".split(" "));

const JS_MIME = new Set(["", "text/javascript", "application/javascript", "application/ecmascript", "text/ecmascript"]);
const MAX_CSS_ERRORS = 10;

// ------------------------------------------------------------------ line index

/** Offsets of the start of each 1-based line in `src`. */
function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) == 10 /* \n */) starts.push(i + 1);
  }
  return starts;
}

/** 1-based `{ line, column }` for a character offset in `src`. */
function lineCol(starts: readonly number[], pos: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: pos - starts[lo] + 1 };
}

// ------------------------------------------------------------------ JavaScript

interface AcornError extends Error {
  pos?: number;
  loc?: { line: number; column: number };
}

/** Extracts a concise token label at `pos` when acorn reports bare "Unexpected token". */
function tokenAt(src: string, pos: number): string {
  if (pos >= src.length) return "";
  const rest = src.slice(pos, pos + 40);
  const ident = /^[A-Za-z_$][\w$]*/.exec(rest);
  if (ident) return ident[0];
  const ch = rest[0];
  if (!ch || /\s/.test(ch)) return "";
  return ch;
}

function formatJsError(src: string, err: AcornError): SyntaxProblem {
  const line = err.loc?.line ?? 1;
  const column = (err.loc?.column ?? 0) + 1;
  let msg = (err.message || "Syntax error").replace(/\s*\(\d+:\d+\)\s*$/, "");
  if (msg == "Unexpected token") {
    const pos = err.pos ?? src.length;
    if (pos >= src.length) msg = "Unexpected end of input";
    else {
      const tok = tokenAt(src, pos);
      if (tok) msg = `Unexpected token '${tok}'`;
    }
  }
  if (!/^SyntaxError:/i.test(msg)) msg = `SyntaxError: ${msg}`;
  return { line, column, message: msg, kind: "js" };
}

function tryParseJs(src: string, sourceType: "module" | "script"): AcornError | null {
  try {
    parseJs(src, { ecmaVersion: "latest", sourceType, allowHashBang: true, locations: true });
    return null;
  } catch (e) {
    return e as AcornError;
  }
}

/**
 * Checks JavaScript syntax with acorn.
 * `mode`: `"module"` (.mjs, `<script type="module">`), `"script"` (classic `<script>`), or `"auto"` (.js: tries
 * module first, falls back to script so classic scripts with sloppy-mode syntax produce no false positives).
 */
export function checkJs(src: string, mode: "module" | "script" | "auto" = "auto"): SyntaxProblem[] {
  if (!src.trim()) return [];
  if (mode != "auto") {
    const err = tryParseJs(src, mode);
    return err ? [formatJsError(src, err)] : [];
  }
  const modErr = tryParseJs(src, "module");
  if (!modErr) return [];
  const scrErr = tryParseJs(src, "script");
  if (!scrErr) return [];
  const modPos = modErr.pos ?? -1;
  const scrPos = scrErr.pos ?? -1;
  const pick = modPos > scrPos || (modPos == scrPos && /\b(?:import|export)\b/.test(src)) ? modErr : scrErr;
  return [formatJsError(src, pick)];
}

// ------------------------------------------------------------------ CSS

const isWs = (c: number) => c == 32 || c == 9 || c == 10 || c == 13 || c == 12;
const isIdentStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 || c == 45 || c >= 128;
const isIdentChar = (c: number) => isIdentStart(c) || (c >= 48 && c <= 57);

/** Checks whether `text` (trimmed, no comments) is a valid CSS property name (including custom properties `--*`). */
function isCssPropertyName(text: string): boolean {
  if (!text) return false;
  if (text.startsWith("--")) return text.length > 2 && !/\s/.test(text);
  return /^-?[a-zA-Z_][a-zA-Z0-9_-]*$/.test(text);
}

/**
 * Fast single-pass CSS syntax checker supporting modern CSS (nesting, @media/@layer/@supports/@keyframes/@property,
 * custom properties, url(), calc(), strings, escapes, comments). Reports sure syntax errors with 1-based line/column.
 */
export function checkCss(src: string): SyntaxProblem[] {
  const out: SyntaxProblem[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const col = () => i - lineStart + 1;
  const push = (l: number, c: number, message: string) => {
    if (out.length < MAX_CSS_ERRORS) out.push({ line: l, column: c, message, kind: "css" });
  };

  interface Frame {
    ch: "{" | "(" | "[";
    line: number;
    col: number;
  }
  const stack: Frame[] = [];
  let nonBraceDepth = 0; // count of open ( and [

  // Statement state at nonBraceDepth == 0 (resets at ;, {, }).
  let stmtTokens = false;
  let stmtLine = 1;
  let stmtCol = 1;
  let stmtIsAt = false;
  let stmtColon = false;
  let stmtProp = "";
  let stmtValTokens = false;
  let afterNewlineInVal = false;
  let missingSemi: { line: number; col: number } | null = null;
  let prevIdent = ""; // last identifier before '(' to detect url(...)

  const resetStmt = () => {
    stmtTokens = false;
    stmtIsAt = false;
    stmtColon = false;
    stmtProp = "";
    stmtValTokens = false;
    afterNewlineInVal = false;
    missingSemi = null;
  };

  const braceDepth = () => stack.length - nonBraceDepth;

  const checkStatement = (term: ";" | "}" | "eof") => {
    if (!stmtTokens) return;
    if (stmtIsAt) return;
    if (braceDepth() == 0) {
      push(
        stmtLine,
        stmtCol,
        term == "eof" ? "CSS syntax error: unexpected text outside a rule" : "CSS syntax error: declaration outside a rule"
      );
      return;
    }
    if (!stmtColon) {
      push(stmtLine, stmtCol, "CSS syntax error: expected ':' in declaration");
      return;
    }
    const prop = stmtProp.trim();
    if (!prop) {
      push(stmtLine, stmtCol, "CSS syntax error: missing property name before ':'");
      return;
    }
    if (!isCssPropertyName(prop)) {
      push(stmtLine, stmtCol, `CSS syntax error: invalid property name '${prop.slice(0, 40)}'`);
      return;
    }
    const isCustom = prop.startsWith("--");
    if (!isCustom && !stmtValTokens) {
      push(stmtLine, stmtCol, `CSS syntax error: missing value for property '${prop}'`);
      return;
    }
    if (!isCustom && missingSemi) {
      push(missingSemi.line, missingSemi.col, "CSS syntax error: missing ';' before declaration");
    }
  };

  const advance = () => {
    if (src.charCodeAt(i) == 10) {
      line++;
      lineStart = i + 1;
    }
    i++;
  };

  const skipWs = () => {
    while (i < n && isWs(src.charCodeAt(i))) {
      if (src.charCodeAt(i) == 10 && nonBraceDepth == 0 && stmtColon && stmtValTokens) afterNewlineInVal = true;
      advance();
    }
  };

  while (i < n && out.length < MAX_CSS_ERRORS) {
    const c = src.charCodeAt(i);
    if (isWs(c)) {
      if (c == 10 && nonBraceDepth == 0 && stmtColon && stmtValTokens) afterNewlineInVal = true;
      advance();
      continue;
    }

    // Comment /* ... */
    if (c == 47 /* / */ && src.charCodeAt(i + 1) == 42 /* * */) {
      const sl = line;
      const sc = col();
      i += 2;
      let closed = false;
      while (i < n) {
        if (src.charCodeAt(i) == 42 /* * */ && src.charCodeAt(i + 1) == 47 /* / */) {
          i += 2;
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        push(sl, sc, "CSS syntax error: unterminated comment");
        return out;
      }
      continue;
    }

    // String "..." or '...'
    if (c == 34 /* " */ || c == 39 /* ' */) {
      const quote = c;
      const sl = line;
      const sc = col();
      if (nonBraceDepth == 0) {
        if (!stmtTokens) {
          stmtTokens = true;
          stmtLine = sl;
          stmtCol = sc;
        }
        if (stmtColon) {
          stmtValTokens = true;
          afterNewlineInVal = false;
        } else stmtProp += src[i];
      }
      prevIdent = "";
      i++;
      let closed = false;
      while (i < n) {
        const ch = src.charCodeAt(i);
        if (ch == 92 /* \ */) {
          i++;
          if (i < n) {
            if (src.charCodeAt(i) == 13 && src.charCodeAt(i + 1) == 10) i++;
            advance();
          }
          continue;
        }
        if (ch == quote) {
          i++;
          closed = true;
          break;
        }
        if (ch == 10 || ch == 13) break;
        i++;
      }
      if (!closed) push(sl, sc, "CSS syntax error: unterminated string");
      continue;
    }

    // Backslash escape outside string
    if (c == 92 /* \ */) {
      if (nonBraceDepth == 0) {
        if (!stmtTokens) {
          stmtTokens = true;
          stmtLine = line;
          stmtCol = col();
        }
        if (stmtColon) {
          stmtValTokens = true;
          afterNewlineInVal = false;
        } else stmtProp += src.slice(i, i + 2);
      }
      prevIdent = "";
      i++;
      if (i < n) advance();
      continue;
    }

    // Delimiters
    if (c == 123 /* { */) {
      if (nonBraceDepth == 0) {
        if (!stmtTokens) push(line, col(), "CSS syntax error: unexpected '{' without selector");
        resetStmt();
      }
      stack.push({ ch: "{", line, col: col() });
      prevIdent = "";
      i++;
      continue;
    }

    if (c == 125 /* } */) {
      if (nonBraceDepth == 0) {
        checkStatement("}");
        resetStmt();
      }
      const top = stack[stack.length - 1];
      if (!top) {
        push(line, col(), "CSS syntax error: unexpected '}'");
      } else if (top.ch != "{") {
        push(top.line, top.col, `CSS syntax error: unclosed '${top.ch}'`);
        while (stack.length && stack[stack.length - 1].ch != "{") {
          stack.pop();
          nonBraceDepth--;
        }
        if (stack.length) stack.pop();
      } else {
        stack.pop();
      }
      prevIdent = "";
      i++;
      continue;
    }

    if (c == 40 /* ( */) {
      const sl = line;
      const sc = col();
      if (nonBraceDepth == 0) {
        if (!stmtTokens) {
          stmtTokens = true;
          stmtLine = sl;
          stmtCol = sc;
        }
        if (stmtColon) {
          stmtValTokens = true;
          afterNewlineInVal = false;
        } else stmtProp += "(";
      }
      const isUrl = prevIdent.toLowerCase() == "url";
      prevIdent = "";
      i++;
      if (isUrl) {
        // Consume unquoted url(...) safely; quoted url("...") falls through to normal parens.
        skipWs();
        const next = src.charCodeAt(i);
        if (next != 34 && next != 39) {
          let closed = false;
          while (i < n) {
            const ch = src.charCodeAt(i);
            if (ch == 92 /* \ */) {
              i++;
              if (i < n) advance();
              continue;
            }
            if (ch == 41 /* ) */) {
              i++;
              closed = true;
              break;
            }
            if (ch == 34 || ch == 39 || ch == 40) {
              push(line, col(), "CSS syntax error: invalid character in unquoted url(...)");
              break;
            }
            advance();
          }
          if (!closed && i >= n) push(sl, sc, "CSS syntax error: unclosed url(...)");
          continue;
        }
      }
      stack.push({ ch: "(", line: sl, col: sc });
      nonBraceDepth++;
      continue;
    }

    if (c == 91 /* [ */) {
      if (nonBraceDepth == 0) {
        if (!stmtTokens) {
          stmtTokens = true;
          stmtLine = line;
          stmtCol = col();
        }
        if (stmtColon) {
          stmtValTokens = true;
          afterNewlineInVal = false;
        } else stmtProp += "[";
      }
      stack.push({ ch: "[", line, col: col() });
      nonBraceDepth++;
      prevIdent = "";
      i++;
      continue;
    }

    if (c == 41 /* ) */ || c == 93 /* ] */) {
      const want = c == 41 ? "(" : "[";
      const top = stack[stack.length - 1];
      if (!top || top.ch != want) {
        push(line, col(), `CSS syntax error: unexpected '${src[i]}'`);
      } else {
        stack.pop();
        nonBraceDepth--;
      }
      prevIdent = "";
      i++;
      continue;
    }

    if (c == 59 /* ; */ && nonBraceDepth == 0) {
      checkStatement(";");
      resetStmt();
      prevIdent = "";
      i++;
      continue;
    }

    if (c == 58 /* : */ && nonBraceDepth == 0) {
      if (!stmtTokens) {
        stmtTokens = true;
        stmtLine = line;
        stmtCol = col();
      }
      if (!stmtColon) stmtColon = true;
      else stmtValTokens = true;
      prevIdent = "";
      i++;
      continue;
    }

    // At-keyword (@media, @import, ...)
    if (c == 64 /* @ */) {
      if (nonBraceDepth == 0) {
        if (!stmtTokens) {
          stmtTokens = true;
          stmtLine = line;
          stmtCol = col();
          stmtIsAt = true;
        } else if (stmtColon) {
          stmtValTokens = true;
          afterNewlineInVal = false;
        } else stmtProp += "@";
      }
      prevIdent = "";
      i++;
      continue;
    }

    // Identifier (also detects `url(` and missing `;` before next-line `prop:`)
    if (isIdentStart(c)) {
      const start = i;
      const sl = line;
      const sc = col();
      i++;
      while (i < n && isIdentChar(src.charCodeAt(i))) i++;
      const word = src.slice(start, i);
      prevIdent = word;
      if (nonBraceDepth == 0) {
        if (!stmtTokens) {
          stmtTokens = true;
          stmtLine = sl;
          stmtCol = sc;
        }
        if (stmtColon) {
          // Detect missing semicolon: newline in non-custom value followed immediately by `prop:`
          if (afterNewlineInVal && !missingSemi && !stmtIsAt && !stmtProp.trim().startsWith("--")) {
            let k = i;
            while (k < n && (src.charCodeAt(k) == 32 || src.charCodeAt(k) == 9)) k++;
            if (src.charCodeAt(k) == 58 /* : */ && src.charCodeAt(k + 1) != 58) {
              missingSemi = { line: sl, col: sc };
            }
          }
          stmtValTokens = true;
          afterNewlineInVal = false;
        } else {
          stmtProp += (stmtProp ? " " : "") + word;
        }
      }
      continue;
    }

    // Any other token character
    if (nonBraceDepth == 0) {
      if (!stmtTokens) {
        stmtTokens = true;
        stmtLine = line;
        stmtCol = col();
      }
      if (stmtColon) {
        stmtValTokens = true;
        afterNewlineInVal = false;
      } else {
        stmtProp += src[i];
      }
    }
    prevIdent = "";
    i++;
  }

  if (nonBraceDepth == 0) checkStatement("eof");
  for (let k = stack.length - 1; k >= 0; k--) {
    const f = stack[k];
    push(f.line, f.col, `CSS syntax error: unclosed '${f.ch}'`);
  }
  return out;
}

// ------------------------------------------------------------------ HTML

const block = (n: M.SourceNode): n is M.ElementNode =>
  n.kind == "element" && n.tag != "br" && !M.INLINE.has(n.tag) && !M.ATOMIC.has(n.tag) && !M.TRANSPARENT.has(n.tag);

/** Reads an HTML attribute value (case-insensitive name) from an element's opening tag slice. */
function readAttr(openTag: string, name: string): string | null {
  const re = new RegExp(`\\s${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s/>]+)))?(?=[\\s/>])`, "i");
  const m = re.exec(openTag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? "";
}

/**
 * Checks HTML well-formedness matching the editor's own rules (unclosed elements and loose text beside blocks,
 * same rules as document/room/faults.ts). Returned problems carry `key` for diffing against pre-existing faults.
 */
export function htmlStructureFaults(src: string): SyntaxProblem[] {
  return structure(src).map((x) => x.problem);
}

/**
 * Where an HTML file has loose text beside blocks: each run, from its first character that isn't a space to its last,
 * the text node that holds it (`node`, spaces and all), and the block beside it.
 */
export const looseRuns = (src: string): { from: number; to: number; node: readonly [number, number]; beside: string }[] =>
  structure(src).flatMap((x) => (x.loose ? [{ from: x.at, ...x.loose }] : []));

type Structure = { at: number; loose?: { to: number; node: readonly [number, number]; beside: string }; problem: SyntaxProblem };
function structure(src: string): Structure[] {
  const starts = lineStarts(src);
  const out: Structure[] = [];
  const visit = (el: M.ElementNode, text: boolean) => {
    const first = el.children.find(block);
    for (const c of el.children) {
      if (c.kind == "element") {
        if (!c.selfClosing && c.to == c.closeFrom && !MAY_OMIT.has(c.tag)) {
          const { line, column } = lineCol(starts, c.from);
          out.push({ at: c.from, problem: { line, column, message: `<${c.tag}> is not closed`, kind: "html", key: `open ${c.tag}` } });
        }
        visit(c, text && !M.ATOMIC.has(c.tag) && !M.noEdit(src, c));
        continue;
      }
      if (!text || c.raw || !first || (el.tag == "li" && c.from < first.from)) continue;
      const slice = src.slice(c.from, c.to);
      const words = slice.trim().replace(/\s+/g, " ");
      if (!words) continue;
      const quote = words.length > 30 ? words.slice(0, 29).trimEnd() + "…" : words;
      const at = c.from + slice.search(/\S/);
      const { line, column } = lineCol(starts, at);
      out.push({
        at,
        loose: { to: c.from + slice.trimEnd().length, node: [c.from, c.to], beside: first.tag },
        problem: {
          line,
          column,
          message: `loose text "${quote}" beside <${first.tag}>: nobody can edit it by hand`,
          kind: "html",
          key: `loose ${words}`,
        },
      });
    }
  };
  visit(M.parseHtml(src), true);
  return out.sort((a, b) => a.at - b.at);
}

/** Checks embedded `<script>` and `<style>` blocks, unclosed comments, stray end tags, and unclosed opening tags in an HTML file. */
export function htmlCodeAndTagProblems(src: string): SyntaxProblem[] {
  const starts = lineStarts(src);
  const root = M.parseHtml(src);
  const out: SyntaxProblem[] = [];
  const skipSpans: Array<[number, number]> = [];
  const matchedCloses = new Set<number>();

  const visit = (el: M.ElementNode) => {
    for (const c of el.children) {
      if (c.kind != "element") continue;
      if (c.openTo == src.length && src[src.length - 1] != ">") {
        const { line, column } = lineCol(starts, c.from);
        out.push({ line, column, message: `HTML syntax error: unclosed <${c.tag}> tag`, kind: "html" });
      }
      if (c.openTo > c.from) skipSpans.push([c.from, c.openTo]);
      if (c.to > c.closeFrom) matchedCloses.add(c.closeFrom);
      if (c.tag == "script" || c.tag == "style" || c.tag == "textarea" || c.tag == "title") {
        skipSpans.push([c.openTo, c.closeFrom]);
      }
      if (c.tag == "script" && c.closeFrom > c.openTo) {
        const openTag = src.slice(c.from, c.openTo);
        if (readAttr(openTag, "src") == null) {
          const rawType = (readAttr(openTag, "type") ?? "").split(";")[0].trim().toLowerCase();
          const mode = rawType == "module" ? "module" : JS_MIME.has(rawType) ? "script" : null;
          if (mode) {
            const body = src.slice(c.openTo, c.closeFrom);
            const base = lineCol(starts, c.openTo);
            for (const p of checkJs(body, mode)) {
              out.push({
                ...p,
                line: base.line + p.line - 1,
                column: p.line == 1 && p.column != null ? base.column + p.column - 1 : p.column,
              });
            }
          }
        }
      } else if (c.tag == "style" && c.closeFrom > c.openTo) {
        const body = src.slice(c.openTo, c.closeFrom);
        const base = lineCol(starts, c.openTo);
        for (const p of checkCss(body)) {
          out.push({
            ...p,
            line: base.line + p.line - 1,
            column: p.line == 1 && p.column != null ? base.column + p.column - 1 : p.column,
          });
        }
      }
      visit(c);
    }
  };
  visit(root);

  // Binary search over sorted non-overlapping-start spans so large/malformed HTML stays O(N log N).
  const inSpans = (spans: readonly [number, number][], pos: number): boolean => {
    let lo = 0;
    let hi = spans.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid][0] <= pos) {
        idx = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return idx >= 0 && pos < spans[idx][1];
  };
  skipSpans.sort((a, b) => a[0] - b[0]);
  // Check for unclosed <!-- comments outside tags and raw-text elements, and record comment spans to ignore stray tags inside them.
  const commentSpans: Array<[number, number]> = [];
  let i = 0;
  while (i < src.length) {
    const k = src.indexOf("<!--", i);
    if (k < 0) break;
    if (inSpans(skipSpans, k)) {
      i = k + 4;
      continue;
    }
    const end = src.indexOf("-->", k + 4);
    if (end < 0) {
      const { line, column } = lineCol(starts, k);
      out.push({ line, column, message: "HTML syntax error: unclosed comment '<!--'", kind: "html" });
      commentSpans.push([k, src.length]);
      break;
    }
    commentSpans.push([k, end + 3]);
    i = end + 3;
  }

  // Check for stray closing tags (</tag> with no matching open element; html/body are ignored by parseHtml).
  const closeRe = /<\/([a-zA-Z][^\s/>]*)[^>]*>/g;
  for (let m = closeRe.exec(src); m; m = closeRe.exec(src)) {
    const tag = m[1].toLowerCase();
    if (tag == "html" || tag == "body" || matchedCloses.has(m.index) || inSpans(skipSpans, m.index) || inSpans(commentSpans, m.index))
      continue;
    const { line, column } = lineCol(starts, m.index);
    out.push({ line, column, message: `HTML syntax error: unexpected closing tag </${tag}>`, kind: "html", key: `stray ${tag}` });
  }

  return out;
}

/** Checks an HTML file for structural editor faults, tag/comment errors, and inline `<script>` / `<style>` syntax. */
export function checkHtml(src: string): SyntaxProblem[] {
  const all = [...htmlStructureFaults(src), ...htmlCodeAndTagProblems(src)];
  all.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  return all;
}

/** Parses `content` according to `path`'s extension (.js, .mjs, .html, .htm, .css) and returns any syntax problems. */
export function checkFile(path: string, content: string): SyntaxProblem[] {
  const lower = path.toLowerCase();
  if (lower.endsWith(".mjs")) return checkJs(content, "module");
  if (lower.endsWith(".js")) return checkJs(content, "auto");
  if (lower.endsWith(".css")) return checkCss(content);
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return checkHtml(content);
  return [];
}
