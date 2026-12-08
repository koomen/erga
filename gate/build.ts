// Builds the gate's AWS functions, each one file with the deploy's settings in it (CloudFront Functions have no
// environment variables at the edge): the CloudFront Functions (mounts/aws/cloudfront*.ts) and the regional Lambda
// Function URL handler (mounts/aws/lambda.ts). A CloudFront Function must stay under CloudFront's 10 KB, in the
// syntax that cloudfront-js-2.0 takes: the gate is written in CloudFront-compatible JS directly, bundled with syntax
// minification off (so Bun does not synthesize destructuring or move awaits into call arguments), and checked here
// with Vite's parseAst (`refused`).

import { join } from "node:path";
import { parseAst } from "vite";
import type { AgentMode, Config, Idp } from "./core.ts";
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
  Object.fromEntries(Object.entries(idp).map(([name, i]) => [name, { ...i, end: undefined }]));

const endOnly = (idp: Record<string, Idp>) =>
  Object.fromEntries(Object.entries(idp).map(([name, i]) => [name, { client: i.client, ...(i.end ? { end: i.end } : {}) }]));

/** Trims unused fields per CloudFront Function part so each bundle stays under 10 KB. */
function settingsFor(part: Part, config: Omit<Config, "key">) {
  const redirects = config.redirects && config.redirects.length ? config.redirects : undefined;
  const base = { ...config, redirects };
  if (part == "edge") {
    return {
      ...base,
      idp: typeof base.idp == "object" ? withoutEnd(base.idp) : base.idp,
      hours: undefined,
      grantDays: undefined,
      redirects: undefined,
    };
  }
  if (part == "agents") {
    return {
      ...base,
      idp: typeof base.idp == "object" ? {} : base.idp,
      hours: undefined,
      grantDays: undefined,
      sites: undefined,
      chooser: undefined,
      health: undefined,
      ...(base.agents != "oauth" ? { redirects: undefined } : {}),
    };
  }
  if (part == "request") {
    return {
      ...base,
      idp: typeof base.idp == "object" ? {} : base.idp,
      hours: undefined,
      grantDays: undefined,
      ...(base.agents != "oauth" ? { redirects: undefined } : {}),
    };
  }
  return {
    ...base,
    idp: typeof base.idp == "object" ? endOnly(base.idp) : base.idp,
    sites: undefined,
    chooser: undefined,
    health: undefined,
    ...(base.agents != "oauth" ? { redirects: undefined } : {}),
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
  const built = await build(
    `mounts/aws/cloudfront-${part}.ts`,
    { GATE_CONFIG: JSON.stringify(settings) },
    ["crypto", "cloudfront"],
    "node",
    {
      whitespace: true,
      identifiers: true,
      syntax: false,
    }
  );
  const name = /export\s*\{[^}]*?([\w$]+) as handler[^}]*\};?\s*$/.exec(built)?.[1];
  if (!name) throw new Error("The build has no handler.");
  const code = module ? built : built.replace(/export\s*\{[^}]*\};?\s*$/, `function handler(e){return ${name}(e)}`);
  const size = new TextEncoder().encode(code).length;
  if (size > FUNCTION_MAX)
    throw new Error(`The gate's CloudFront Function "${part}" is ${size} bytes: CloudFront takes ${FUNCTION_MAX} at most.`);
  const syntax = refused(code);
  if (syntax.length) throw new Error(`The gate's CloudFront Function "${part}" has syntax that CloudFront refuses: ${syntax.join(", ")}.`);
  const warning = !module ? functionHeadroomWarning(part, size) : null;
  if (warning) (onWarn ?? console.warn)(warning);
  return code;
}

/** The regional Lambda Function URL handler's code: the issuers, where each client secret is in SSM, and whether OAuth is on. */
export const buildLambda = (settings: {
  shell: string;
  region: string;
  idp: Record<string, Omit<Oidc, "secret"> & { secret: string }>;
  oauth?: boolean;
}) =>
  build(
    "mounts/aws/lambda.ts",
    {
      GATE_LAMBDA: JSON.stringify(settings),
      GATE_LAMBDA_OAUTH: JSON.stringify(settings.oauth !== false),
      GATE_LAMBDA_OIDC: JSON.stringify(Object.keys(settings.idp).length > 0),
    },
    ["@aws-sdk/client-ssm", "@aws-sdk/client-secrets-manager"],
    "node"
  );
