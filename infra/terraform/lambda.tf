data "aws_caller_identity" "current" {}

data "archive_file" "lambda" {
  count       = var.lambda_s3_bucket == null ? 1 : 0
  type        = "zip"
  source_file = "${path.module}/build/index.mjs"
  output_path = "${path.module}/build/lambda.zip"
}

resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${var.name_prefix}-${var.environment}"
  retention_in_days = 14
}

resource "aws_lambda_function" "api" {
  function_name    = "${var.name_prefix}-${var.environment}"
  role             = aws_iam_role.lambda.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  architectures    = ["arm64"]
  filename         = var.lambda_s3_bucket == null ? data.archive_file.lambda[0].output_path : null
  s3_bucket        = var.lambda_s3_bucket != null ? trimspace(var.lambda_s3_bucket) : null
  s3_key           = var.lambda_s3_bucket != null && var.lambda_s3_key != null ? trimspace(var.lambda_s3_key) : null
  source_code_hash = var.lambda_s3_bucket == null ? data.archive_file.lambda[0].output_base64sha256 : null
  timeout          = 10
  memory_size      = var.memory_size

  environment {
    variables = {
      TABLE_NAME                      = aws_dynamodb_table.cap_table.name
      EVENT_BUS_NAME                  = aws_cloudwatch_event_bus.cap_bus.name
      DEFAULT_HARD_CAP_MICRO_USD      = tostring(floor(var.default_hard_cap_usd * 1000000))
      BREACH_ALERT_COOLDOWN_SECONDS   = "300"
      SOFT_WARN_PCT                   = tostring(var.soft_warn_pct)
      DEFAULT_RUN_HARD_CAP_MICRO_USD  = var.default_run_hard_cap_usd == null ? "" : tostring(floor(var.default_run_hard_cap_usd * 1000000))
      CONTROL_PLANE_EVENT_BUS_ARN     = var.control_plane_event_bus_arn == null ? "" : var.control_plane_event_bus_arn
      METERHOLD_SHARED_KEY_SECRET_ARN = var.shared_key_secret_arn == null ? "" : var.shared_key_secret_arn
      RATE_CARD_JSON                  = var.rate_card_json == null ? "" : var.rate_card_json
      TENANT_CAPS_JSON                = var.tenant_caps_json == null ? "" : var.tenant_caps_json
      TRUST_BAGGAGE_HEADERS           = var.trust_baggage_headers ? "true" : "false"
      AUTO_THROTTLE_ON_SOFT_WARN      = var.auto_throttle_on_soft_warn ? "true" : "false"
      ENFORCEMENT_MODE                = var.enforcement_mode
    }
  }

  lifecycle {
    precondition {
      condition = (
        (var.lambda_s3_bucket == null && var.lambda_s3_key == null) ||
        (
          trimspace(var.lambda_s3_bucket != null ? var.lambda_s3_bucket : "") != "" &&
          trimspace(var.lambda_s3_key != null ? var.lambda_s3_key : "") != ""
        )
      )
      error_message = "lambda_s3_bucket and lambda_s3_key must either both be non-empty strings or both be null."
    }
  }

  depends_on = [aws_cloudwatch_log_group.lambda]
}
