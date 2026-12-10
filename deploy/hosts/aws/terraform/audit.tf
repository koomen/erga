# What a reviewer needs to run `bun erga audit <host>`, and nothing that changes the deployment:
#   - the audit's Systems Manager document: the two reads it makes on the machine (the running release and its plain
#     settings, and the private agent listener's configuration), from generated/audit-document.json
#     (deploy/hosts/aws/audit.ts, auditDocumentScript). The reviewer runs it, never AWS-RunShellScript, which runs any
#     command on the machine as root.
#   - the auditor policy: the audit's read calls, and the right to run that document on this machine only. Attach it
#     to the reviewer's own role or user.

locals {
  audit_doc = jsondecode(file("${path.module}/generated/audit-document.json"))
}

resource "aws_ssm_document" "audit" {
  name            = "${var.stack}-audit"
  document_type   = "Command"
  document_format = "JSON"
  target_type     = "/AWS::EC2::Instance"
  content = jsonencode({
    schemaVersion = "2.2"
    description   = "Erga ${var.stack}: the reads bun erga audit makes on the machine (the running release and its plain settings, the private agent listener's configuration). It changes nothing."
    parameters = {
      read = {
        type              = "String"
        interpolationType = "ENV_VAR"
        allowedValues     = local.audit_doc.reads
      }
    }
    mainSteps = [
      {
        action = "aws:runShellScript"
        name   = "read"
        inputs = {
          timeoutSeconds = "120"
          runCommand     = split("\n", local.audit_doc.script)
        }
      }
    ]
  })

  tags = local.common_tags
}

data "aws_iam_policy_document" "auditor" {
  statement {
    sid = "ReadDeployment"
    actions = [
      "ec2:DescribeInstances",
      "ec2:DescribeSecurityGroups",
      "elasticloadbalancing:DescribeLoadBalancers",
      "elasticloadbalancing:DescribeLoadBalancerAttributes",
      "elasticloadbalancing:DescribeListeners",
      "elasticloadbalancing:DescribeRules",
      "elasticloadbalancing:DescribeTargetGroups",
      "cloudfront:GetFunction",
      "ssm:DescribeParameters",
    ]
    resources = ["*"]
  }

  statement {
    sid     = "ReadRecords"
    actions = ["ssm:GetParameter"]
    resources = [
      "arn:${data.aws_partition.current.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/erga-live/${var.stack}",
      "arn:${data.aws_partition.current.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/erga-gate/${var.stack}/installed",
    ]
  }

  statement {
    sid     = "RunAuditReads"
    actions = ["ssm:SendCommand"]
    resources = [
      aws_ssm_document.audit.arn,
      aws_instance.machine.arn,
    ]
  }

  statement {
    sid       = "ReadCommandResult"
    actions   = ["ssm:GetCommandInvocation"]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "auditor" {
  name        = "${var.stack}-auditor"
  description = "Erga ${var.stack}: what bun erga audit needs. It changes nothing."
  policy      = data.aws_iam_policy_document.auditor.json

  tags = local.common_tags
}
