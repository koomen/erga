// The AWS host of bun erga (deploy/hosts/aws/): the stacks' templates, the instance's entry from the answers, the first rows'
// SQL. No AWS here: the templates are pure. (The flow's AWS lane: tests/unit/deploy/own.test.ts.)
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Aws } from "../../../deploy/hosts/aws/cli";
import { liveOnAws } from "../../../deploy/hosts/aws/deploy";
import { deployScript, factsScript, healthScript, provisionScript, putObject, sqlScript } from "../../../deploy/hosts/aws/machine";
import { ADMIN_SQL, adminIn, awsEntry, discoverOidc } from "../../../deploy/hosts/aws/setup";
import { changeSetKind } from "../../../deploy/hosts/aws/stack";
import { type AwsShape, certificatesTemplate, NAT_USER_DATA, paramPath, stackTemplate } from "../../../deploy/hosts/aws/template";
import { NO_ORIGIN } from "../../../deploy/hosts/aws/template-pages";
import { instanceReader } from "../../../deploy/cli/running";
import { liveParam } from "../../../deploy/hosts/aws/deployer/aws";
import { signInOf } from "../../../deploy/own/facts";
import { noAnswers, pagesProblem, varsOf } from "../../../deploy/own/plan";

const openDomains = { app: "erga.example.com", appZone: "Z1", pages: "pages.example", pagesZone: "Z2" };
const shape: AwsShape = {
  stack: "erga",
  egress: { kind: "nat-instance" },
  domains: openDomains,
  edge: { kind: "cloudfront", prefixList: "pl-82a045eb", pagesFunction: "P()", pagesSwFunction: "S()" },
};
const resources = (s: AwsShape) => stackTemplate(s).Resources as Record<string, { Type: string; Properties: Record<string, any> }>;

test("the machine is private: CloudFront's prefix list is its only way in, and it has no public address", () => {
  const r = resources(shape);
  expect(r.Firewall.Properties.SecurityGroupIngress).toEqual([
    { IpProtocol: "tcp", FromPort: 8080, ToPort: 8080, SourcePrefixListId: "pl-82a045eb", Description: "CloudFront" },
  ]);
  expect(r.Machine.Properties.SubnetId).toEqual({ Ref: "PrivateSubnet" });
  expect(r.Machine.Properties.NetworkInterfaces).toBeUndefined();
  expect(r.Machine.Properties.MetadataOptions.HttpTokens).toBe("required");
  // AppDistribution reaches the machine as a VPC origin and sets X-Forwarded-Host; PagesDistribution is origin-less via GatePages.
  const appCfg = r.AppDistribution.Properties.DistributionConfig;
  expect(appCfg.Origins[0].VpcOriginConfig).toMatchObject({ VpcOriginId: { "Fn::GetAtt": ["Origin", "Id"] } });
  expect(appCfg.DefaultCacheBehavior.FunctionAssociations[0].EventType).toBe("viewer-request");
  expect(r.Forwarded.Properties.FunctionCode).toContain('r.headers["x-forwarded-host"] = { value: r.headers.host.value }');
  // (CloudFront refuses a function that writes the scheme, with a 502 for each request: the server needs no header for it.)
  expect(r.Forwarded.Properties.FunctionCode).not.toContain("x-forwarded-proto");
  expect(r.PagesDistribution.Properties.DistributionConfig.Origins[0].DomainName).toBe(NO_ORIGIN);
  expect(r.GatePages.Properties.FunctionCode).toBe("P()");
  expect(r.GatePagesSw.Properties.FunctionCode).toBe("S()");
  // The cache key has the host: each document's pages origin has its own files at the same paths.
  expect(r.CachePolicy.Properties.CachePolicyConfig.ParametersInCacheKeyAndForwardedToOrigin.HeadersConfig.Headers).toEqual(["Host"]);
  // The bucket outlives the stack: the documents are in it.
  expect((stackTemplate(shape).Resources as any).Bucket.DeletionPolicy).toBe("Retain");
});

test("the way out: a NAT machine, a NAT gateway, or the user's VPC with no network of ours", () => {
  expect(resources(shape).Nat.Type).toBe("AWS::EC2::Instance");
  expect(resources(shape).PrivateDefault.Properties.InstanceId).toEqual({ Ref: "Nat" });
  const gw = resources({ ...shape, egress: { kind: "nat-gateway" } });
  expect(gw.Nat.Type).toBe("AWS::EC2::NatGateway");
  const own = resources({ ...shape, egress: { kind: "vpc", vpcId: "vpc-1", subnetId: "subnet-2" } });
  expect(own.Vpc).toBeUndefined();
  expect(own.Nat).toBeUndefined();
  expect(own.Machine.Properties.SubnetId).toBe("subnet-2");
  expect(own.Firewall.Properties.VpcId).toBe("vpc-1");
});

test("with domains: the certificates in us-east-1's stack, the names in Route 53, a wildcard for the pages", () => {
  const domains = { app: "erga.example.com", appZone: "Z1", pages: "pages.example", pagesZone: "Z2" };
  const r = resources({ ...shape, domains });
  expect(r.PagesDistribution.Properties.DistributionConfig.Aliases).toEqual(["*.pages.example"]);
  expect(r.AppDistribution.Properties.DistributionConfig.ViewerCertificate.AcmCertificateArn).toEqual({ Ref: "AppCertificate" });
  expect(r.AppRecordA.Properties).toMatchObject({ HostedZoneId: "Z1", Name: "erga.example.com", Type: "A" });
  expect(r.PagesRecordAAAA.Properties).toMatchObject({ HostedZoneId: "Z2", Name: "*.pages.example", Type: "AAAA" });
  const certs = certificatesTemplate("erga", domains).Resources as Record<string, { Properties: Record<string, unknown> }>;
  expect(certs.PagesCertificate.Properties).toMatchObject({ DomainName: "*.pages.example", ValidationMethod: "DNS" });
});

const aws = {
  ...noAnswers("erga.example.com"),
  where: "aws" as const,
  profile: "work",
  region: "eu-west-1",
};

test("on AWS the entry comes from the stack's outputs, and the pages need a domain that fits the edge", () => {
  const entry = awsEntry(
    { ...aws, pages: "example-pages.com" },
    "123456789012",
    { AppHost: "erga.example.com", Bucket: "b", Machine: "i-1" },
    "Iv1.ada"
  );
  expect(entry).toMatchObject({
    host: "erga.example.com",
    profile: "work",
    aws: {
      account: "123456789012",
      region: "eu-west-1",
      stack: "erga-example-com",
      bucket: "b",
      machine: "i-1",
      app: "erga.example.com",
      pages: { kind: "domain", domain: "example-pages.com" },
    },
  });
  expect(entry.vars).toMatchObject({ GITHUB_CLIENT_ID: "Iv1.ada" });
  // The CLI's default profile is no profile of the entry.
  expect("profile" in awsEntry({ ...aws, profile: "default" }, "1", {}, undefined)).toBe(false);
  // Every deployment requires a separate registrable domain for documents' pages (child, sibling, parent, and shared rejected).
  const zones = ["example.com", "example-pages.com"];
  expect(pagesProblem({ ...aws, pages: "example-pages.com" }, zones)).toBeNull();
  expect(pagesProblem({ ...aws, pages: "pages.erga.example.com" }, zones)).toContain("whole zone");
  expect(pagesProblem({ ...aws, pages: "example.com" }, zones)).toContain("separate registrable domain");
  expect(pagesProblem({ ...aws, signIn: "sso", pages: "example-pages.com" }, zones)).toBeNull();
  expect(pagesProblem({ ...aws, signIn: "sso", pages: "aws.example-pages.com" }, zones)).toBeNull();
  expect(pagesProblem({ ...aws, signIn: "sso", pages: "pages.erga.example.com" }, zones)).toContain("separate registrable domain");
  expect(pagesProblem({ ...aws, signIn: "sso", pages: "example.com" }, zones)).toContain("separate registrable domain");
  expect(pagesProblem({ ...aws, signIn: "sso", pages: "pages.other.org" }, zones)).toContain("Route 53");
});

// ------------------------------------------------------------------ OIDC discovery and deployed sign-in checks

const oidc = {
  issuer: "https://idp.example.com/pool",
  authorize: "https://sign-in.example.com/oauth2/authorize",
  token: "https://sign-in.example.com/oauth2/token",
  clientId: "client-1",
};
const viaSso = {
  ...aws,
  host: "erga.example.com",
  region: "us-west-2",
  pages: "example-pages.com",
  signIn: "sso" as const,
  issuer: "https://idp.example.com/pool",
  client: "client-1",
};

test("the sign-in's endpoints come from its issuer; setup's check of the sign-in reads the deployed settings, not the server", async () => {
  const document = {
    issuer: oidc.issuer,
    authorization_endpoint: oidc.authorize,
    token_endpoint: oidc.token,
  };
  const issuer = (d: unknown) =>
    (async (url: string) =>
      url == `${oidc.issuer}/.well-known/openid-configuration`
        ? Response.json(d)
        : new Response("", { status: 404 })) as unknown as typeof fetch;
  const { clientId: _, ...endpoints } = oidc;
  expect(await discoverOidc(oidc.issuer, issuer(document))).toEqual(endpoints);
  await expect(discoverOidc(oidc.issuer, issuer({ ...document, issuer: "https://other.example.com" }))).rejects.toThrow("another issuer");
  await expect(discoverOidc(oidc.issuer, issuer({ ...document, token_endpoint: "http://sign-in.example.com/token" }))).rejects.toThrow(
    "https token_endpoint"
  );
  await expect(discoverOidc("https://none.example.com", issuer(document))).rejects.toThrow("didn't answer");
  // The issuer's own sign-out (end_session_endpoint), where its document names one over https: else none.
  const end = "https://sign-in.example.com/logout";
  expect(await discoverOidc(oidc.issuer, issuer({ ...document, end_session_endpoint: end }))).toEqual({ ...endpoints, end });
  for (const bad of ["http://sign-in.example.com/logout", "", 7])
    expect(await discoverOidc(oidc.issuer, issuer({ ...document, end_session_endpoint: bad }))).toEqual(endpoints);

  // AWS SSO runs behind ALB: once AlbArn is known, varsOf writes SSO + EXTERNAL_AGENTS=off and signInOf verifies it.
  const albArn = "arn:aws:elasticloadbalancing:us-west-2:123456789012:loadbalancer/app/erga/0123456789abcdef";
  const deployed = varsOf(viaSso, undefined, endpoints, albArn);
  expect(Object.keys(deployed)).toEqual(["GITHUB_CLIENT_ID", "SSO", "EXTERNAL_AGENTS", "SERVER_DEFAULTS"]);
  expect(signInOf(viaSso, undefined, deployed, endpoints, albArn)).toBe("ok");
  // An instance whose entry names a GitHub app (one from before the setup page): its client id.
  const github = { ...aws, pages: "example-pages.com" };
  expect(signInOf(github, "Iv1.ada", { GITHUB_CLIENT_ID: "Iv1.ada" })).toBe("ok");
  expect(signInOf(github, "Iv1.ada", { GITHUB_CLIENT_ID: "Iv1.other" })).toEqual({
    bad: "it signs in with the app Iv1.other, not yours (Iv1.ada): deploy again",
  });
});

test("the plan of a new stack can run again: the stack that waits for its first change set is still new", () => {
  expect(changeSetKind("erga", "us-west-2", null)).toBe("CREATE");
  // `setup <host> stack` shows the plan, and leaves this status; `stack --yes` plans again, then applies.
  expect(changeSetKind("erga", "us-west-2", "REVIEW_IN_PROGRESS")).toBe("CREATE");
  expect(changeSetKind("erga", "us-west-2", "UPDATE_COMPLETE")).toBe("UPDATE");
  expect(() => changeSetKind("erga", "us-west-2", "UPDATE_IN_PROGRESS")).toThrow("busy");
  expect(() => changeSetKind("erga", "us-west-2", "ROLLBACK_COMPLETE")).toThrow("delete the stack");
});

test("an upload to the bucket is one request: the key lets the admins encrypt, and a file in parts needs kms:Decrypt", async () => {
  const calls: string[][] = [];
  await putObject((async (...args: string[]) => void calls.push(args)) as Aws, "bucket", "releases/v1.tgz", "/tmp/v1.tgz");
  expect(calls).toEqual([["s3api", "put-object", "--bucket", "bucket", "--key", "releases/v1.tgz", "--body", "/tmp/v1.tgz"]]);
  const statements: { Sid: string; Action: string[] }[] = (stackTemplate(shape).Resources as any).Key.Properties.KeyPolicy.Statement;
  expect(statements.filter((s) => s.Sid.includes("admins")).flatMap((s) => s.Action)).not.toContain("kms:Decrypt");
});

test("the NAT machine has room for dnf, its script runs at each start, and adds its rule one time", () => {
  // On a t4g.nano the kernel stopped dnf, also with the swap file: the default is a t4g.micro.
  expect((stackTemplate(shape).Parameters as any).NatType.Default).toBe("t4g.micro");
  expect((stackTemplate(shape).Resources as any).Nat.Properties.UserData).toEqual({ "Fn::Base64": NAT_USER_DATA });
  expect(NAT_USER_DATA).toContain("- [scripts-user, always]");
  const script = NAT_USER_DATA.slice(NAT_USER_DATA.indexOf("#!/bin/bash"), NAT_USER_DATA.indexOf("--//--"));
  expect(script.indexOf("swapon /swap")).toBeLessThan(script.indexOf("dnf install"));
  expect(script).toContain("iptables -t nat -C $rule 2> /dev/null || iptables -t nat -A $rule");
  // The script is good bash.
  expect(Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(script) }).exitCode).toBe(0);
});

test("the machine reads its secrets by the path its role allows; the first release loads the Worker before the migrations", () => {
  const script = deployScript({ bucket: "bucket", region: "us-west-2", stack: "erga", version: "v1" });
  // The first release: celld's node has no lease before it has a deployment, and the migrations need that node.
  const at = script.indexOf('if [ -s "$live/nodes.txt" ]; then');
  expect(script).toContain("aws s3 ls s3://bucket/fleet/nodes/");
  const [later, first] = script.slice(at, script.indexOf("\nfi\n", at)).split("\nelse\n");
  expect(later.indexOf("\n  migrate")).toBeLessThan(later.indexOf("\n  load"));
  expect(first.indexOf("  load")).toBeLessThan(first.indexOf("\n  migrate"));
  expect([later.indexOf("\n  migrate"), first.indexOf("  load")].every((i) => i >= 0)).toBe(true);
  expect(script).toContain("aws ssm get-parameters-by-path --path /erga/erga --with-decryption");
  expect(JSON.stringify((stackTemplate(shape).Resources as any).Role)).toContain(':parameter/erga/erga"');
});

test("celld has a listener of its own on the loopback, and the machine's setup fails when celld doesn't listen", () => {
  const script = provisionScript({ bucket: "bucket", region: "us-west-2" });
  expect(script).toContain("CELLD_ADDR=0.0.0.0:8080");
  expect(script).toContain("Environment=CELLD_INTERNAL_ADDR=127.0.0.1:");
  expect(script).toContain(`listens || { echo "celld doesn't start:`);
});

test("a deploy again of the same release runs this deploy's settings, not those of the release the machine ran before", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-machine-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The machine's commands, faked: the bucket gives release.tgz, celld keeps the settings it loaded.
  const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  tool(
    "aws",
    `case "$1 $2" in
  "s3 cp") if [ "$4" = - ]; then cat "$FAKE/release.tgz"; else cat "$FAKE/release.tgz" > "$4"; fi ;;
  "s3 ls") echo node ;;
  "ssm get-parameters-by-path") echo '{"Parameters":[{"Name":"/erga/erga/SESSION_SECRET","Value":"s"}]}' ;;
esac`
  );
  tool("celld", `[ "$1" = deploy ] && cp wrangler.json "$FAKE/loaded.json"; true`);
  // The release answers its own health check on the loopback: healthy, as release v1, with the name of the load that celld got.
  tool(
    "curl",
    `python3 -c 'import json, os
upload = json.load(open(os.environ["FAKE"] + "/loaded.json"))["vars"]["ERGA_UPLOAD"]
print(json.dumps({"ok": True, "version": "v1", "upload": upload, "checks": {}}))'`
  );
  // (macOS's sed needs a suffix after -i.)
  tool(
    "sed",
    `if [ "$1" = -i ] && [ "$(uname)" = Darwin ]; then shift; exec ${Bun.which("sed")} -i '' "$@"; fi; exec ${Bun.which("sed")} "$@"`
  );
  const scriptOf = () =>
    deployScript({ bucket: "bucket", region: "us-west-2", stack: "erga", version: "v1" }).replaceAll("/var/lib/erga", join(dir, "state"));
  const run = (setting: string, script: string, more: Record<string, string> = {}) => {
    const release = join(dir, "release");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "wrangler.json"), JSON.stringify({ vars: { A_SETTING: setting } }));
    Bun.spawnSync(["tar", "-czf", join(dir, "release.tgz"), "-C", release, "."]);
    rmSync(join(dir, "loaded.json"), { force: true });
    return Bun.spawnSync(["bash", "-c", script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: dir, ...more },
    });
  };
  const deploy = (setting: string, script = scriptOf(), more: Record<string, string> = {}) => {
    const r = run(setting, script, more);
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
    // Each load has a name of its own, which the health check wants (tests/unit/deploy/aws-deployer.test.ts): the rest is the release's.
    const { ERGA_UPLOAD, ...vars } = JSON.parse(readFileSync(join(dir, "loaded.json"), "utf8")).vars;
    expect(ERGA_UPLOAD).toMatch(/^[0-9a-f]{32}$/);
    return vars;
  };
  try {
    expect(deploy("old")).toEqual({ A_SETTING: "old", SESSION_SECRET: "s" });
    expect(deploy("new")).toEqual({ A_SETTING: "new", SESSION_SECRET: "s" });
    expect(scriptOf()).toContain("health() { curl -sS -m 10 localhost:8080/api/health 2>/dev/null; }");
    expect(healthScript()).toBe("curl -sS -m 10 localhost:8080/api/health 2>/dev/null || true");
    // A stray GATE_KEY in the machine's environment is not loaded into the release.
    expect(deploy("new", scriptOf(), { GATE_KEY: "stray" })).toEqual({ A_SETTING: "new", SESSION_SECRET: "s" });
    expect(readFileSync(join(dir, "state", "deployed"), "utf8")).toBe("v1\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what an instance on AWS runs, and its health: the parameter that each deploy and rollback writes, and the machine's own check", async () => {
  // Not in the stack's folder: the machine loads every parameter of that folder into the Worker's settings.
  expect(liveParam("erga")).toBe("/erga-live/erga");
  expect(liveParam("erga").startsWith(paramPath("erga"))).toBe(false);
  const calls: string[] = [];
  let live: string | null = null;
  // What the server answers the machine on the loopback (GET /api/health), or nothing.
  let report = JSON.stringify({ ok: true, version: "abc123def456", checks: { db: { ok: true } } });
  const fake: Aws = async (...args) => {
    calls.push(args.slice(0, 2).join(" "));
    const op = args[1];
    if (op == "send-command") {
      // The machine's command is the health check, and nothing else.
      expect(JSON.parse(args[args.indexOf("--parameters") + 1]).commands).toEqual([healthScript()]);
      return { Command: { CommandId: "c-1" } } as never;
    }
    if (op == "get-command-invocation") return { Status: "Success", StandardOutputContent: report, StandardErrorContent: "" } as never;
    if (op != "get-parameter") throw new Error(`aws ${args.slice(0, 2).join(" ")} failed: not faked`);
    expect(args.slice(2)).toEqual(["--name", "/erga-live/erga-example-com"]);
    if (!live)
      throw new Error("aws ssm get-parameter failed: An error occurred (ParameterNotFound) when calling the GetParameter operation: ");
    return { Parameter: { Value: live } } as never;
  };
  expect(await liveOnAws(fake, "erga-example-com")).toBeNull();
  const entry = awsEntry(
    { ...aws, pages: "example-pages.com" },
    "123456789012",
    { AppHost: "erga.example.com", Bucket: "b", Machine: "i-1" },
    "Iv1.ada"
  );
  expect(entry.aws.stack).toBe("erga-example-com");
  const places: string[] = [];
  const ask = instanceReader({ aws: (where) => (places.push(`${where.profile} in ${where.region}`), fake) });
  // Before the first deploy with this code: no record, and the answer says what makes one.
  expect(await ask(entry)).toEqual({ version: null, error: "no release on record yet: bun erga deploy erga.example.com", healthy: true });
  live = "abc123def456";
  expect(await ask(entry)).toEqual({ version: "abc123def456", healthy: true });
  expect(places.at(-1)).toBe("work in eu-west-1");
  // Only AWS's API was asked: the parameter, and one command on the machine.
  expect([...new Set(calls)].sort()).toEqual(["ssm get-command-invocation", "ssm get-parameter", "ssm send-command"]);
  // The server's own report says a check fails; it runs another release; it gives no report.
  report = JSON.stringify({ ok: false, version: "abc123def456", checks: { documents: { ok: false, error: "no host" } } });
  expect(await ask(entry)).toEqual({ version: "abc123def456", healthy: false, health: "documents: no host" });
  report = JSON.stringify({ ok: true, version: "000000000000", checks: {} });
  expect(await ask(entry)).toEqual({ version: "abc123def456", healthy: false, health: "it runs 000000000000" });
  report = "";
  expect(await ask(entry)).toEqual({ version: "abc123def456", healthy: null, health: "the machine's server gave no health report" });
  // An AWS error is the answer's error.
  const broken = instanceReader({ aws: () => async () => Promise.reject(new Error("aws ssm get-parameter failed: ExpiredToken")) });
  expect((await broken(entry)).error).toBe("aws ssm get-parameter failed: ExpiredToken");
  // With expectVersion (watchRelease polling), SSM health checks are skipped while liveParam is still on an older release.
  calls.length = 0;
  report = JSON.stringify({ ok: true, version: "def456abc123", checks: { db: { ok: true } } });
  const polling = instanceReader({ aws: () => fake, expectVersion: "def456abc1230000000000000000000000000000" });
  expect(await polling(entry)).toEqual({ version: "abc123def456", healthy: null });
  expect(calls).toEqual(["ssm get-parameter"]);
  live = "def456abc123";
  expect(await polling(entry)).toEqual({ version: "def456abc123", healthy: true });
  expect(calls).toContain("ssm send-command");
});

test("on the machine: a release's deploy facts for bun erga register, and setup's look for an admin in the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-machine-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  // The bucket gives the release that the machine's list names last; celld prints its command's rows as a table.
  tool("aws", `[ "$1 $2" = "s3 cp" ] && { echo "$3" > "$FAKE/asked"; cat "$FAKE/release.tgz"; }`);
  tool("celld", `echo "$@" > "$FAKE/celld"; printf '| who |\\n| admin:ada@example.com |\\n'`);
  const facts = { aws: { stack: "erga" }, vars: { A_SETTING: "p" } };
  const release = join(dir, "release");
  mkdirSync(release);
  writeFileSync(join(release, "wrangler.json"), JSON.stringify({ vars: { ERGA_DEPLOY: JSON.stringify(facts), SESSION_SECRET: "never" } }));
  Bun.spawnSync(["tar", "-czf", join(dir, "release.tgz"), "-C", release, "."]);
  mkdirSync(join(dir, "state"));
  writeFileSync(join(dir, "state", "deployed"), "v0\nv1\n");
  const run = (script: string) => {
    const r = Bun.spawnSync(["bash", "-c", script.replaceAll("/var/lib/erga", join(dir, "state"))], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: dir },
    });
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
    return r.stdout.toString();
  };
  try {
    // The facts: one line of JSON, the release's ERGA_DEPLOY and nothing else of its settings.
    expect(JSON.parse(run(factsScript({ bucket: "bucket", region: "us-west-2", version: "v1" })))).toEqual(facts);
    expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe("s3://bucket/releases/v1.tgz");
    // The admin: the statement reaches celld whole, in the release that runs (the list's last), and its mark is read.
    const out = run(sqlScript({ bucket: "bucket", region: "us-west-2", sql: ADMIN_SQL }));
    expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe("s3://bucket/releases/v1.tgz");
    expect(readFileSync(join(dir, "celld"), "utf8").trim()).toBe(`d1 execute erga . --bucket s3://bucket/fleet --command ${ADMIN_SQL}`);
    expect(adminIn(out)).toBe("ada@example.com");
    // Once healthy.tgz is on disk, sqlScript and matching-version factsScript extract wrangler.json locally with zero S3 downloads.
    rmSync(join(dir, "asked"), { force: true });
    writeFileSync(join(dir, "state", "healthy.tgz"), readFileSync(join(dir, "release.tgz")));
    expect(adminIn(run(sqlScript({ bucket: "bucket", region: "us-west-2", sql: ADMIN_SQL })))).toBe("ada@example.com");
    expect(readFileSync(join(dir, "celld"), "utf8").trim()).toBe(`d1 execute erga . --bucket s3://bucket/fleet --command ${ADMIN_SQL}`);
    expect(JSON.parse(run(factsScript({ bucket: "bucket", region: "us-west-2", version: "v1" })))).toEqual(facts);
    expect(() => readFileSync(join(dir, "asked"))).toThrow();
    // Asking factsScript for a different version falls back to S3.
    expect(JSON.parse(run(factsScript({ bucket: "bucket", region: "us-west-2", version: "v0" })))).toEqual(facts);
    expect(readFileSync(join(dir, "asked"), "utf8").trim()).toBe("s3://bucket/releases/v0.tgz");
    // Once plain wrangler.json is cached beside healthy.tgz, sqlScript and matching-version factsScript read it directly (no tar or S3).
    rmSync(join(dir, "asked"), { force: true });
    rmSync(join(dir, "state", "healthy.tgz"), { force: true });
    writeFileSync(join(dir, "state", "wrangler.json"), readFileSync(join(release, "wrangler.json")));
    expect(adminIn(run(sqlScript({ bucket: "bucket", region: "us-west-2", sql: ADMIN_SQL })))).toBe("ada@example.com");
    expect(JSON.parse(run(factsScript({ bucket: "bucket", region: "us-west-2", version: "v1" })))).toEqual(facts);
    expect(() => readFileSync(join(dir, "asked"))).toThrow();
    // No admin: no row. celld's echo of the statement is not a row.
    expect(adminIn("| who |\n")).toBeNull();
    expect(adminIn(`Executing: ${ADMIN_SQL}`)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
