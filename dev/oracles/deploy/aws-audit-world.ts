// The AWS world the audit oracles drive (aws-audit-bundle.oracle.test.ts, aws-audit-posture.oracle.test.ts): one
// Terraform ALB shape with or without PrivateLink, and AWS's answers for what the stack's own template deploys. The
// answers are read from the template (terraform/alb.tf: the listeners and their rules, the idle timeout;
// terraform/machine.tf: the machine's firewall), never from the audit's canonical spec, which the audit compares them
// with: a spec that leaves the template fails the audit of a correct deployment.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AwsAuditShape } from "../../../deploy/hosts/aws/audit.ts";
import { buildPagesFunctions } from "../../../gate/build.ts";

export type AuditFront = "alb" | "alb-priv";

export const DOMAINS = { app: "erga.example.com", appZone: "Z1", pages: "pages.example.net", pagesZone: "Z2" };
export const OIDC = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  userinfo: "https://idp.example.com/userinfo",
  clientId: "cid-1",
};

const shapeCache = new Map<string, Promise<AwsAuditShape>>();
export function getShape(front: AuditFront): Promise<AwsAuditShape> {
  let pending = shapeCache.get(front);
  if (!pending) {
    pending = (async (): Promise<AwsAuditShape> => {
      const stack = `erga-${front}`;
      const { pages: pagesFunction, sw: pagesSwFunction } = await buildPagesFunctions({ shell: DOMAINS.app, https: true });
      return {
        stack,
        app: DOMAINS.app,
        oidc: OIDC,
        sessionHours: 168,
        pagesFunction,
        pagesSwFunction,
        ...(front == "alb-priv" ? { privateAgentHost: "mcp.erga.example.com" } : {}),
      };
    })();
    shapeCache.set(front, pending);
  }
  return pending;
}

// ------------------------------------------------------------------ the template, as far as the audit's units go

const TF = join(import.meta.dir, "../../../deploy/hosts/aws/terraform");

/** One block of a Terraform file: its labels, its arguments as written, and the blocks in it by their type. */
interface Block {
  labels: string[];
  args: Record<string, string>;
  blocks: Record<string, Block[]>;
}

const depth = (text: string) => (text.match(/[[{(]/g)?.length ?? 0) - (text.match(/[\]})]/g)?.length ?? 0);

/** A Terraform file's blocks. It reads the template's own layout: one block opening, argument or `}` on a line. */
function readTemplate(file: string): Block {
  const root: Block = { labels: [], args: {}, blocks: {} };
  const open = [root];
  const lines = readFileSync(join(TF, file), "utf8").split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!.trim();
    if (!line || line.startsWith("#")) continue;
    if (line == "}") {
      open.pop();
      continue;
    }
    const arg = /^(\w+)\s*=\s*(.*)$/.exec(line);
    if (arg) {
      let value = arg[2]!;
      while (depth(value) > 0) value += ` ${lines[++n]!.trim()}`;
      open.at(-1)!.args[arg[1]!] = value;
      continue;
    }
    const block = /^(\w+)((?:\s+"[^"]*")*)\s*\{(\})?$/.exec(line);
    if (!block) throw new Error(`${file}:${n + 1}: not a line of a template that this world reads: ${line}`);
    const b: Block = { labels: [...block[2]!.matchAll(/"([^"]*)"/g)].map((m) => m[1]!), args: {}, blocks: {} };
    (open.at(-1)!.blocks[block[1]!] ??= []).push(b);
    if (!block[3]) open.push(b);
  }
  return root;
}

const templates = new Map<string, Block>();
const template = (file: string) => templates.get(file) ?? templates.set(file, readTemplate(file)).get(file)!;
/** The template's resources of one type, each with its name as its second label. */
const resources = (file: string, type: string) => (template(file).blocks.resource ?? []).filter((r) => r.labels[0] == type);

/** The value of one of the template's expressions: a text, a number, a list, a product, or a name in `scope`. */
function valueOf(expr: string, scope: Record<string, any>): any {
  const e = expr.trim();
  if (/^\d+$/.test(e)) return Number(e);
  if (/^"[^"$]*"$/.test(e)) return e.slice(1, -1);
  if (e.startsWith("[") && e.endsWith("]")) return (e.slice(1, -1).match(/"[^"]*"|[^,\s]+/g) ?? []).map((x) => valueOf(x, scope));
  const times = /^(.+) \* (\d+)$/.exec(e);
  if (times) return valueOf(times[1]!, scope) * Number(times[2]);
  const made = /^(.+) != null \? 1 : 0$/.exec(e);
  if (made) return valueOf(made[1]!, scope) != null ? 1 : 0;
  let v = scope;
  for (const name of /^[\w.[\]]+$/.test(e) ? e.replaceAll("[0]", "").split(".") : [e]) {
    if (v == null || !Object.hasOwn(v, name)) throw new Error(`An expression of the template that this world cannot read: ${e}`);
    v = v[name];
  }
  return v;
}

/** AWS's answers for the stack of `shape`, with the ids AWS gave its resources: what `elbv2` and `ec2` describe. */
export function makeLiveInfraFromShape(shape: AwsAuditShape) {
  const lb = "arn:aws:elasticloadbalancing:us-west-2:1";
  const physByLogical = new Map<string, string>([
    ["Firewall", "sg-fw-1111"],
    ["AlbFirewall", "sg-alb-2222"],
    ["PrivateNlbFirewall", "sg-nlb-3333"],
    ["Alb", `${lb}:loadbalancer/app/erga/abc`],
    ["TargetGroup", `${lb}:targetgroup/erga/def`],
    ["HttpListener", `${lb}:listener/app/erga/abc/http80`],
    ["HttpsListener", `${lb}:listener/app/erga/abc/https443`],
  ]);
  const phys = (logical: string) => physByLogical.get(logical)!;
  const locals: Record<string, any> = { pages_inline: JSON.parse(readFileSync(join(TF, "generated/pages-inline.json"), "utf8")) };
  for (const [name, written] of Object.entries(template("locals.tf").blocks.locals![0]!.args))
    if (/^(\d+|"[^"$]*")$/.test(written)) locals[name] = valueOf(written, {});
  const scope = {
    local: locals,
    var: {
      app_host: shape.app,
      private_agent: shape.privateAgentHost ? { host: shape.privateAgentHost } : null,
      oidc: {
        issuer: shape.oidc.issuer,
        authorization_endpoint: shape.oidc.authorize,
        token_endpoint: shape.oidc.token,
        user_info_endpoint: shape.oidc.userinfo,
        client_id: shape.oidc.clientId,
        // (variables.tf: the scope's default.)
        scope: shape.oidc.scope ?? "openid email profile",
        session_hours: shape.sessionHours,
      },
    },
    aws_security_group: {
      machine: { id: phys("Firewall") },
      alb: { id: phys("AlbFirewall") },
      private_nlb: { id: phys("PrivateNlbFirewall") },
    },
    aws_lb: { app: { arn: phys("Alb") } },
    aws_lb_target_group: { app: { arn: phys("TargetGroup") } },
    aws_lb_listener: { http: { arn: phys("HttpListener") }, https: { arn: phys("HttpsListener") } },
  };
  const of = (b: Block, name: string) => {
    if (b.args[name] == null) throw new Error(`The template gives no ${name} where this world reads one.`);
    return valueOf(b.args[name], scope);
  };

  // The machine's firewall: one permission for each ingress rule of the machine's group (their ports differ).
  const ipPermissions: Record<string, any>[] = resources("machine.tf", "aws_vpc_security_group_ingress_rule")
    .filter((r) => of(r, "security_group_id") == phys("Firewall") && (r.args.count == null || of(r, "count") == 1))
    .map((r) => ({
      IpProtocol: of(r, "ip_protocol"),
      FromPort: of(r, "from_port"),
      ToPort: of(r, "to_port"),
      UserIdGroupPairs: [{ GroupId: of(r, "referenced_security_group_id"), UserId: "111122223333" }],
      IpRanges: [],
      Ipv6Ranges: [],
      PrefixListIds: [],
    }));

  // An action as `elbv2 describe-rules` writes it: AWS fills a redirect's host, path and query, gives a forward its
  // target twice, and never gives back the client secret.
  const action = (a: Block): Record<string, any> => {
    const Type = of(a, "type") as string;
    const Order = a.args.order ? of(a, "order") : 1;
    const part = a.blocks[Type.replace("-", "_")]?.[0];
    if (Type == "forward") {
      const arn = of(a, "target_group_arn");
      return { Type, Order, TargetGroupArn: arn, ForwardConfig: { TargetGroups: [{ TargetGroupArn: arn, Weight: 1 }] } };
    }
    if (!part) throw new Error(`An action of the template that this world cannot read: ${Type}`);
    if (Type == "redirect")
      return {
        Type,
        Order,
        RedirectConfig: {
          Protocol: of(part, "protocol"),
          Port: of(part, "port"),
          Host: "#{host}",
          Path: "/#{path}",
          Query: "#{query}",
          StatusCode: of(part, "status_code"),
        },
      };
    if (Type == "fixed-response")
      return {
        Type,
        Order,
        FixedResponseConfig: {
          StatusCode: of(part, "status_code"),
          ContentType: of(part, "content_type"),
          MessageBody: of(part, "message_body"),
        },
      };
    return {
      Type,
      Order,
      AuthenticateOidcConfig: {
        Issuer: of(part, "issuer"),
        AuthorizationEndpoint: of(part, "authorization_endpoint"),
        TokenEndpoint: of(part, "token_endpoint"),
        UserInfoEndpoint: of(part, "user_info_endpoint"),
        ClientId: of(part, "client_id"),
        Scope: of(part, "scope"),
        SessionCookieName: of(part, "session_cookie_name"),
        SessionTimeout: of(part, "session_timeout"),
        OnUnauthenticatedRequest: of(part, "on_unauthenticated_request"),
      },
    };
  };
  const condition = (c: Block): Record<string, any> => {
    const [kind, [part]] = Object.entries(c.blocks)[0] as [string, Block[]];
    // AWS keeps no order of a condition's values.
    const Values = (of(part!, "values") as string[]).toReversed();
    // (A host or a path comes twice: AWS still fills the field `Values` that it had before the configs.)
    if (kind == "host_header") return { Field: "host-header", Values, HostHeaderConfig: { Values } };
    if (kind == "path_pattern") return { Field: "path-pattern", Values, PathPatternConfig: { Values } };
    if (kind == "http_request_method") return { Field: "http-request-method", HttpRequestMethodConfig: { Values } };
    if (kind == "http_header") return { Field: "http-header", HttpHeaderConfig: { HttpHeaderName: of(part!, "http_header_name"), Values } };
    throw new Error(`A condition of the template that this world cannot read: ${kind}`);
  };

  // The listeners, and each one's rules: its default action as the rule "default", then the template's rules for it.
  // AWS promises no order of listeners, rules, conditions or actions (an action has its Order): all come turned round.
  const listeners: Record<string, any>[] = [];
  const rulesByArn = new Map<string, Record<string, any>[]>();
  for (const l of resources("alb.tf", "aws_lb_listener")) {
    const arn = scope.aws_lb_listener[l.labels[1] as "http" | "https"].arn;
    listeners.unshift({
      ListenerArn: arn,
      LoadBalancerArn: of(l, "load_balancer_arn"),
      Port: of(l, "port"),
      Protocol: of(l, "protocol"),
      ...(l.args.ssl_policy ? { SslPolicy: of(l, "ssl_policy") } : {}),
    });
    const rules = resources("alb.tf", "aws_lb_listener_rule")
      .filter((r) => of(r, "listener_arn") == arn)
      .map((r) => ({
        Priority: String(of(r, "priority")),
        IsDefault: false,
        Conditions: r.blocks.condition!.map(condition).toReversed(),
        Actions: r.blocks.action!.map(action).toReversed(),
      }));
    rulesByArn.set(
      arn,
      [...rules, { Priority: "default", IsDefault: true, Conditions: [], Actions: l.blocks.default_action!.map(action) }].toReversed()
    );
  }

  const albAttributes = [
    { Key: "access_logs.s3.enabled", Value: "false" },
    { Key: "idle_timeout.timeout_seconds", Value: String(of(resources("alb.tf", "aws_lb")[0]!, "idle_timeout")) },
    { Key: "routing.http.drop_invalid_header_fields.enabled", Value: "true" },
  ];
  return { ipPermissions, listeners, rulesByArn, albAttributes, physByLogical };
}
