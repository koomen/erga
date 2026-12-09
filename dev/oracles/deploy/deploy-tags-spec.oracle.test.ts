// Erga Oracles for Large Assets, Semver Tags, Commit Feeds & Instance Spec:
//   - deploy/deployer/large.ts
//   - deploy/deployer/tags.ts
//   - deploy/deployer/spec.ts

import { Arbitrary, Effect, Schema } from "effect";
import { blobKey, largeHash, megabytes, STATIC_MAX } from "../../../deploy/deployer/large.ts";
import { decodeSpec, type Spec } from "../../../deploy/deployer/spec.ts";
import {
  autoModeOf,
  compareSemver,
  isAutoMode,
  parseCommitsFeed,
  parseRefs,
  pickAutoTarget,
  SEMVER,
  tagBySha,
} from "../../../deploy/deployer/tags.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";

const LargeTagsSpecSchema = Schema.Struct({
  shaHex: Schema.Literals(["a".repeat(64), "0123456789abcdef".repeat(4)]),
  largePathKind: Schema.Literals(["leading-slash", "no-slash", "dotdot-name", "dot-name", "upper-hex", "nested", "non-shared"]),
  sizeBytes: Schema.Literals([0, 1_500_000, STATIC_MAX, 28_400_000]),
  semverA: Schema.Literals(["v0.0.1", "v1.2.3", "v1.10.0", "v2.0.0", "v999999999999999999999.0.1", "v999999999999999999999.0.2"]),
  semverB: Schema.Literals(["v0.0.1", "v1.2.3", "v1.10.0", "v2.0.0", "v999999999999999999999.0.1", "v999999999999999999999.0.2"]),
  peeledFirst: Schema.Boolean,
  autoFlag: Schema.NullOr(Schema.Literals([0, 1, false, true])),
  autoModeCol: Schema.NullOr(Schema.Literals(["releases", "commits", "weird"])),
  feedKind: Schema.Literals(["normal", "entities", "huge-codepoint", "proto-entity", "bad-date", "missing-updated", "bad-sha"]),
  specCase: Schema.Literals([
    "valid-cf-domain",
    "valid-cf-workersdev",
    "bad-cf-shared-pages",
    "valid-aws-domain",
    "bad-aws-gate",
    "bad-cf-no-subdomain",
    "bad-overlap-secret",
    "bad-erga-prefix",
    "bad-pages-prefix",
    "bad-branch-dotdot",
    "bad-excess-prop",
    "bad-dup-domain",
    "bad-dup-secret",
  ]),
});
type LargeTagsSpec = typeof LargeTagsSpecSchema.Type;

function cmpBigSemver(a: string, b: string): number {
  const ma = SEMVER.exec(a);
  const mb = SEMVER.exec(b);
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const da = BigInt(ma[i]!);
    const db = BigInt(mb[i]!);
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

defineOracle({
  id: "deploy-large-tags-spec",
  owns: ["deploy/deployer/large.ts", "deploy/deployer/tags.ts", "deploy/deployer/spec.ts"],
  law: {
    id: "large-tags-spec-contracts",
    statement:
      "largeHash rejects traversal names; compareSemver is an exact total order even for huge integers; parseRefs peels annotated tags; parseCommitsFeed survives out-of-range numeric and Object.prototype entities; decodeSpec enforces all structural and security invariants.",
    authority: "deploy/deployer/large.ts, deploy/deployer/tags.ts, deploy/deployer/spec.ts",
  },
  arbitrary: Arbitrary.schema(LargeTagsSpecSchema),
  histories: {
    fixedSeeds: [555, 666],
    runs: 35,
    fixed: [
      {
        name: "adversarial-huge-codepoint-and-dotdot",
        enters: ["large:rejected", "feed:ok", "spec:valid"],
        history: {
          shaHex: "a".repeat(64),
          largePathKind: "dotdot-name",
          sizeBytes: STATIC_MAX,
          semverA: "v999999999999999999999.0.2",
          semverB: "v999999999999999999999.0.1",
          peeledFirst: true,
          autoFlag: 1,
          autoModeCol: "releases",
          feedKind: "huge-codepoint",
          specCase: "valid-cf-domain",
        },
      },
      {
        name: "adversarial-proto-entity-and-dot-name",
        enters: ["large:rejected", "feed:ok", "spec:rejected"],
        history: {
          shaHex: "a".repeat(64),
          largePathKind: "dot-name",
          sizeBytes: 28_400_000,
          semverA: "v1.10.0",
          semverB: "v1.2.3",
          peeledFirst: false,
          autoFlag: 0,
          autoModeCol: "releases",
          feedKind: "proto-entity",
          specCase: "bad-overlap-secret",
        },
      },
      {
        name: "valid-large-and-aws-domain-spec",
        enters: ["large:matched", "feed:null", "spec:valid"],
        history: {
          shaHex: "0123456789abcdef".repeat(4),
          largePathKind: "leading-slash",
          sizeBytes: 1_500_000,
          semverA: "v2.0.0",
          semverB: "v1.10.0",
          peeledFirst: false,
          autoFlag: true,
          autoModeCol: "commits",
          feedKind: "bad-date",
          specCase: "valid-aws-domain",
        },
      },
      {
        name: "entities-max-codepoint-and-missing-updated",
        enters: ["large:matched", "feed:ok", "spec:rejected"],
        history: {
          shaHex: "a".repeat(64),
          largePathKind: "no-slash",
          sizeBytes: 0,
          semverA: "v0.0.1",
          semverB: "v2.0.0",
          peeledFirst: true,
          autoFlag: 1,
          autoModeCol: "commits",
          feedKind: "entities",
          specCase: "bad-cf-shared-pages",
        },
      },
    ],
  },
  states: ["large:matched", "large:rejected", "feed:ok", "feed:null", "spec:valid", "spec:rejected"],
  model: (h) => ({
    largeMatches: h.largePathKind === "leading-slash" || h.largePathKind === "no-slash",
    semverSign: cmpBigSemver(h.semverA, h.semverB),
    autoMode: !h.autoFlag ? "off" : h.autoModeCol === "releases" ? "releases" : "commits",
    feedValid: h.feedKind !== "bad-date" && h.feedKind !== "missing-updated" && h.feedKind !== "bad-sha",
    specValid: h.specCase.startsWith("valid-"),
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const pathByKind: Record<LargeTagsSpec["largePathKind"], string> = {
          "leading-slash": `/_erga/shared/${h.shaHex}/compiler.wasm`,
          "no-slash": `_erga/shared/${h.shaHex}/compiler.wasm`,
          "dotdot-name": `/_erga/shared/${h.shaHex}/..`,
          "dot-name": `/_erga/shared/${h.shaHex}/.`,
          "upper-hex": `/_erga/shared/${h.shaHex.toUpperCase()}/compiler.wasm`,
          nested: `/_erga/shared/${h.shaHex}/sub/compiler.wasm`,
          "non-shared": `/_erga/other/${h.shaHex}/compiler.wasm`,
        };
        const lh = largeHash(pathByKind[h.largePathKind]);
        observe("reach", lh ? "large:matched" : "large:rejected");
        observe("large", { hash: lh, key: blobKey(h.shaHex), mb: megabytes(h.sizeBytes), staticMax: STATIC_MAX });

        const cmpAB = Math.sign(compareSemver(h.semverA, h.semverB));
        const cmpBA = Math.sign(compareSemver(h.semverB, h.semverA));
        const cmpAA = compareSemver(h.semverA, h.semverA);
        const cmpInvalid = compareSemver("not-semver", h.semverA);

        const tagObjSha = "1".repeat(40);
        const peeledSha = "2".repeat(40);
        const headSha = "3".repeat(40);
        const lines = h.peeledFirst
          ? [
              "001e# service=git-upload-pack",
              `003f${headSha} refs/heads/main\0multi_ack`,
              `${peeledSha}\trefs/tags/v1.10.0^{}`,
              `${tagObjSha}\trefs/tags/v1.10.0`,
              `${peeledSha} refs/tags/v1.2.3`,
              `${headSha} refs/tags/v1.0.0-rc.1`,
              `${headSha} refs/other/v9.9.9`,
            ]
          : [
              "001e# service=git-upload-pack",
              `003f${headSha} refs/heads/main\0multi_ack`,
              `${tagObjSha}\trefs/tags/v1.10.0`,
              `${peeledSha}\trefs/tags/v1.10.0^{}`,
              `${peeledSha} refs/tags/v1.2.3`,
              `${headSha} refs/tags/v1.0.0-rc.1`,
              `${headSha} refs/other/v9.9.9`,
            ];
        const parsedRefs = parseRefs(lines.join("\r\n"), "main");
        const bySha = tagBySha(parsedRefs.tags);
        const mode = autoModeOf(h.autoFlag, h.autoModeCol);
        const pickOff = pickAutoTarget("off", headSha, "released", null);
        const pickRelNone = pickAutoTarget("releases", headSha, "released", null);
        const pickRelSome = pickAutoTarget("releases", headSha, "none", { tag: "v1.10.0", sha: peeledSha, release: "released" });
        const pickCommits = pickAutoTarget("commits", headSha, "released", null);

        const feedXml =
          h.feedKind === "normal"
            ? `<feed><entry><id>tag:github.com,2008:Grit::Commit/${headSha}</id><title>  Fix   stuff  </title><updated>2026-12-01T00:00:00Z</updated></entry></feed>`
            : h.feedKind === "entities"
              ? `<feed><entry><id>Commit/${headSha}</id><title>&lt;a&gt; &amp; &#65; &#x42; &#x10ffff; &apos;x&apos; &quot;y&quot;</title><updated>2026-12-01T00:00:00Z</updated></entry></feed>`
              : h.feedKind === "huge-codepoint"
                ? `<feed><entry><id>Commit/${headSha}</id><title>bad &#99999999; &#x110000; &#0; ok</title><updated>2026-12-01T00:00:00Z</updated></entry></feed>`
                : h.feedKind === "proto-entity"
                  ? `<feed><entry><id>Commit/${headSha}</id><title>&constructor; &toString; &amp;</title><updated>2026-12-01T00:00:00Z</updated></entry></feed>`
                  : h.feedKind === "bad-date"
                    ? `<feed><entry><id>Commit/${headSha}</id><title>x</title><updated>not-a-date</updated></entry></feed>`
                    : h.feedKind === "missing-updated"
                      ? `<feed><entry><id>Commit/${headSha}</id><title>x</title></entry></feed>`
                      : `<feed><entry><id>Commit/short</id><title>x</title><updated>2026-12-01T00:00:00Z</updated></entry></feed>`;

        let feedResult: { threw: boolean; value: ReturnType<typeof parseCommitsFeed> };
        try {
          feedResult = { threw: false, value: parseCommitsFeed(feedXml) };
        } catch {
          feedResult = { threw: true, value: null };
        }
        observe("reach", !feedResult.threw && feedResult.value !== null ? "feed:ok" : "feed:null");

        observe("tags", {
          cmpAB,
          cmpBA,
          cmpAA,
          cmpInvalid,
          head: parsedRefs.head,
          tags: parsedRefs.tags,
          newestForPeeled: bySha.get(peeledSha) ?? null,
          mode,
          isAutoModeValid: isAutoMode(mode) && !isAutoMode("other"),
          pickOff,
          pickRelNone,
          pickRelSome,
          pickCommits,
          feedResult,
        });

        const validCfDomain: Spec = {
          repo: "github.com/example/erga",
          branch: "main",
          target: {
            kind: "cloudflare",
            account: "0123456789abcdef0123456789abcdef",
            worker: "erga-example",
            database: "erga-example",
            app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
            pages: { kind: "zone", zoneName: "pages.example.com" },
            domains: ["docs.example.com"],
          },
          settings: { FOO: "1" },
          secrets: ["BAR"],
        };
        const validAws: Spec = {
          repo: "github.com/example/erga",
          branch: "release/v1.0",
          target: {
            kind: "aws",
            account: "123456789012",
            region: "us-west-2",
            stack: "erga-example",
            bucket: "erga-example-bucket",
            machine: "i-0123456789abcdef0",
            app: "erga.example.com",
            pages: { kind: "domain", domain: "example-pages.com" },
          },
          settings: {},
          secrets: [],
        };
        const candidateByCase: Record<LargeTagsSpec["specCase"], unknown> = {
          "valid-cf-domain": validCfDomain,
          "valid-cf-workersdev": {
            ...validCfDomain,
            target: {
              ...validCfDomain.target,
              subdomain: "acme",
              app: { kind: "workers.dev" },
            },
          },
          "bad-cf-shared-pages": {
            ...validCfDomain,
            target: { ...validCfDomain.target, subdomain: "acme", pages: { kind: "shared" } },
          },
          "valid-aws-domain": validAws,
          "bad-aws-gate": {
            ...validAws,
            target: {
              ...validAws.target,
              gate: "arn:aws:secretsmanager:us-west-2:123456789012:secret:erga/gate-AbCdEf",
            },
          },
          "bad-cf-no-subdomain": {
            ...validCfDomain,
            target: { ...validCfDomain.target, app: { kind: "workers.dev" } },
          },
          "bad-overlap-secret": { ...validCfDomain, settings: { DUP: "1" }, secrets: ["DUP"] },
          "bad-erga-prefix": { ...validCfDomain, settings: { ERGA_VERSION: "x" } },
          "bad-pages-prefix": { ...validCfDomain, settings: { PAGES_HOST: "x" } },
          "bad-branch-dotdot": { ...validCfDomain, branch: "main..evil" },
          "bad-excess-prop": { ...validCfDomain, extraKey: true },
          "bad-dup-domain": {
            ...validCfDomain,
            target: { ...validCfDomain.target, domains: ["a.example.com", "a.example.com"] },
          },
          "bad-dup-secret": { ...validCfDomain, secrets: ["BAR", "BAR"] },
        };
        const decoded = await Effect.runPromise(Effect.result(decodeSpec(candidateByCase[h.specCase])));
        observe("reach", decoded._tag === "Success" ? "spec:valid" : "spec:rejected");
        observe("spec_ok", decoded._tag === "Success");
      },
    },
  ],
  check: (h, trace, expected) => {
    const large = trace.find((o) => o.checkpoint === "large")?.value as { hash: string | null; key: string; mb: string; staticMax: number };
    if (expected.largeMatches ? large.hash !== h.shaHex : large.hash !== null) {
      return violation("large-tags-spec-contracts", "large", `largeHash(${h.largePathKind}) mismatch`, {
        actual: large.hash,
        expected: expected.largeMatches ? h.shaHex : null,
      });
    }
    if (large.key !== `blobs/${h.shaHex}` || large.staticMax !== 25 * 1024 * 1024) {
      return violation("large-tags-spec-contracts", "large", "blobKey/STATIC_MAX mismatch");
    }

    const tags = trace.find((o) => o.checkpoint === "tags")?.value as Record<string, unknown>;
    if (tags.cmpAB !== expected.semverSign || tags.cmpBA !== -expected.semverSign || tags.cmpAA !== 0 || tags.cmpInvalid !== 0) {
      return violation("large-tags-spec-contracts", "tags", "compareSemver order/antisymmetry broken", {
        actual: { cmpAB: tags.cmpAB, cmpBA: tags.cmpBA, cmpAA: tags.cmpAA },
        expected: { cmpAB: expected.semverSign, cmpBA: -expected.semverSign, cmpAA: 0 },
      });
    }
    const wantTags = [
      { tag: "v1.10.0", sha: "2".repeat(40) },
      { tag: "v1.2.3", sha: "2".repeat(40) },
    ];
    const tagsDiff = differs("large-tags-spec-contracts", "tags.list", tags.tags, wantTags);
    if (tagsDiff) return tagsDiff;
    if (tags.head !== "3".repeat(40) || tags.newestForPeeled !== "v1.10.0") {
      return violation("large-tags-spec-contracts", "tags", "parseRefs/tagBySha peeling or ordering mismatch", {
        actual: { head: tags.head, newest: tags.newestForPeeled, tags: tags.tags },
        expected: { head: "3".repeat(40), newest: "v1.10.0" },
      });
    }
    const pickDiff =
      differs("large-tags-spec-contracts", "pickOff", tags.pickOff, { wait: "Auto-deploy is off." }) ??
      differs("large-tags-spec-contracts", "pickRelNone", tags.pickRelNone, {
        wait: "The repository has no release tag (vX.Y.Z) yet: nothing to deploy.",
      }) ??
      differs("large-tags-spec-contracts", "pickRelSome", tags.pickRelSome, {
        sha: "2".repeat(40),
        tag: "v1.10.0",
        release: "released",
      }) ??
      differs("large-tags-spec-contracts", "pickCommits", tags.pickCommits, {
        sha: "3".repeat(40),
        tag: null,
        release: "released",
      });
    if (pickDiff) return pickDiff;
    if (tags.mode !== expected.autoMode || !tags.isAutoModeValid) {
      return violation("large-tags-spec-contracts", "tags", "autoModeOf mismatch");
    }

    const fr = tags.feedResult as { threw: boolean; value: Array<{ title: string; sha: string; at: number }> | null };
    if (fr.threw) {
      return violation("large-tags-spec-contracts", "tags", `parseCommitsFeed(${h.feedKind}) threw instead of returning safely`);
    }
    if (expected.feedValid) {
      if (!fr.value || fr.value.length !== 1) {
        return violation("large-tags-spec-contracts", "tags", `parseCommitsFeed(${h.feedKind}) should parse 1 entry`, {
          actual: fr.value,
          expected: "1 entry",
        });
      }
      if (h.feedKind === "proto-entity" && fr.value[0]!.title !== "&constructor; &toString; &") {
        return violation("large-tags-spec-contracts", "tags", "Object.prototype entity leaked into commit title", {
          actual: fr.value[0]!.title,
          expected: "&constructor; &toString; &",
        });
      }
      if (h.feedKind === "entities" && fr.value[0]!.title !== "<a> & A B \u{10FFFF} 'x' \"y\"") {
        return violation("large-tags-spec-contracts", "tags", "HTML entity decoding mismatch", {
          actual: fr.value[0]!.title,
          expected: "<a> & A B \\u{10FFFF} 'x' \"y\"",
        });
      }
      if (h.feedKind === "huge-codepoint" && fr.value[0]!.title !== "bad \uFFFD \uFFFD \uFFFD ok") {
        return violation("large-tags-spec-contracts", "tags", "out-of-range numeric entity should become U+FFFD", {
          actual: fr.value[0]!.title,
          expected: "bad \uFFFD \uFFFD \uFFFD ok",
        });
      }
    } else if (fr.value !== null) {
      return violation("large-tags-spec-contracts", "tags", `malformed feed (${h.feedKind}) must return null`, {
        actual: fr.value,
        expected: null,
      });
    }

    const specOk = trace.find((o) => o.checkpoint === "spec_ok")?.value;
    if (specOk !== expected.specValid) {
      return violation("large-tags-spec-contracts", "spec_ok", `decodeSpec(${h.specCase}) mismatch`, {
        actual: specOk,
        expected: expected.specValid,
      });
    }
    return pass;
  },
  calibrations: [
    {
      name: "proto-entity-leak-caught",
      law: "large-tags-spec-contracts",
      history: "adversarial-proto-entity-and-dot-name",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "tags"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  feedResult: { threw: false, value: [{ sha: "3".repeat(40), title: "function Object() {} &", at: 1 }] },
                },
              }
            : o
        ),
    },
  ],
});
