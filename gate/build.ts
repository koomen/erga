// Builds the gate's AWS functions, each one file with the deploy's settings in it (CloudFront Functions have no
// environment variables at the edge): the CloudFront Functions (mounts/aws/cloudfront*.ts) and the regional Lambda
// Function URL handler (mounts/aws/lambda.ts). A CloudFront Function must stay under CloudFront's 10 KB, in the
// syntax that cloudfront-js-2.0 takes: the gate is written in CloudFront-compatible JS directly, bundled with syntax
// minification off (so Bun does not synthesize destructuring or move awaits into call arguments), and checked here
// with Vite's parseAst (`refused`).

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { parseAst } from "vite";
import { PAGES_VARY, parentFetchLoaderCsp, parentFetchLoaderHtml } from "../shared/offline.ts";
import { allowedRedirect, type AgentMode, type Config, type Idp } from "./core.ts";
import PAGES_INLINE from "./inputs.json";
import type { Oidc } from "./oidc.ts";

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

/**
 * Removes dead `if (false)` / `if (true)` shells and bundler file-banner comments left by `minify: false` so deployed
 * unminified edge functions read cleanly and fit comfortably under AWS's 10 KB / 4 KB limits. Uses exact ESTree spans.
 */
export function cleanUnminified(code: string): string {
  type SpanNode = AstNode & { start: number; end: number };
  const boolOf = (n: unknown): boolean | null => {
    const x = n as AstNode | null | undefined;
    return x && x.type == "Literal" && typeof x.value == "boolean" ? x.value : null;
  };
  const unwrap = (src: string, n: SpanNode, inBlock: boolean): string => {
    if (n.type == "EmptyStatement") return "";
    if (inBlock && n.type == "BlockStatement") return src.slice(n.start + 1, n.end - 1);
    return src.slice(n.start, n.end);
  };
  let out = code.replace(/^\/\/ [^\n]*\n/gm, "");
  for (let pass = 0; pass < 6; pass++) {
    const edits: { start: number; end: number; text: string }[] = [];
    const visit = (v: unknown, parentType: string) => {
      if (!v || typeof v != "object") return;
      if (Array.isArray(v)) {
        for (const item of v) visit(item, parentType);
        return;
      }
      const n = v as SpanNode;
      if (n.type == "IfStatement") {
        const inBlock = parentType == "BlockStatement" || parentType == "Program";
        const test = boolOf(n.test);
        const cons = n.consequent as SpanNode;
        const alt = (n.alternate as SpanNode | null) ?? null;
        if (test === false) {
          if (!alt) {
            edits.push({ start: n.start, end: n.end, text: inBlock ? "" : ";" });
            return;
          }
          edits.push({ start: n.start, end: n.end, text: unwrap(out, alt, inBlock) });
          return;
        }
        if (test === true) {
          edits.push({ start: n.start, end: n.end, text: unwrap(out, cons, inBlock) });
          return;
        }
        if (alt && alt.type == "IfStatement" && boolOf(alt.test) === false) {
          const nextAlt = (alt.alternate as SpanNode | null) ?? null;
          if (!nextAlt) edits.push({ start: cons.end, end: n.end, text: "" });
          else edits.push({ start: alt.start, end: alt.end, text: out.slice(nextAlt.start, nextAlt.end) });
          return;
        }
        if (alt && alt.type == "BlockStatement" && Array.isArray(alt.body) && alt.body.length == 0) {
          edits.push({ start: cons.end, end: n.end, text: "" });
          return;
        }
      }
      for (const key of Object.keys(n)) {
        if (key == "type" || key == "start" || key == "end") continue;
        visit(n[key], n.type);
      }
    };
    visit(parseAst(out), "Program");
    if (!edits.length) break;
    edits.sort((a, b) => b.start - a.start);
    for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return `${out
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()}\n`;
}

/** Whether a built edge function was minified (single/few lines) rather than shipped verbatim unminified. */
export const isMinified = (code: string) => code.trim().split("\n").length <= 10;

const build = async (
  entry: string,
  define: Record<string, string>,
  external: string[],
  target: "browser" | "node",
  minify: boolean | { whitespace: boolean; identifiers: boolean; syntax: boolean } = true
) => {
  const out = await Bun.build({ entrypoints: [join(import.meta.dir, entry)], minify, define, external, target, format: "esm" });
  if (!out.success) throw new Error(out.logs.join("\n"));
  return out.outputs[0].text();
};

/** The gate's CloudFront Functions (mounts/aws/cloudfront*.ts): `agents` is only built when OAuth is enabled. */
export const PARTS = ["edge", "agents", "request", "response"] as const;
export type Part = (typeof PARTS)[number];
/** The CloudFront Function parts needed for a deploy's external-agents mode. */
export const partsFor = (agents: AgentMode): readonly Part[] => (agents == "oauth" ? PARTS : ["edge", "request", "response"]);

const withoutEnd = (idp: Record<string, Idp>) =>
  Object.fromEntries(Object.entries(idp).map(([name, i]) => [name, { ...i, end: undefined, logoutParam: undefined }]));

const endOnly = (idp: Record<string, Idp>) =>
  Object.fromEntries(Object.entries(idp).map(([name, i]) => [name, { client: i.client, ...(i.end ? { end: i.end } : {}) }]));

/** Trims unused fields per CloudFront Function part so each bundle stays under 10 KB. */
function settingsFor(part: Part, config: Omit<Config, "key">) {
  // When privateHost is set, /oauth/authorize runs at the origin under its own key (handlePrivateAuthorize), never on CloudFront.
  const oauthUi = config.agents == "oauth" && !config.privateHost;
  const trusted =
    oauthUi && config.trustedRedirects && config.trustedRedirects.length
      ? config.trustedRedirects.filter((u) => allowedRedirect(u, config))
      : [];
  const trustedRedirects = trusted.length ? trusted : undefined;
  const rawRedirects =
    (oauthUi || (part == "agents" && config.agents == "oauth")) && config.redirects && config.redirects.length ? config.redirects : [];
  const redirects = rawRedirects.length ? rawRedirects : undefined;
  // `https`, `open`, and `privateHost` are folded via compile-time flags; privateHost never runs on CloudFront.
  const base = { ...config, https: undefined, open: undefined, redirects, trustedRedirects, privateHost: undefined };
  if (part == "edge") {
    return {
      ...base,
      content: undefined,
      idp: typeof base.idp == "object" ? withoutEnd(base.idp) : base.idp,
      agents: undefined,
      hours: undefined,
      grantDays: undefined,
      redirects: undefined,
      trustedRedirects: undefined,
    };
  }
  if (part == "agents") {
    return {
      ...base,
      content: undefined,
      idp: typeof base.idp == "object" ? undefined : base.idp,
      hours: undefined,
      grantDays: undefined,
      sites: undefined,
      chooser: undefined,
      health: undefined,
      trustedRedirects: undefined,
    };
  }
  if (part == "request") {
    return {
      ...base,
      idp: typeof base.idp == "object" ? endOnly(base.idp) : base.idp,
      agents: undefined,
      hours: undefined,
      grantDays: undefined,
      trustedRedirects: undefined,
    };
  }
  // On `response`, `trustedRedirects` is already intersected with `allowedRedirect`, so omit duplicates from `redirects`.
  const extraRedirects = rawRedirects.filter((u) => !trusted.includes(u));
  return {
    ...base,
    content: undefined,
    idp: typeof base.idp == "object" ? undefined : base.idp,
    agents: undefined,
    grantDays: config.agents == "off" ? undefined : base.grantDays,
    redirects: extraRedirects.length ? extraRedirects : undefined,
    sites: undefined,
    chooser: undefined,
    health: undefined,
  };
}

/**
 * One CloudFront Function's code for a deploy's settings (the key is not among them: it is in the KeyValueStore).
 * `module`: with its export kept, for the tests to load; CloudFront takes none, and calls `handler` by its name.
 */
export async function buildFunction(
  part: Part,
  config: Omit<Config, "key">,
  module = false,
  onWarn?: (warning: string) => void
): Promise<string> {
  const settings = settingsFor(part, config);
  // Trap: syntax minification stays off — Bun's syntax minifier synthesizes destructuring and moves awaits into call arguments.
  // Build-time booleans match `config` verbatim so dead branches (e.g. Cloudflare Access or local HTTP on CloudFront) fold cleanly.
  const oauthUi = config.agents == "oauth" && !config.privateHost;
  const hasTrusted = !!settings.trustedRedirects?.length;
  const idps = typeof config.idp == "object" ? Object.values(config.idp) : [];
  const logoutParam = idps.length == 1 && idps[0].logoutParam ? idps[0].logoutParam : "post_logout_redirect_uri";
  const define: Record<string, string> = {
    GATE_CONFIG: JSON.stringify(settings),
    GATE_ACCESS: JSON.stringify(config.idp == "access"),
    GATE_HTTPS: JSON.stringify(!!config.https),
    GATE_OPEN: JSON.stringify(!!config.open),
    GATE_NO_TAG: JSON.stringify(!config.tag),
    GATE_AGENTS_OFF: JSON.stringify(config.agents == "off"),
    GATE_OAUTH_AS: JSON.stringify(config.agents == "oauth"),
    GATE_OAUTH_UI: JSON.stringify(oauthUi),
    GATE_TRUSTED: JSON.stringify(hasTrusted),
    // `response` pre-filters trustedRedirects through allowedRedirect and drops duplicates from redirects.
    GATE_TRUSTED_ALLOWED: JSON.stringify(part == "response" && hasTrusted),
    GATE_PRIVATE: JSON.stringify(!!config.privateHost),
    // CloudFront fronts shell/content only; privateHost traffic runs on the EC2 private listener (mounts/web.ts).
    GATE_PRIVATE_LOCAL: "false",
    GATE_LOGOUT_PARAM: JSON.stringify(logoutParam),
    // CloudFront has no edge deny list: a removed person's cookie is refused at Erga's server (server/identity/admit.ts).
    GATE_NO_DENY: "true",
    GATE_NO_SITES: JSON.stringify(!settings.sites?.length),
    GATE_NO_HEALTH: JSON.stringify(!settings.health),
    GATE_NO_CHOOSER: JSON.stringify(settings.chooser == null),
    GATE_NO_END: JSON.stringify(!(typeof settings.idp == "object" && Object.values(settings.idp).some((i) => !!i.end))),
    GATE_NO_MORE: JSON.stringify(!(typeof config.idp == "object" && Object.values(config.idp).some((i) => !!i.more))),
    GATE_NO_REDIRECTS: JSON.stringify(!settings.redirects?.length),
  };
  const wrap = (built: string) => {
    const m = /export\s*\{\s*([\w$]+)(?:\s+as\s+handler)?\s*\};?\s*$/.exec(built);
    if (!m) throw new Error("The build has no handler.");
    if (module) return built;
    const name = m[1];
    const tail = name == "handler" ? "" : `function handler(e) { return ${name}(e); }\n`;
    return `${built.slice(0, m.index).trimEnd()}\n${tail}`;
  };
  // Ship unminified by default so reviewers can audit verbatim deployed JS with zero minifier trust; fall back to
  // whitespace+identifier minification only if a large config (e.g. public OAuth or many redirects) exceeds 10 KB.
  const readable = wrap(cleanUnminified(await build(`mounts/aws/cloudfront-${part}.ts`, define, ["crypto", "cloudfront"], "node", false)));
  let code = readable;
  if (new TextEncoder().encode(code).length > FUNCTION_MAX) {
    const minified = await build(`mounts/aws/cloudfront-${part}.ts`, define, ["crypto", "cloudfront"], "node", {
      whitespace: true,
      identifiers: true,
      syntax: false,
    });
    code = wrap(minified);
  }
  const size = new TextEncoder().encode(code).length;
  if (size > FUNCTION_MAX)
    throw new Error(`The gate's CloudFront Function "${part}" is ${size} bytes: CloudFront takes ${FUNCTION_MAX} at most.`);
  const syntax = refused(code);
  if (syntax.length) throw new Error(`The gate's CloudFront Function "${part}" has syntax that CloudFront refuses: ${syntax.join(", ")}.`);
  const warning = !module ? functionHeadroomWarning(part, size) : null;
  if (warning) (onWarn ?? console.warn)(warning);
  return code;
}

/** CloudFormation's inline Lambda ZipFile limit (bytes/characters). */
export const LAMBDA_INLINE_MAX = 4096;

/** The regional Lambda Function URL handler's code: the issuers, where each client secret is in SSM, and whether OAuth is on. */
export async function buildLambda(settings: {
  shell: string;
  region: string;
  idp: Record<string, Omit<Oidc, "secret"> & { secret: string }>;
  oauth?: boolean;
}): Promise<string> {
  const define = {
    GATE_LAMBDA: JSON.stringify(settings),
    GATE_LAMBDA_OAUTH: JSON.stringify(settings.oauth !== false),
    GATE_LAMBDA_OIDC: JSON.stringify(Object.keys(settings.idp).length > 0),
  };
  const external = ["@aws-sdk/client-ssm", "@aws-sdk/client-secrets-manager"];
  const readable = cleanUnminified(await build("mounts/aws/lambda.ts", define, external, "node", false));
  // Keep margin for `exports.handler = ...` swap performed when inlining into CloudFormation ZipFile.
  if (readable.length <= LAMBDA_INLINE_MAX - 16) return readable;
  return build("mounts/aws/lambda.ts", define, external, "node", true);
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

/**
 * One inline CloudFront Function for the documents' distribution (`PagesDistribution`) on AWS: serves only the public
 * parent-fetch loader HTML (with SHA-256 CSP and frame-ancestors restricted to the app origin) and `/erga-sw.js` with
 * zero cookies and zero origin hits, returning 403 for direct files and rogue service-worker scripts.
 */
export async function buildPagesFunction(
  config: Pick<Config, "shell" | "https">,
  module = false,
  onWarn?: (warning: string) => void
): Promise<string> {
  const { loaderFn, swScript } = await loadPagesInline();
  const appOrigin = `${config.https ? "https" : "http"}://${config.shell}`;
  const script = `${loaderFn}(${jsonInScript(appOrigin)});`;
  const hash = createHash("sha256").update(script).digest("base64");
  const csp = parentFetchLoaderCsp(hash, appOrigin);
  const html = parentFetchLoaderHtml(script);
  const clear = `<!doctype html><script>(async()=>{let s=navigator.serviceWorker,c=caches;try{s.controller.postMessage({type:"erga-pf-clear"})}catch{}try{for(let k of await c.keys())await c.delete(k)}catch{}try{for(let r of await s.getRegistrations())await r.unregister()}catch{}parent.postMessage({type:"erga-cleared"},${jsonInScript(appOrigin)})})()</script>`;
  // Written directly in cloudfront-js-2.0-safe ES5 so no origin is ever contacted and size stays under 10,240 B.
  const body =
    `var H=${jsSingleQuote(html)},S=${jsSingleQuote(swScript)};\n` +
    `function f(c,t,k,b,x){var h={'content-type':{value:'text/'+t+';charset=utf-8'},'cache-control':{value:k},'x-content-type-options':{value:'nosniff'},vary:{value:${jsSingleQuote(PAGES_VARY)}}},o={statusCode:c,headers:h};if(x)for(var i in x)h[i]={value:x[i]};if(b)o.body={encoding:'text',data:b};return o}\n` +
    `var F=f(403,'plain','no-store','Forbidden');\n` +
    `function handler(e){\n` +
    `  var r=e.request,u=r.uri,m=r.method,h=r.headers,w=h['service-worker'],n=h['sec-fetch-mode'],d=h['sec-fetch-dest'];\n` +
    `  if(u=='/erga-sw.js'&&(m=='GET'||m=='HEAD'))return f(200,'javascript','no-cache',m=='HEAD'?'':S,{'service-worker-allowed':'/'});\n` +
    `  if(w&&/^script$/i.test(w.value.trim()))return F;\n` +
    `  if(u=='/erga-clear'&&m=='GET')return f(200,'html','no-store',${jsSingleQuote(clear)},{'content-security-policy':${JSON.stringify(`frame-ancestors ${appOrigin}`)},'referrer-policy':'no-referrer'});\n` +
    `  if(m=='GET'&&(u=='/erga-loader'||(n&&n.value=='navigate')||(d&&/^(iframe|frame|document)$/.test(d.value))))return f(200,'html','public,no-cache',H,{'content-security-policy':${JSON.stringify(csp)},'referrer-policy':'no-referrer'});\n` +
    `  return F;\n` +
    `}\n` +
    (module ? "export{handler};\n" : "");
  const size = new TextEncoder().encode(body).length;
  if (size > FUNCTION_MAX)
    throw new Error(`The gate's CloudFront Function "pages" is ${size} bytes: CloudFront takes ${FUNCTION_MAX} at most.`);
  const syntax = refused(body);
  if (syntax.length) throw new Error(`The gate's CloudFront Function "pages" has syntax that CloudFront refuses: ${syntax.join(", ")}.`);
  const warning = !module ? functionHeadroomWarning("pages", size) : null;
  if (warning) (onWarn ?? console.warn)(warning);
  return body;
}
