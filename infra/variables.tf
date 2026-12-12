variable "project" {
  description = "Prefix for resource names, and the Project tag"
  type        = string
  default     = "split"
}

variable "domain_name" {
  description = "Domain the site is served from (e.g. split.example.com)"
  type        = string
}

variable "route53_zone_id" {
  description = "Route 53 hosted zone ID for domain_name"
  type        = string
}

variable "aws_region" {
  description = "AWS region for everything except the CloudFront certificate (always us-east-1)"
  type        = string
  default     = "us-west-2"
}

# Workload Identity Federation, from the Claude Console (Settings > Workload identity > Connect
# workload > AWS). `./deploy.sh --wif prod.tfvars` prints the values the Console asks for.
variable "anthropic_federation_rule_id" {
  description = "Federation rule (fdrl_...) that trusts the scan Lambda's role"
  type        = string
}

variable "anthropic_organization_id" {
  description = "Anthropic organization UUID"
  type        = string
}

variable "anthropic_service_account_id" {
  description = "Service account (svac_...) the rule targets; optional"
  type        = string
  default     = ""
}

variable "anthropic_workspace_id" {
  description = "Workspace (wrkspc_...) to bill; only needed if the rule covers several workspaces"
  type        = string
  default     = ""
}

# Google sign-in. Create an OAuth client ID (type "Web application") in the Google Cloud Console;
# see README. It isn't secret.
variable "google_client_id" {
  description = "Google OAuth client ID (....apps.googleusercontent.com)"
  type        = string
}

variable "allowed_emails" {
  description = "Google accounts allowed to scan receipts"
  type        = list(string)

  validation {
    condition     = length(var.allowed_emails) > 0
    error_message = "List at least one Google account in allowed_emails, or nobody can scan."
  }
}

variable "daily_scan_limit" {
  description = "Scans allowed per UTC day, everyone together (about 3 cents each)"
  type        = number
  default     = 50
}

variable "daily_scan_limit_per_user" {
  description = "Scans allowed per UTC day, per person"
  type        = number
  default     = 15
}

variable "budget_alert_email" {
  description = "Where to email AWS budget alerts; empty for no budget"
  type        = string
  default     = ""
}

variable "monthly_budget_usd" {
  description = "Monthly AWS spend on this project that triggers the alert"
  type        = number
  default     = 10
}

variable "max_concurrent_scans" {
  description = "Reserved concurrency for the scan Lambda"
  type        = number
  default     = 3
}

variable "lambda_zip" {
  description = "Scan Lambda package, built by deploy.sh"
  type        = string
  default     = "../build/lambda.zip"
}
