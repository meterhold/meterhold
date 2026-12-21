output "table_name" {
  description = "DynamoDB table that stores caps, reservations, runs, and the ledger."
  value       = aws_dynamodb_table.cap_table.name
}

output "function_name" {
  description = "ARM64 Node.js 22 Lambda function name."
  value       = aws_lambda_function.api.function_name
}

output "event_bus_name" {
  description = "Event bus that receives monthly budget signals."
  value       = aws_cloudwatch_event_bus.cap_bus.name
}

output "api_endpoint" {
  description = "HTTP API endpoint when ingress_type is http_api."
  value       = var.ingress_type == "http_api" ? aws_apigatewayv2_api.http[0].api_endpoint : null
}

output "function_url" {
  description = "Function URL when ingress_type is function_url."
  value       = var.ingress_type == "function_url" ? aws_lambda_function_url.api[0].function_url : null
}

output "table_stream_arn" {
  description = "DynamoDB Streams ARN (NEW_AND_OLD_IMAGES) when enable_ledger_stream is true."
  value       = var.enable_ledger_stream ? aws_dynamodb_table.cap_table.stream_arn : null
}
