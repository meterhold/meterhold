resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/spendgate-${var.environment}"
  retention_in_days = 14
}

resource "aws_lambda_function" "api" {
  function_name = "spendgate-${var.environment}"
  role          = aws_iam_role.lambda.arn
  runtime       = "nodejs22.x"
  handler       = "index.handler"
  architectures = ["arm64"]
  filename      = "${path.module}/lambda.zip"
  timeout       = 10
  memory_size   = 256

  environment {
    variables = {
      TABLE_NAME                    = aws_dynamodb_table.cap_table.name
      EVENT_BUS_NAME                = aws_cloudwatch_event_bus.cap_bus.name
      DEFAULT_HARD_CAP_MICRO_USD    = tostring(floor(var.default_hard_cap_usd * 1000000))
      BREACH_ALERT_COOLDOWN_SECONDS = "300"
      NODE_OPTIONS                  = "--enable-source-maps"
      SPENDGATE_SHARED_KEY          = var.api_shared_key == null ? "" : var.api_shared_key
      CONTROL_PLANE_EVENT_BUS_ARN   = var.control_plane_event_bus_arn == null ? "" : var.control_plane_event_bus_arn
    }
  }

  depends_on = [aws_cloudwatch_log_group.lambda]
}
