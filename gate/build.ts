// Builds the AWS documents' two origin-less CloudFront Functions (`GatePages` for `*` and `GatePagesSw` for
// `/erga-sw.js`, via `buildPagesFunctions`) with the deploy's app origin in them (CloudFront Functions have no
// environment variables at the edge). Each CloudFront Function must stay under CloudFront's 10 KB, in the syntax
// that cloudfront-js-2.0 takes, checked here with Vite's parseAst (`refused`).

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { parseAst } from "vite";
import { PAGES_VARY, parentFetchLoaderCsp, parentFetchLoaderHtml } from "../shared/offline.ts";
import PAGES_INLINE from "./inputs.json";

/** CloudFront's limit on a function's code. */
export const FUNCTION_MAX = 10 * 1024;
/** Warn at build time when a CloudFront Function has less than this much headroom below FUNCTION_MAX. */
export const FUNCTION_WARN_HEADROOM = 512;

/** Returns a build-time warning when a CloudFront Function has less than `warnBelow` bytes of headroom, or null. */
export function functionHeadroomWarning(part: string, size: number, max = FUNCTION_MAX, warnBelow = FUNCTION_WARN_HEADROOM): string | null {
  const headroom = max - size;
  if (headroom >= 0 && headroom < warnBelow)
    return `WARN  CloudFront Function "${part}" is ${size} bytes (${headroom} B headroom below ${max} B limit; warn threshold ${warnBelow} B).`;
  return null;
}

type AstNode = { type: string; [key: string]: unknown };

/** Whether an await is in one of the four places cloudfront-js-2.0 accepts: statement, declarator (not in a loop head), return, or plain `=` assignment statement. */
function settled(parents: { node: AstNode; key: string }[]): boolean {
  const p = parents[parents.length - 1];
  if (!p) return false;
  if (p.node.type == "ExpressionStatement" || p.node.type == "ReturnStatement") return true;
  if (p.node.type == "VariableDeclarator") {
    const gp = parents[parents.length - 3]?.node.type;
    return gp != "ForStatement" && gp != "ForInStatement" && gp != "ForOfStatement";
  }
  const gp = parents[parents.length - 2]?.node;
  return p.node.type == "AssignmentExpression" && p.node.operator == "=" && p.key == "right" && gp?.type == "ExpressionStatement";
}

/** What `code` has of the syntax that cloudfront-js-2.0 refuses (plus `.normalize()`): each kind's name, one time. None: the runtime takes it. */
export function refused(code: string): string[] {
  const found = new Set<string>();
  const parents: { node: AstNode; key: string }[] = [];
  const walk = (v: unknown) => {
    if (!v || typeof v != "object") return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    const n = v as AstNode;
    switch (n.type) {
      case "SpreadElement":
        found.add("spread");
        break;
      case "RestElement":
        found.add("rest");
        break;
      case "ObjectPattern":
      case "ArrayPattern":
        found.add("destructuring");
        break;
      case "AssignmentPattern":
        found.add("a default parameter");
        break;
      case "ChainExpression":
        found.add("?.");
        break;
      case "LogicalExpression":
        if (n.operator == "??") found.add("??");
        break;
      case "AssignmentExpression":
        if (/^(\?\?|\|\||&&)=$/.test(String(n.operator))) found.add(String(n.operator));
        break;
      case "ForOfStatement":
        found.add("for...of");
        break;
      case "CatchClause":
        if (!n.param) found.add("catch {}");
        break;
      case "AwaitExpression":
        if (!settled(parents)) found.add("an await inside an expression");
        break;
      case "MemberExpression": {
        const prop = n.property as AstNode | undefined;
        // Not syntax: a method that cloudfront-js-2.0 does not have (a call of it stops the function with 503).
        if (!n.computed && prop?.type == "Identifier" && prop.name == "normalize") found.add(".normalize()");
        break;
      }
    }
    for (const key of Object.keys(n)) {
      if (key == "type" || key == "start" || key == "end") continue;
      parents.push({ node: n, key });
      walk(n[key]);
      parents.pop();
    }
  };
  walk(parseAst(code));
  return [...found];
}

/** Encodes a string as a single-quoted JS literal (saves ~220 B over JSON.stringify on HTML/JS with many double quotes). */
const jsSingleQuote = (s: string) =>
  `'${s
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")}'`;

const jsonInScript = (v: unknown) =>
  JSON.stringify(v)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

let pagesInlineCache: { build: typeof Bun.build; value: Promise<{ loaderFn: string; swScript: string }> } | null = null;
/** Compiles PAGES_INLINE (gate/inputs.json) directly (never touches .build/ so bun erga runs in a fresh clone). */
function loadPagesInline(): Promise<{ loaderFn: string; swScript: string }> {
  if (!pagesInlineCache || pagesInlineCache.build != Bun.build) {
    const root = resolve(import.meta.dir, "..");
    const compile = async (rel: string, define?: Record<string, string>) => {
      const res = await Bun.build({
        entrypoints: [join(root, rel)],
        target: "browser",
        format: "esm",
        minify: true,
        splitting: false,
        ...(define ? { define } : {}),
      });
      if (!res.success) throw new Error(`${rel} did not build: ${res.logs.join("\n")}`);
      const js = (await res.outputs[0].text()).trim();
      const m = /export\s*\{\s*([\w$]+)\s+as\s+default\s*\};?$/.exec(js);
      if (!m) throw new Error(`${rel} has no default export (a function)`);
      const body = js.slice(0, m.index).trim();
      let alone = false;
      try {
        alone = body.startsWith(`function ${m[1]}(`) && typeof new Function(`return (${body})`)() == "function";
      } catch {}
      return { body, name: m[1], alone };
    };
    pagesInlineCache = {
      build: Bun.build,
      value: Promise.all([compile(PAGES_INLINE.loader, { __ERGA_FIXED_ORIGIN__: "true" }), compile(PAGES_INLINE.sw)]).then(
        ([loader, sw]) => ({
          loaderFn: (loader.alone ? `(${loader.body})` : `(()=>{${loader.body};return ${loader.name}})()`).replace(
            /<\/script/gi,
            "<\\/script"
          ),
          swScript: sw.alone ? `(${sw.body})();` : `(()=>{${sw.body};${sw.name}()})();`,
        })
      ),
    };
  }
  return pagesInlineCache.value;
}

/** The two inline CloudFront Functions attached to `PagesDistribution` (`*` and `/erga-sw.js`). */
export interface PagesFunctions {
  /** Default behavior (`*`): loader HTML, `/erga-clear`, and 403 for direct files and rogue service workers. */
  pages: string;
  /** `/erga-sw.js` behavior: serves the offline parent-fetch service worker (GET/HEAD) and 403 for all else. */
  sw: string;
}

const CF_RESPONSE_HELPERS =
  `function respond(statusCode, subtype, cacheControl, body, extraHeaders) {\n` +
  `  var headers = {\n` +
  `    'content-type': { value: 'text/' + subtype + ';charset=utf-8' },\n` +
  `    'cache-control': { value: cacheControl },\n` +
  `    'x-content-type-options': { value: 'nosniff' },\n` +
  `    vary: { value: ${jsSingleQuote(PAGES_VARY)} }\n` +
  `  };\n` +
  `  var response = { statusCode: statusCode, headers: headers };\n` +
  `  if (extraHeaders) {\n` +
  `    for (var name in extraHeaders) headers[name] = { value: extraHeaders[name] };\n` +
  `  }\n` +
  `  if (body) response.body = { encoding: 'text', data: body };\n` +
  `  return response;\n` +
  `}\n` +
  `var FORBIDDEN = respond(403, 'plain', 'no-store', 'Forbidden');\n`;

/** Validates one CloudFront Function against CloudFront's 10 KB cap and `cloudfront-js-2.0` syntax, optionally appending ESM export. */
export function finalizeFunction(part: string, source: string, module: boolean, onWarn?: (warning: string) => void): string {
  const code = source + (module ? "export { handler };\n" : "");
  const size = new TextEncoder().encode(code).length;
  if (size > FUNCTION_MAX)
    throw new Error(`The gate's CloudFront Function "${part}" is ${size} bytes: CloudFront takes ${FUNCTION_MAX} at most.`);
  const syntax = refused(code);
  if (syntax.length) throw new Error(`The gate's CloudFront Function "${part}" has syntax that CloudFront refuses: ${syntax.join(", ")}.`);
  const warning = !module ? functionHeadroomWarning(part, size) : null;
  if (warning) (onWarn ?? console.warn)(warning);
  return code;
}

/**
 * Two inline CloudFront Functions for the documents' distribution (`PagesDistribution`) on AWS:
 *   - `pages` (`GatePages`, default `*`): serves the public parent-fetch loader HTML (with SHA-256 CSP and
 *     frame-ancestors restricted to the app origin) and `/erga-clear`, returning 403 for direct files, `/erga-sw.js`,
 *     and rogue service-worker scripts;
 *   - `sw` (`GatePagesSw`, `/erga-sw.js`): serves `/erga-sw.js` on GET/HEAD with `Service-Worker-Allowed: /`,
 *     returning 403 for every other method or path.
 * Both answer 100% of requests at the edge with zero cookies and zero origin hits.
 */
export async function buildPagesFunctions(
  config: { shell: string; https: boolean },
  module = false,
  onWarn?: (warning: string) => void
): Promise<PagesFunctions> {
  const { loaderFn, swScript } = await loadPagesInline();
  const appOrigin = `${config.https ? "https" : "http"}://${config.shell}`;
  const script = `${loaderFn}(${jsonInScript(appOrigin)});`;
  const hash = createHash("sha256").update(script).digest("base64");
  const csp = parentFetchLoaderCsp(hash, appOrigin);
  const html = parentFetchLoaderHtml(script);
  const clear =
    `<!doctype html><script>(async () => {` +
    ` const sw = navigator.serviceWorker;` +
    ` try { sw.controller.postMessage({ type: "erga-pf-clear" }); } catch {}` +
    ` try { for (const name of await caches.keys()) await caches.delete(name); } catch {}` +
    ` try { for (const reg of await sw.getRegistrations()) await reg.unregister(); } catch {}` +
    ` parent.postMessage({ type: "erga-cleared" }, ${jsonInScript(appOrigin)});` +
    ` })();</script>`;
  // Written directly in readable cloudfront-js-2.0-safe ES5 so no origin is ever contacted and each function stays well under 10,240 B.
  const pagesSource =
    `var LOADER_HTML = ${jsSingleQuote(html)};\n` +
    `var CLEAR_HTML = ${jsSingleQuote(clear)};\n` +
    CF_RESPONSE_HELPERS +
    `function handler(event) {\n` +
    `  var request = event.request;\n` +
    `  var uri = request.uri;\n` +
    `  var method = request.method;\n` +
    `  var headers = request.headers;\n` +
    `  var serviceWorker = headers['service-worker'];\n` +
    `  var fetchMode = headers['sec-fetch-mode'];\n` +
    `  var fetchDest = headers['sec-fetch-dest'];\n` +
    `  if (uri == '/erga-sw.js') return FORBIDDEN;\n` +
    `  if (serviceWorker && /^script$/i.test(serviceWorker.value.trim())) return FORBIDDEN;\n` +
    `  if (uri == '/erga-clear' && method == 'GET') {\n` +
    `    return respond(200, 'html', 'no-store', CLEAR_HTML, {\n` +
    `      'content-security-policy': ${JSON.stringify(`frame-ancestors ${appOrigin}`)},\n` +
    `      'referrer-policy': 'no-referrer'\n` +
    `    });\n` +
    `  }\n` +
    `  var isNavigation =\n` +
    `    uri == '/erga-loader' ||\n` +
    `    (fetchMode && fetchMode.value == 'navigate') ||\n` +
    `    (fetchDest && /^(iframe|frame|document)$/.test(fetchDest.value));\n` +
    `  if (method == 'GET' && isNavigation) {\n` +
    `    return respond(200, 'html', 'public,no-cache', LOADER_HTML, {\n` +
    `      'content-security-policy': ${JSON.stringify(csp)},\n` +
    `      'referrer-policy': 'no-referrer'\n` +
    `    });\n` +
    `  }\n` +
    `  return FORBIDDEN;\n` +
    `}\n`;
  const swSource =
    `var SERVICE_WORKER_JS = ${jsSingleQuote(swScript)};\n` +
    CF_RESPONSE_HELPERS +
    `function handler(event) {\n` +
    `  var request = event.request;\n` +
    `  var uri = request.uri;\n` +
    `  var method = request.method;\n` +
    `  if (uri == '/erga-sw.js' && (method == 'GET' || method == 'HEAD')) {\n` +
    `    return respond(200, 'javascript', 'no-cache', method == 'HEAD' ? '' : SERVICE_WORKER_JS, {\n` +
    `      'service-worker-allowed': '/'\n` +
    `    });\n` +
    `  }\n` +
    `  return FORBIDDEN;\n` +
    `}\n`;
  return {
    pages: finalizeFunction("pages", pagesSource, module, onWarn),
    sw: finalizeFunction("pages-sw", swSource, module, onWarn),
  };
}
