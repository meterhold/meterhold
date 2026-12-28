locals {
  ops_metric_namespace = "MeterHold/${var.name_prefix}-${var.environment}"
}

resource "aws_cloudwatch_log_metric_filter" "internal_error" {
  count          = var.enable_ops_alarms ? 1 : 0
  name           = "${var.name_prefix}-${var.environment}-internal-error"
  pattern        = "{ $.event = \"internal_error\" }"
  log_group_name = aws_cloudwatch_log_group.lambda.name

  metric_transformation {
    name      = "InternalErrorCount"
    namespace = local.ops_metric_namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "event_publish_failed" {
  count          = var.enable_ops_alarms ? 1 : 0
  name           = "${var.name_prefix}-${var.environment}-event-publish-failed"
  pattern        = "{ $.event = \"event_publish_failed\" }"
  log_group_name = aws_cloudwatch_log_group.lambda.name

  metric_transformation {
    name      = "EventPublishFailedCount"
    namespace = local.ops_metric_namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "budget_denied" {
  count          = var.enable_ops_alarms ? 1 : 0
  name           = "${var.name_prefix}-${var.environment}-budget-denied"
  pattern        = "{ $.event = \"budget_denied\" }"
  log_group_name = aws_cloudwatch_log_group.lambda.name

  metric_transformation {
    name      = "BudgetDeniedCount"
    namespace = local.ops_metric_namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "late_settlement" {
  count          = var.enable_ops_alarms ? 1 : 0
  name           = "${var.name_prefix}-${var.environment}-late-settlement"
  pattern        = "{ $.event = \"late_settlement\" }"
  log_group_name = aws_cloudwatch_log_group.lambda.name

  metric_transformation {
    name      = "LateSettlementCount"
    namespace = local.ops_metric_namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "shadow_would_deny" {
  count          = var.enable_ops_alarms ? 1 : 0
  name           = "${var.name_prefix}-${var.environment}-shadow-would-deny"
  pattern        = "{ $.event = \"shadow_would_deny\" }"
  log_group_name = aws_cloudwatch_log_group.lambda.name

  metric_transformation {
    name      = "ShadowWouldDenyCount"
    namespace = local.ops_metric_namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "shadow_would_downgrade" {
  count          = var.enable_ops_alarms ? 1 : 0
  name           = "${var.name_prefix}-${var.environment}-shadow-would-downgrade"
  pattern        = "{ $.event = \"shadow_would_downgrade\" }"
  log_group_name = aws_cloudwatch_log_group.lambda.name

  metric_transformation {
    name      = "ShadowWouldDowngradeCount"
    namespace = local.ops_metric_namespace
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  count               = var.enable_ops_alarms ? 1 : 0
  alarm_name          = "${var.name_prefix}-${var.environment}-lambda-errors"
  alarm_description   = "MeterHold Lambda invocation errors exceeded 0 over 5 minutes."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alert_webhook_sns_arn == null ? [] : [var.alert_webhook_sns_arn]

  dimensions = {
    FunctionName = aws_lambda_function.api.function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "lambda_duration_p95" {
  count               = var.enable_ops_alarms ? 1 : 0
  alarm_name          = "${var.name_prefix}-${var.environment}-lambda-duration-p95"
  alarm_description   = "MeterHold Lambda p95 duration exceeded 1000 ms across 2 consecutive 5-minute windows."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "Duration"
  namespace           = "AWS/Lambda"
  period              = 300
  extended_statistic  = "p95"
  threshold           = 1000
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alert_webhook_sns_arn == null ? [] : [var.alert_webhook_sns_arn]

  dimensions = {
    FunctionName = aws_lambda_function.api.function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "internal_error_logs" {
  count               = var.enable_ops_alarms ? 1 : 0
  alarm_name          = "${var.name_prefix}-${var.environment}-internal-error-logs"
  alarm_description   = "MeterHold structured internal_error logs exceeded 0 over 5 minutes."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = aws_cloudwatch_log_metric_filter.internal_error[0].metric_transformation[0].name
  namespace           = local.ops_metric_namespace
  period              = 300
  statistic           = "Sum"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alert_webhook_sns_arn == null ? [] : [var.alert_webhook_sns_arn]
}
