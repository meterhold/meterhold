resource "aws_lambda_function_url" "api" {
  count              = var.ingress_type == "function_url" ? 1 : 0
  function_name      = aws_lambda_function.api.function_name
  authorization_type = var.api_auth_mode == "AWS_IAM" ? "AWS_IAM" : "NONE"
}

resource "aws_lambda_permission" "function_url" {
  count                  = var.ingress_type == "function_url" ? 1 : 0
  statement_id           = "AllowFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.api.function_name
  principal              = "*"
  function_url_auth_type = var.api_auth_mode == "AWS_IAM" ? "AWS_IAM" : "NONE"
}

resource "aws_lambda_permission" "function_url_invoke" {
  count                    = var.ingress_type == "function_url" ? 1 : 0
  statement_id             = "AllowInvokeViaFunctionUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.api.function_name
  principal                = "*"
  invoked_via_function_url = true
}
