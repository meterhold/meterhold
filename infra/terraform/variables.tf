variable "aws_region" {
  description = "AWS region for the meterhold stack."
  type        = string
  default     = "us-east-1"
}

variable "memory_size" {
  description = "Lambda memory in MB. 512 MB is the arm64 default so V8, TLS, Zod, and SigV4 are not scheduled on the small CPU share that comes with 128 MB. Idle cost stays zero because Lambda bills only for duration."
  type        = number
  default     = 512

  validation {
    condition     = var.memory_size >= 128 && var.memory_size <= 10240
    error_message = "memory_size must be between 128 and 10240 MB."
  }
}

variable "environment" {
  description = "Name suffix for created resources."
  type        = string
  default     = "dev"
}

variable "name_prefix" {
  description = "Prefix for the table, function, bus, and IAM names. A new apply creates <prefix>-<environment>."
  type        = string
  default     = "meterhold"

  validation {
    condition     = can(regex("^[a-z0-9-]{2,32}$", var.name_prefix))
    error_message = "name_prefix must be 2-32 lowercase letters, numbers, or hyphens."
  }
}

variable "default_hard_cap_usd" {
  description = "Monthly cap seeded for tenants without a static override."
  type        = number
  default     = 500
}

variable "ingress_type" {
  description = "http_api keeps API Gateway. function_url is the zero per-request opt-in."
  type        = string
  default     = "http_api"

  validation {
    condition     = contains(["http_api", "function_url"], var.ingress_type)
    error_message = "ingress_type must be http_api or function_url."
  }
}

variable "api_auth_mode" {
  description = "AWS_IAM for in-account callers, or NONE for a shared-key dev endpoint."
  type        = string
  default     = "AWS_IAM"

  validation {
    condition     = contains(["AWS_IAM", "NONE"], var.api_auth_mode)
    error_message = "api_auth_mode must be AWS_IAM or NONE."
  }
}

variable "shared_key_secret_arn" {
  description = "Optional Secrets Manager ARN whose SecretString is the shared key. The value is read at cold start and is not a Lambda environment variable, so it is not stored in Terraform state."
  type        = string
  default     = null
  nullable    = true
}

variable "control_plane_event_bus_arn" {
  description = "Optional secondary EventBridge bus ARN (for example, an in-organization FinOps hub bus). Null leaves the extra PutEvents grant off."
  type        = string
  default     = null
  nullable    = true
}

variable "soft_warn_pct" {
  description = "Utilization percentage that emits BudgetThresholdReached."
  type        = number
  default     = 80
}

variable "default_run_hard_cap_usd" {
  description = "Optional per-run cap applied when a reserve sends runId without runHardCapMicroUsd. Null leaves runs uncapped unless the caller sets one."
  type        = number
  default     = null
  nullable    = true
}

variable "alert_webhook_sns_arn" {
  description = "Optional SNS topic for the monthly BudgetBreached rule."
  type        = string
  default     = null
  nullable    = true
}

variable "rate_card_json" {
  description = "Optional RATE_CARD_JSON override for the Lambda."
  type        = string
  default     = null
  nullable    = true
  sensitive   = true
}

variable "tenant_caps_json" {
  description = "Optional TENANT_CAPS_JSON map of static per-tenant caps."
  type        = string
  default     = null
  nullable    = true
}

variable "function_url_principal" {
  description = "IAM principal allowed to invoke the Function URL when api_auth_mode is AWS_IAM. Defaults to the current account root."
  type        = string
  default     = null
  nullable    = true
}

variable "enable_ledger_stream" {
  description = "Enable DynamoDB Streams (NEW_AND_OLD_IMAGES) on the MeterHold table for downstream ledger consumers."
  type        = bool
  default     = false
}

variable "trust_baggage_headers" {
  description = "Allow opt-in W3C baggage headers (meterhold-root-run and meterhold-root-cap) to hydrate omitted root-run caps on POST /v1/reserve."
  type        = bool
  default     = false
}

variable "auto_throttle_on_soft_warn" {
  description = "Automatically transition ACTIVE monthly caps to THROTTLED (forcing fast-tier model fallback) when spend crosses soft_warn_pct."
  type        = bool
  default     = false
}

variable "lambda_s3_bucket" {
  description = "Optional S3 bucket containing a pre-uploaded MeterHold Lambda zip for air-gapped deploys. Must be paired with lambda_s3_key."
  type        = string
  default     = null
  nullable    = true
}

variable "lambda_s3_key" {
  description = "Optional S3 object key of a pre-uploaded MeterHold Lambda zip for air-gapped deploys. Must be paired with lambda_s3_bucket."
  type        = string
  default     = null
  nullable    = true
}

variable "enforcement_mode" {
  description = "Global enforcement mode: enforce (default, denies or downgrades over-cap requests) or shadow (observe-only rollout admitting budget/loop/freeze overages while recording counterfactual shadow counters)."
  type        = string
  default     = "enforce"

  validation {
    condition     = contains(["enforce", "shadow"], var.enforcement_mode)
    error_message = "enforcement_mode must be enforce or shadow."
  }
}

variable "enable_ops_alarms" {
  description = "Provision 6 CloudWatch Logs metric filters and 3 CloudWatch alarms (Lambda errors, p95 duration, internal_error logs) with treat_missing_data = notBreaching. Opt-in because standard AWS CloudWatch custom metric and alarm fees (~$2.10/mo outside AWS Free Tier) apply above the ~$0/mo idle baseline."
  type        = bool
  default     = false
}
