data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda" {
  name               = "${var.name_prefix}-${var.environment}"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

data "aws_iam_policy_document" "lambda" {
  statement {
    sid = "TableItemWrites"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:TransactWriteItems",
    ]
    resources = [aws_dynamodb_table.cap_table.arn]
  }

  statement {
    sid       = "OpenLeaseIndex"
    actions   = ["dynamodb:Query"]
    resources = ["${aws_dynamodb_table.cap_table.arn}/index/GSI1"]
  }

  statement {
    sid       = "BudgetEvents"
    actions   = ["events:PutEvents"]
    resources = [aws_cloudwatch_event_bus.cap_bus.arn]
  }

  dynamic "statement" {
    for_each = var.shared_key_secret_arn == null ? [] : [var.shared_key_secret_arn]

    content {
      sid       = "SharedKeySecret"
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [statement.value]
    }
  }

  dynamic "statement" {
    for_each = var.control_plane_event_bus_arn == null ? [] : [var.control_plane_event_bus_arn]

    content {
      sid       = "ControlPlaneEvents"
      actions   = ["events:PutEvents"]
      resources = [statement.value]
    }
  }

  statement {
    sid = "FunctionLogs"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = ["${aws_cloudwatch_log_group.lambda.arn}:*"]
  }
}

resource "aws_iam_role_policy" "lambda" {
  name   = "${var.name_prefix}-${var.environment}"
  role   = aws_iam_role.lambda.id
  policy = data.aws_iam_policy_document.lambda.json
}
