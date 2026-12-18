resource "aws_cloudwatch_event_bus" "cap_bus" {
  name = "${var.name_prefix}-${var.environment}"
}

resource "aws_cloudwatch_event_rule" "budget_breached" {
  name           = "${var.name_prefix}-${var.environment}-budget-breached"
  event_bus_name = aws_cloudwatch_event_bus.cap_bus.name

  event_pattern = jsonencode({
    source        = ["compositelogic.meterhold"]
    "detail-type" = ["BudgetBreached"]
  })
}

resource "aws_cloudwatch_event_rule" "budget_threshold" {
  name           = "${var.name_prefix}-${var.environment}-budget-threshold"
  event_bus_name = aws_cloudwatch_event_bus.cap_bus.name

  event_pattern = jsonencode({
    source        = ["compositelogic.meterhold"]
    "detail-type" = ["BudgetThresholdReached"]
  })
}

resource "aws_cloudwatch_event_target" "breach_sns" {
  count          = var.alert_webhook_sns_arn == null ? 0 : 1
  rule           = aws_cloudwatch_event_rule.budget_breached.name
  event_bus_name = aws_cloudwatch_event_bus.cap_bus.name
  arn            = var.alert_webhook_sns_arn
  target_id      = "sns"
}

resource "aws_cloudwatch_event_target" "threshold_sns" {
  count          = var.alert_webhook_sns_arn == null ? 0 : 1
  rule           = aws_cloudwatch_event_rule.budget_threshold.name
  event_bus_name = aws_cloudwatch_event_bus.cap_bus.name
  arn            = var.alert_webhook_sns_arn
  target_id      = "sns"
}

resource "terraform_data" "auth_mode_guard" {
  input = var.api_auth_mode

  lifecycle {
    precondition {
      condition     = var.api_auth_mode != "NONE" || var.shared_key_secret_arn != null
      error_message = "api_auth_mode NONE requires shared_key_secret_arn so the endpoint is not anonymous."
    }
  }
}
