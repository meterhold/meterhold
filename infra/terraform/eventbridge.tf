resource "aws_cloudwatch_event_bus" "cap_bus" {
  name = "spendgate-${var.environment}"
}

resource "aws_cloudwatch_event_rule" "budget_breached" {
  name           = "spendgate-${var.environment}-budget-breached"
  event_bus_name = aws_cloudwatch_event_bus.cap_bus.name

  event_pattern = jsonencode({
    source        = ["compositelogic.spendgate"]
    "detail-type" = ["BudgetBreached"]
  })
}

resource "aws_cloudwatch_event_rule" "budget_threshold" {
  name           = "spendgate-${var.environment}-budget-threshold"
  event_bus_name = aws_cloudwatch_event_bus.cap_bus.name

  event_pattern = jsonencode({
    source        = ["compositelogic.spendgate"]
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
