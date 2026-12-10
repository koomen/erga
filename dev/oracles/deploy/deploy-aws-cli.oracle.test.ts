// Erga Oracles for the AWS deployer and its Terraform module: ./aws-deployer-install.ts (the zip, the role, the
// document, the bootstrap's fail-closed read and its write-once key), ./aws-deployer-sync.ts (syncDeployer) and
// ./aws-terraform-govern.ts (the entry, the diff, the audit shape, the bootstrap's writes, the OIDC secret).
//
// Strength: of the faults planted in deploy/hosts/aws/deployer.ts, 226 of 235 are caught (96%); in
// deploy/hosts/aws/terraform.ts, 173 of 180 (96%).
// Survivors: deployer.ts 9.
//   - 5 in deployerCode (126 x2, 128 x2; 3 of them never run): the cache only saves a build, and our own entry's
//     build does not fail; the laws pass the code's bytes, and aws-deployer-install builds it once.
//   - 2 in reconcileDeployerPolicy: a Resource that is neither a string nor a list (199/200: IAM has none), and a
//     statement without Resource given `Resource: undefined` (202: the JSON that AWS gets is the same).
//   - 2 in the temp folder of the zip: its name's prefix (245) and `force` (255): the folder is there.
// Survivors: terraform.ts 7.
//   - 2 in parseTerraformBootstrap (65): they differ only for a JSON that is not an object, and both refuse it.
//   - 1 `o.existing?.vars ?? {}` (89): an entry always has its vars.
//   - 1 `https: true` of writeTerraformAuditBundle's pages functions (193): aws-deployer-install checks the bundle's
//     files, not the gate's scheme.
//   - 1 `force` of the secret file's removal (204): the file is there.
//   - 2 the defaults for the real CLI and the real .erga (336, 343): a law runs neither.

import "./aws-deployer-install.ts";
import "./aws-deployer-sync.ts";
import "./aws-terraform-govern.ts";
