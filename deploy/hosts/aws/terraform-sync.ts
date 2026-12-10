#!/usr/bin/env bun
// Regenerates generated Terraform inputs under deploy/hosts/aws/terraform/generated/:
//   - pages-inline.json: compiled GatePages/GatePagesSw inline snippets and gate_hash
//   - deployer-document.json: fixed Systems Manager deployer document script templates and SQL regex
//   - deployer-stub.zip: deterministic placeholder Lambda zip replaced by `syncDeployer` during bootstrap
//   - audit-document.json: the script of the audit's Systems Manager document (audit.ts, auditDocumentScript)

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SIGNED_OUT_HTML } from "../../../gate/alb.ts";
import { buildPagesFunctions } from "../../../gate/build.ts";
import PAGES_INLINE from "../../../gate/inputs.json";
import { PAGES_VARY } from "../../../shared/offline.ts";
import { gateHash } from "../../gate-hash.ts";
import { AUDIT_READS, auditDocumentScript } from "./audit.ts";
import { DEPLOYER_STUB, zipOne } from "./deployer.ts";
import { DEPLOYER } from "./deployer/aws-cloud.ts";
import { documentScript } from "./machine.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const GEN_DIR = join(ROOT, "deploy/hosts/aws/terraform/generated");
const PAGES_OUT = join(GEN_DIR, "pages-inline.json");
const DEPLOYER_DOC_OUT = join(GEN_DIR, "deployer-document.json");
const DEPLOYER_STUB_OUT = join(GEN_DIR, "deployer-stub.zip");
const AUDIT_DOC_OUT = join(GEN_DIR, "audit-document.json");

export interface TerraformPagesInline {
  gate_hash: string;
  pages_vary: string;
  signed_out_html: string;
  loader_fn: string;
  sw_script: string;
}

export interface TerraformDeployerDocument {
  sql_pattern: string;
  script_without_private_agent: string;
  script_with_private_agent: string;
}

async function compileInline(rel: string, define?: Record<string, string>) {
  const res = await Bun.build({
    entrypoints: [join(ROOT, rel)],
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
}

/** Builds the deterministic JSON consumed by deploy/hosts/aws/terraform/pages.tf. */
export async function buildTerraformPagesInline(): Promise<TerraformPagesInline> {
  const [loader, sw] = await Promise.all([
    compileInline(PAGES_INLINE.loader, { __ERGA_FIXED_ORIGIN__: "true" }),
    compileInline(PAGES_INLINE.sw),
  ]);
  const loader_fn = (loader.alone ? `(${loader.body})` : `(()=>{${loader.body};return ${loader.name}})()`).replace(
    /<\/script/gi,
    "<\\/script"
  );
  const sw_script = sw.alone ? `(${sw.body})();` : `(()=>{${sw.body};${sw.name}()})();`;
  return {
    gate_hash: gateHash(join(ROOT, "gate"), ROOT),
    pages_vary: PAGES_VARY,
    signed_out_html: SIGNED_OUT_HTML,
    loader_fn,
    sw_script,
  };
}

/** Builds the deterministic deployer SSM document templates consumed by deploy/hosts/aws/terraform/deployer.tf. */
export function buildTerraformDeployerDocument(): TerraformDeployerDocument {
  return {
    sql_pattern: `^(${DEPLOYER.shape.replaceAll("(?:", "(").replace("\\x27", "'")})?$`,
    script_without_private_agent: documentScript({
      bucket: "__ERGA_BUCKET__",
      region: "__ERGA_REGION__",
      stack: "__ERGA_STACK__",
    }),
    script_with_private_agent: documentScript({
      bucket: "__ERGA_BUCKET__",
      region: "__ERGA_REGION__",
      stack: "__ERGA_STACK__",
      privateAgentKey: "__ERGA_PRIVATE_AGENT_KEY__",
    }),
  };
}

/** The audit's Systems Manager document, as deploy/hosts/aws/terraform/audit.tf takes it: its reads and its script. */
export const buildTerraformAuditDocument = () => ({ reads: [...AUDIT_READS], script: auditDocumentScript() });

/** Builds the deterministic placeholder zip used by Terraform before `syncDeployer` uploads the real deployer bundle. */
export function buildTerraformDeployerStubZip(): Uint8Array {
  return zipOne("index.js", new TextEncoder().encode(DEPLOYER_STUB));
}

if (import.meta.main) {
  const [pages, deployerDoc] = await Promise.all([buildTerraformPagesInline(), Promise.resolve(buildTerraformDeployerDocument())]);
  const stubZip = buildTerraformDeployerStubZip();
  // Sanity-check against buildPagesFunctions before writing.
  await buildPagesFunctions({ shell: "erga.example.com", https: true });
  mkdirSync(GEN_DIR, { recursive: true });
  writeFileSync(PAGES_OUT, `${JSON.stringify(pages, null, 2)}\n`);
  writeFileSync(DEPLOYER_DOC_OUT, `${JSON.stringify(deployerDoc, null, 2)}\n`);
  writeFileSync(DEPLOYER_STUB_OUT, stubZip);
  writeFileSync(AUDIT_DOC_OUT, `${JSON.stringify(buildTerraformAuditDocument(), null, 2)}\n`);
  console.log(
    `wrote ${PAGES_OUT} (gate_hash=${pages.gate_hash.slice(0, 12)}), ${DEPLOYER_DOC_OUT}, ${DEPLOYER_STUB_OUT}, and ${AUDIT_DOC_OUT}`
  );
}
