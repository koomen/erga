// Origin-less documents' host on AWS (`*.<pages>`): one CloudFront distribution (`PagesDistribution`) with two inline
// viewer-request CloudFront Functions — `GatePages` (`*`, serving the public parent-fetch loader HTML and `/erga-clear`)
// and `GatePagesSw` (`/erga-sw.js`, serving the offline service worker) — with zero cookies, zero S3 bucket, zero VPC
// origin, and zero origin secrets, returning 403 for direct document files and rogue service-worker scripts. Shared by
// both ALB and open CloudFront stacks.

type Json = Record<string, unknown>;
const ref = (name: string) => ({ Ref: name });
const att = (name: string, a: string) => ({ "Fn::GetAtt": [name, a] });

/** RFC 2606 unroutable placeholder origin for `PagesDistribution` (edge functions answer 100% of requests). */
export const NO_ORIGIN = "no-origin.invalid";
/** Route 53's hosted zone of every CloudFront distribution, for alias records. */
export const CLOUDFRONT_ZONE = "Z2FDTNDATAQYW2";
/** CloudFront's managed cache policy CachingDisabled: edge-generated responses are never cached at CloudFront. */
export const NO_CACHE = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
/** Path pattern routed to `GatePagesSw` on `PagesDistribution`. */
export const PAGES_SW_PATH = "/erga-sw.js";

export interface PagesSpec {
  stack: string;
  pages: string;
  pagesZone: string;
  pagesCode: string;
  pagesSwCode: string;
}

/** Shared origin-less viewer-request cache behavior pinned to `NO_CACHE` and one inline CloudFront Function. */
const pagesBehavior = (fnLogicalId: string): Json => ({
  TargetOriginId: "none",
  ViewerProtocolPolicy: "redirect-to-https",
  AllowedMethods: ["GET", "HEAD", "OPTIONS"],
  CachedMethods: ["GET", "HEAD"],
  Compress: true,
  CachePolicyId: NO_CACHE,
  FunctionAssociations: [{ EventType: "viewer-request", FunctionARN: att(fnLogicalId, "FunctionMetadata.FunctionARN") }],
});

/** Origin-less CloudFront distribution serving `*.<pages>` strictly through `GatePages` (`*`) and `GatePagesSw` (`/erga-sw.js`). */
function pagesDistribution(spec: PagesSpec): Json {
  return {
    Type: "AWS::CloudFront::Distribution",
    Properties: {
      DistributionConfig: {
        Comment: `${spec.stack} pages`,
        Enabled: true,
        PriceClass: "PriceClass_100",
        HttpVersion: "http2and3",
        IPV6Enabled: true,
        Aliases: [`*.${spec.pages}`],
        ViewerCertificate: {
          AcmCertificateArn: ref("PagesCertificate"),
          SslSupportMethod: "sni-only",
          MinimumProtocolVersion: "TLSv1.2_2021",
        },
        Origins: [
          {
            Id: "none",
            DomainName: NO_ORIGIN,
            CustomOriginConfig: { OriginProtocolPolicy: "https-only", HTTPSPort: 443 },
          },
        ],
        DefaultCacheBehavior: pagesBehavior("GatePages"),
        CacheBehaviors: [{ PathPattern: PAGES_SW_PATH, ...pagesBehavior("GatePagesSw") }],
      },
      Tags: [{ Key: "erga", Value: spec.stack }],
    },
  };
}

/** Origin-less pages CloudFront distribution, `GatePages` + `GatePagesSw` functions, and `*.<pages>` Route 53 alias records. */
export function pagesEdgeResources(spec: PagesSpec): Json {
  const resources: Json = {
    GatePages: {
      Type: "AWS::CloudFront::Function",
      Properties: {
        Name: `${spec.stack}-pages`,
        AutoPublish: true,
        FunctionConfig: { Comment: "Erga: inline parent-fetch pages loader", Runtime: "cloudfront-js-2.0" },
        FunctionCode: spec.pagesCode,
      },
    },
    GatePagesSw: {
      Type: "AWS::CloudFront::Function",
      Properties: {
        Name: `${spec.stack}-pages-sw`,
        AutoPublish: true,
        FunctionConfig: { Comment: "Erga: inline parent-fetch service worker", Runtime: "cloudfront-js-2.0" },
        FunctionCode: spec.pagesSwCode,
      },
    },
    PagesDistribution: pagesDistribution(spec),
  };
  for (const type of ["A", "AAAA"])
    resources[`PagesRecord${type}`] = {
      Type: "AWS::Route53::RecordSet",
      Properties: {
        HostedZoneId: spec.pagesZone,
        Name: `*.${spec.pages}`,
        Type: type,
        AliasTarget: { DNSName: att("PagesDistribution", "DomainName"), HostedZoneId: CLOUDFRONT_ZONE },
      },
    };
  return resources;
}
