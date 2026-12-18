resource "aws_apigatewayv2_api" "http" {
  count         = var.ingress_type == "http_api" ? 1 : 0
  name          = "${var.name_prefix}-${var.environment}"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "lambda" {
  count                  = var.ingress_type == "http_api" ? 1 : 0
  api_id                 = aws_apigatewayv2_api.http[0].id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.api.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "default" {
  count              = var.ingress_type == "http_api" ? 1 : 0
  api_id             = aws_apigatewayv2_api.http[0].id
  route_key          = "$default"
  target             = "integrations/${aws_apigatewayv2_integration.lambda[0].id}"
  authorization_type = var.api_auth_mode == "AWS_IAM" ? "AWS_IAM" : "NONE"
}

resource "aws_cloudwatch_log_group" "http_api" {
  count             = var.ingress_type == "http_api" ? 1 : 0
  name              = "/aws/apigateway/${var.name_prefix}-${var.environment}"
  retention_in_days = 14
}

resource "aws_apigatewayv2_stage" "default" {
  count       = var.ingress_type == "http_api" ? 1 : 0
  api_id      = aws_apigatewayv2_api.http[0].id
  name        = "$default"
  auto_deploy = true

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.http_api[0].arn
    format = jsonencode({
      requestId = "$context.requestId"
      ip        = "$context.identity.sourceIp"
      method    = "$context.httpMethod"
      path      = "$context.path"
      status    = "$context.status"
    })
  }
}

resource "aws_lambda_permission" "http_api" {
  count         = var.ingress_type == "http_api" ? 1 : 0
  statement_id  = "AllowHttpApi"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.http[0].execution_arn}/*/*"
}
