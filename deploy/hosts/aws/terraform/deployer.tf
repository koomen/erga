locals {
  deployer_name = "${var.stack}-deployer"
  deployer_doc  = jsondecode(file("${path.module}/generated/deployer-document.json"))
  deployer_run_command = split(
    "\n",
    replace(
      replace(
        replace(
          replace(
            var.private_agent != null ? local.deployer_doc.script_with_private_agent : local.deployer_doc.script_without_private_agent,
            "__ERGA_BUCKET__",
            aws_s3_bucket.main.bucket
          ),
          "__ERGA_REGION__",
          data.aws_region.current.region
        ),
        "__ERGA_STACK__",
        var.stack
      ),
      "__ERGA_PRIVATE_AGENT_KEY__",
      var.private_agent != null ? aws_secretsmanager_secret.private_agent_key[0].arn : ""
    )
  )
  deployer_document_content = jsonencode({
    schemaVersion = "2.2"
    description   = "Erga ${var.stack}: what the deployer may run on the machine (load a release, go back to the last healthy load, list the releases, one statement of the deploys' record)"
    parameters = {
      action = {
        type              = "String"
        interpolationType = "ENV_VAR"
        allowedValues     = ["load", "back", "deployed", "sql"]
      }
      version = {
        type              = "String"
        interpolationType = "ENV_VAR"
        default           = ""
        allowedPattern    = "^([0-9a-f]{12})?$"
      }
      sql = {
        type              = "String"
        interpolationType = "ENV_VAR"
        default           = ""
        allowedPattern    = local.deployer_doc.sql_pattern
      }
    }
    mainSteps = [
      {
        action = "aws:runShellScript"
        name   = "run"
        inputs = {
          timeoutSeconds = "720"
          runCommand     = local.deployer_run_command
        }
      }
    ]
  })
}

# Content-hashed document name with create_before_destroy ensures script updates create a new SSM document and
# revoke access to older document scripts automatically.
resource "aws_ssm_document" "deployer" {
  count           = var.enable_deployer ? 1 : 0
  name            = "${local.deployer_name}-${substr(sha256(local.deployer_document_content), 0, 8)}"
  document_type   = "Command"
  document_format = "JSON"
  target_type     = "/AWS::EC2::Instance"
  content         = local.deployer_document_content

  tags = local.common_tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_cloudwatch_log_group" "deployer" {
  count             = var.enable_deployer ? 1 : 0
  name              = "/aws/lambda/${local.deployer_name}"
  retention_in_days = 30

  tags = local.common_tags
}

data "aws_iam_policy_document" "deployer_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "deployer" {
  count              = var.enable_deployer ? 1 : 0
  name_prefix        = substr("${var.stack}-deployer-", 0, 38)
  assume_role_policy = data.aws_iam_policy_document.deployer_assume.json

  tags = local.common_tags
}

data "aws_iam_policy_document" "deployer" {
  count = var.enable_deployer ? 1 : 0

  statement {
    sid       = "PutReleases"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.main.arn}/releases/*.tgz"]
  }

  statement {
    sid       = "EncryptReleasesViaS3"
    actions   = ["kms:GenerateDataKey"]
    resources = [aws_kms_key.main.arn]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${data.aws_region.current.region}.amazonaws.com"]
    }
  }

  statement {
    sid     = "RunDeployerDocumentOnMachine"
    actions = ["ssm:SendCommand"]
    resources = [
      aws_ssm_document.deployer[0].arn,
      aws_instance.machine.arn,
    ]
  }

  statement {
    sid       = "ReadCommandResult"
    actions   = ["ssm:GetCommandInvocation"]
    resources = ["*"]
  }

  statement {
    sid       = "WriteLiveVersion"
    actions   = ["ssm:PutParameter"]
    resources = ["arn:${data.aws_partition.current.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/erga-live/${var.stack}"]
  }

  statement {
    sid       = "ReadInstalledGate"
    actions   = ["ssm:GetParameter"]
    resources = ["arn:${data.aws_partition.current.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter/erga-gate/${var.stack}/installed"]
  }

  statement {
    sid       = "WriteLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.deployer[0].arn}:*"]
  }
}

resource "aws_iam_role_policy" "deployer" {
  count  = var.enable_deployer ? 1 : 0
  name   = "deployer"
  role   = aws_iam_role.deployer[0].id
  policy = data.aws_iam_policy_document.deployer[0].json
}

resource "aws_lambda_function" "deployer" {
  count         = var.enable_deployer ? 1 : 0
  function_name = local.deployer_name
  description   = "Erga ${var.stack}: looks at GitHub each minute, and deploys the branch's new release"
  runtime       = "nodejs22.x"
  architectures = ["arm64"]
  handler       = "index.handler"
  timeout       = 900
  memory_size   = 1769
  role          = aws_iam_role.deployer[0].arn
  filename      = "${path.module}/generated/deployer-stub.zip"

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.deployer[0].name
  }

  environment {
    variables = {
      ERGA_STACK    = var.stack
      ERGA_BUCKET   = aws_s3_bucket.main.bucket
      ERGA_MACHINE  = aws_instance.machine.id
      ERGA_DOCUMENT = aws_ssm_document.deployer[0].name
    }
  }

  tags = local.common_tags

  depends_on = [
    aws_iam_role_policy.deployer,
    aws_cloudwatch_log_group.deployer,
  ]

  # `bun erga register ... --terraform <file> --bootstrap` uploads the bundled Node deployer code out of band.
  lifecycle {
    ignore_changes = [filename, source_code_hash]
  }
}

resource "aws_lambda_function_event_invoke_config" "deployer" {
  count                  = var.enable_deployer ? 1 : 0
  function_name          = aws_lambda_function.deployer[0].function_name
  qualifier              = "$LATEST"
  maximum_retry_attempts = 0
}

resource "aws_cloudwatch_event_rule" "deployer" {
  count               = var.enable_deployer ? 1 : 0
  name_prefix         = substr("${var.stack}-deployer-", 0, 38)
  description         = "Erga ${var.stack}: the deployer's look, each minute"
  schedule_expression = "rate(1 minute)"
  state               = "ENABLED"

  tags = local.common_tags
}

resource "aws_cloudwatch_event_target" "deployer" {
  count     = var.enable_deployer ? 1 : 0
  rule      = aws_cloudwatch_event_rule.deployer[0].name
  target_id = "look"
  arn       = aws_lambda_function.deployer[0].arn
}

resource "aws_lambda_permission" "deployer" {
  count         = var.enable_deployer ? 1 : 0
  statement_id  = "AllowEventBridgeInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.deployer[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.deployer[0].arn
}
