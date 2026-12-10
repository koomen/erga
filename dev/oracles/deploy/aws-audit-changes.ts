// The changes of aws-audit-posture's world (aws-audit-posture.oracle.test.ts) that edit AWS's answers (a source of the
// machine's firewall, a rule or a listener of the load balancer), have AWS refuse one read of a unit (the audit then
// shows that unit as one it could not read, and goes on), or edit the audit bundle on the auditor's disk: each with
// what the audit must then show.

import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UNREAD } from "../../../deploy/audit.ts";
import type { AuditFront, makeLiveInfraFromShape } from "./aws-audit-world.ts";

/** Any sha-256, or the first digits of one: the audit shows hashes, and the oracle checks that they differ, not which. */
export const H = "#";

/**
 * What the audit must show after one change to the deployment: the fact it fails on with what that fact shows
 * (expected, observed); null: the change touches nothing there.
 */
export type Shows = readonly [id: string, expected: string, observed: string] | null;

type Infra = ReturnType<typeof makeLiveInfraFromShape>;

export interface Edit {
  shows: (f: AuditFront) => Shows;
  /** Edits AWS's answers. */
  infra?: (i: Infra) => void;
  /** The error AWS refuses a call with (the AWS CLI's arguments), if it refuses it. */
  refuses?: (call: readonly string[]) => string | false;
  /** Edits the audit bundle in its folder. */
  bundle?: (dir: string) => void;
}

const drifts = (id: string) => () => [id, H, H] as const;
const unread = (id: string) => () => [id, H, UNREAD] as const;
const refuse = (op: string, error: string, flag?: string) => (call: readonly string[]) =>
  call[1] == op && (!flag || call.includes(flag)) && error;

const FIREWALL = "network.Firewall";
const ALB = "network.AlbListeners";
const BUNDLE = "edge.setup-bundle";
const OTHER_TARGET = "arn:aws:elasticloadbalancing:us-west-2:999988887777:targetgroup/other/999";

/** The machine's permission for celld's port: AWS keeps every source of one port in one permission. */
const celld = (i: Infra) => i.ipPermissions[0]!;
const rules = (i: Infra, listener: "HttpListener" | "HttpsListener") => i.rulesByArn.get(i.physByLogical.get(listener)!)!;
/** A condition of one of the HTTPS listener's rules, by the rule's priority and the condition's field. */
const condition = (i: Infra, priority: string, field: string) =>
  rules(i, "HttpsListener")
    .find((r) => r.Priority == priority)!
    .Conditions.find((c: { Field: string }) => c.Field == field);
/** An action of the HTTPS listener's rule that signs people in for the pages (priority 30). */
const pages = (i: Infra, type: string) =>
  rules(i, "HttpsListener")
    .find((r) => r.Priority == "30")!
    .Actions.find((a: { Type: string }) => a.Type == type);
const redirect = (i: Infra) => rules(i, "HttpListener")[0]!.Actions[0].RedirectConfig;

const tampered = (observed: string) => () => [BUNDLE, "intact", observed] as const;
const manifest = (edit: (m: any) => void) => (dir: string) => {
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  edit(m);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
};
const unit = (m: { units: { logicalId: string; sha256: string; name?: string }[] }, id: string) => m.units.find((u) => u.logicalId == id);

export const EDITS = {
  // One more source on celld's port, each way AWS writes a source; and the firewall gone, or its read refused.
  "network-fw-world": { shows: drifts(FIREWALL), infra: (i) => celld(i).IpRanges.push({ CidrIp: "0.0.0.0/0" }) },
  "network-fw-ipv6": { shows: drifts(FIREWALL), infra: (i) => celld(i).Ipv6Ranges.push({ CidrIpv6: "::/0" }) },
  "network-fw-prefix-list": {
    shows: drifts(FIREWALL),
    infra: (i) => celld(i).PrefixListIds.push({ PrefixListId: "pl-0123456789abcdef0" }),
  },
  "network-fw-other-group": {
    shows: drifts(FIREWALL),
    infra: (i) => celld(i).UserIdGroupPairs.push({ GroupId: "sg-other-9999", UserId: "999988887777" }),
  },
  "network-fw-gone": { shows: unread(FIREWALL), refuses: refuse("describe-security-groups", "InvalidGroup.NotFound", "--group-ids") },
  "network-fw-denied": {
    shows: unread(FIREWALL),
    refuses: refuse("describe-security-groups", "UnauthorizedOperation", "--group-ids"),
  },

  // The load balancer: plain HTTP sent elsewhere, the pages' rule forwarding elsewhere or signing in another way, a rule
  // or a listener that lets a request past the sign-in, old TLS; and the load balancer gone, or the read of its
  // listeners or of their rules refused.
  "network-alb-redirect-host": {
    shows: drifts(ALB),
    infra: (i) => {
      redirect(i).Host = "erga.attacker.example.com";
    },
  },
  "network-alb-redirect-path": {
    shows: drifts(ALB),
    infra: (i) => {
      redirect(i).Path = "/elsewhere";
    },
  },
  "network-alb-redirect-query": {
    shows: drifts(ALB),
    infra: (i) => {
      redirect(i).Query = "next=https://attacker.example.com";
    },
  },
  // A rule that no longer holds what it held: the API's rule for another host or without the agents' path, the
  // changes' rule without DELETE, the forged host's rule for a header nobody sends.
  "network-alb-rule-host": {
    shows: drifts(ALB),
    infra: (i) => {
      const host = condition(i, "20", "host-header");
      host.Values = host.HostHeaderConfig.Values = ["other.example.com"];
    },
  },
  "network-alb-rule-path": {
    shows: drifts(ALB),
    infra: (i) => {
      const path = condition(i, "20", "path-pattern");
      path.Values = path.PathPatternConfig.Values = path.Values.filter((v: string) => v != "/mcp*");
    },
  },
  "network-alb-rule-method": {
    shows: drifts(ALB),
    infra: (i) => {
      const method = condition(i, "22", "http-request-method").HttpRequestMethodConfig;
      method.Values = method.Values.filter((v: string) => v != "DELETE");
    },
  },
  "network-alb-rule-header": {
    shows: drifts(ALB),
    infra: (i) => {
      condition(i, "1", "http-header").HttpHeaderConfig.HttpHeaderName = "X-Forwarded-Hos";
    },
  },
  "network-alb-other-target": {
    shows: drifts(ALB),
    infra: (i) => {
      const forward = pages(i, "forward");
      forward.TargetGroupArn = OTHER_TARGET;
      forward.ForwardConfig.TargetGroups[0].TargetGroupArn = OTHER_TARGET;
    },
  },
  "network-alb-forward-split": {
    shows: drifts(ALB),
    infra: (i) => {
      // AWS names no single target when a rule forwards to several.
      const forward = pages(i, "forward");
      delete forward.TargetGroupArn;
      forward.ForwardConfig.TargetGroups.push({ TargetGroupArn: OTHER_TARGET, Weight: 1 });
    },
  },
  "network-alb-extra-params": {
    shows: drifts(ALB),
    infra: (i) => {
      pages(i, "authenticate-oidc").AuthenticateOidcConfig.AuthenticationRequestExtraParams = { prompt: "none" };
    },
  },
  "network-alb-other-sign-in": {
    shows: drifts(ALB),
    infra: (i) => {
      const signIn = pages(i, "authenticate-oidc");
      signIn.Type = "authenticate-cognito";
      signIn.AuthenticateCognitoConfig = { UserPoolArn: "arn:aws:cognito-idp:us-west-2:999988887777:userpool/us-west-2_other" };
      delete signIn.AuthenticateOidcConfig;
    },
  },
  "network-alb-bypass-rule": {
    shows: drifts(ALB),
    infra: (i) =>
      rules(i, "HttpsListener").push({
        Priority: "5",
        IsDefault: false,
        Conditions: [{ Field: "source-ip", SourceIpConfig: { Values: ["198.51.100.0/24"] } }],
        Actions: [{ ...pages(i, "forward"), Order: 1 }],
      }),
  },
  "network-alb-plain-listener": {
    shows: drifts(ALB),
    infra: (i) => {
      const arn = `${i.physByLogical.get("HttpListener")}-8080`;
      i.listeners.push({ ListenerArn: arn, LoadBalancerArn: i.physByLogical.get("Alb"), Port: 8080, Protocol: "HTTP" });
      i.rulesByArn.set(arn, [{ Priority: "default", IsDefault: true, Conditions: [], Actions: [{ ...pages(i, "forward"), Order: 1 }] }]);
    },
  },
  "network-alb-tls-policy": {
    shows: drifts(ALB),
    infra: (i) => {
      i.listeners.find((l) => l.Port == 443)!.SslPolicy = "ELBSecurityPolicy-2016-08";
    },
  },
  "network-alb-gone": { shows: unread(ALB), refuses: refuse("describe-listeners", "LoadBalancerNotFound") },
  "network-alb-denied": { shows: unread(ALB), refuses: refuse("describe-listeners", "AccessDenied") },
  "network-alb-rules-denied": { shows: unread(ALB), refuses: refuse("describe-rules", "AccessDenied") },

  // The documents' edge functions: one gone, or the read of both refused.
  "edge-cf-gone": {
    shows: unread("edge.GatePagesSw"),
    refuses: (call) => call.some((a) => a.endsWith("-pages-sw")) && "NoSuchFunctionExists",
  },
  "edge-cf-denied": { shows: unread("edge.GatePages"), refuses: refuse("get-function", "AccessDenied") },

  // The audit bundle on the auditor's disk: a file of it gone or edited, or its manifest saying something else.
  "bundle-no-manifest": { shows: tampered("missing manifest.json"), bundle: (dir) => rmSync(join(dir, "manifest.json")) },
  "bundle-manifest-broken": {
    shows: tampered("invalid manifest.json"),
    bundle: (dir) => writeFileSync(join(dir, "manifest.json"), "{not-json"),
  },
  "bundle-no-sums": { shows: tampered("missing SHA256SUMS"), bundle: (dir) => rmSync(join(dir, "SHA256SUMS")) },
  "bundle-sums-edited": {
    shows: tampered(`SHA256SUMS does not match manifest.files; bundleHash mismatch (manifest ${H}, SHA256SUMS ${H})`),
    bundle: (dir) => appendFileSync(join(dir, "SHA256SUMS"), `${"0".repeat(64)}  extra.js\n`),
  },
  "bundle-hash-edited": {
    shows: tampered(`bundleHash mismatch (manifest ${H}, SHA256SUMS ${H})`),
    bundle: manifest((m) => {
      m.bundleHash = "0".repeat(64);
    }),
  },
  "bundle-file-edited": {
    shows: tampered(`local bundle file GatePagesSw.js changed (${H} != ${H})`),
    bundle: (dir) => appendFileSync(join(dir, "GatePagesSw.js"), " "),
  },
  "bundle-file-gone": { shows: tampered("missing bundle file Firewall.json"), bundle: (dir) => rmSync(join(dir, "Firewall.json")) },
  "bundle-unit-hash": {
    shows: tampered("manifest unit GatePages hash disagrees with manifest.files[GatePages.js]"),
    bundle: manifest((m) => {
      unit(m, "GatePages")!.sha256 = "f".repeat(64);
    }),
  },
  // A manifest that names another file of the machine as the private agent's configuration: the audit reads none.
  "bundle-conf-path": {
    shows: (f) => (f == "alb-priv" ? [BUNDLE, "intact", "manifest unit PrivateAgentNginx names unexpected EC2 path /etc/shadow"] : null),
    bundle: manifest((m) => {
      const conf = unit(m, "PrivateAgentNginx");
      if (conf) conf.name = "/etc/shadow";
    }),
  },
} satisfies Record<string, Edit>;

/** AWS's other writing of the same rules: an empty map where a sign-in has no extra parameters. */
export function writtenOtherwise(i: Infra) {
  for (const rule of rules(i, "HttpsListener"))
    for (const a of rule.Actions) if (a.Type == "authenticate-oidc") a.AuthenticateOidcConfig.AuthenticationRequestExtraParams = {};
}
