terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

locals {
  default_tags = {
    Project   = var.project
    ManagedBy = "terraform"
  }
  site_origin = "https://${var.domain_name}"
}

provider "aws" {
  region = var.aws_region
  default_tags { tags = local.default_tags }
}

provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  default_tags { tags = local.default_tags }
}

data "aws_caller_identity" "current" {}

# -----------------------------------------------------------------------------
# Static site: S3 (private) behind CloudFront
# -----------------------------------------------------------------------------

resource "aws_s3_bucket" "site" {
  bucket_prefix = "${var.project}-"
  force_destroy = true # only holds build output; deploy.sh re-uploads it
}

resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.site.arn}/*"
      Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.site.arn } }
    }]
  })
}

resource "aws_acm_certificate" "site" {
  provider          = aws.us_east_1 # CloudFront only uses certificates from us-east-1
  domain_name       = var.domain_name
  validation_method = "DNS"
  lifecycle { create_before_destroy = true }
}

resource "aws_route53_record" "cert_validation" {
  for_each = {
    for dvo in aws_acm_certificate.site.domain_validation_options : dvo.domain_name => dvo
  }
  zone_id = var.route53_zone_id
  name    = each.value.resource_record_name
  type    = each.value.resource_record_type
  ttl     = 60
  records = [each.value.resource_record_value]
}

resource "aws_acm_certificate_validation" "site" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.site.arn
  validation_record_fqdns = [for r in aws_route53_record.cert_validation : r.fqdn]
}

resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "${var.project}-oac"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# AWS-managed cache policy: cache by path only.
data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

# Security headers, including the Content-Security-Policy from csp.txt (one directive per line;
# the dev server and tests send the same policy).
locals {
  scan_origin = trimsuffix(aws_lambda_function_url.scan.function_url, "/")
  csp_lines   = [for l in split("\n", file("${path.module}/csp.txt")) : trimspace(l)]
  csp = join("; ", [
    for l in local.csp_lines : join(" ", compact(split(" ", replace(l, "$${scan_origin}", local.scan_origin))))
    if l != "" && !startswith(l, "#")
  ])
}

resource "aws_cloudfront_response_headers_policy" "security" {
  name = "${var.project}-security-headers"

  security_headers_config {
    content_security_policy {
      content_security_policy = local.csp
      override                = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = false
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
  }
}

resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  is_ipv6_enabled     = true
  default_root_object = "index.html"
  aliases             = [var.domain_name]
  price_class         = "PriceClass_100"

  origin {
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_id                = "s3"
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  default_cache_behavior {
    target_origin_id           = "s3"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.site.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_route53_record" "site" {
  for_each = toset(["A", "AAAA"])
  zone_id  = var.route53_zone_id
  name     = var.domain_name
  type     = each.key

  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}

# -----------------------------------------------------------------------------
# Scan endpoint: Lambda function URL
#
# The browser calls the function URL directly rather than through CloudFront, whose origin
# response timeout (60 s at most) is shorter than a slow scan can take.
# -----------------------------------------------------------------------------

# Daily scan counters: "all#<day>" and "user#<day>#<email>", expired by TTL after 90 days.
resource "aws_dynamodb_table" "usage" {
  name         = "${var.project}-usage"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"

  attribute {
    name = "id"
    type = "S"
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }
}

# No Anthropic API key: the function gets a short-lived OIDC token for this role from AWS STS
# (outbound identity federation, enabled for the account by deploy.sh) and exchanges it with
# Anthropic. The federation rule in the Claude Console trusts this role's ARN.
resource "aws_iam_role" "scan" {
  name = "${var.project}-scan"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "scan" {
  name = "${var.project}-scan"
  role = aws_iam_role.scan.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "sts:GetWebIdentityToken"
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = "dynamodb:UpdateItem" # what TransactWriteItems' updates need
        Resource = aws_dynamodb_table.usage.arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.scan.arn}:*"
      },
    ]
  })
}

resource "aws_cloudwatch_log_group" "scan" {
  name              = "/aws/lambda/${var.project}-scan"
  retention_in_days = 30
}

resource "aws_lambda_function" "scan" {
  function_name    = "${var.project}-scan"
  role             = aws_iam_role.scan.arn
  runtime          = "python3.13"
  architectures    = ["arm64"]
  handler          = "lambda_handler.handler"
  filename         = var.lambda_zip
  source_code_hash = filebase64sha256(var.lambda_zip)
  memory_size      = 512
  timeout          = 120

  # Caps how many scans can run at once, and so how fast the API budget can be spent.
  reserved_concurrent_executions = var.max_concurrent_scans

  environment {
    variables = {
      ANTHROPIC_FEDERATION_RULE_ID = var.anthropic_federation_rule_id
      ANTHROPIC_ORGANIZATION_ID    = var.anthropic_organization_id
      ANTHROPIC_SERVICE_ACCOUNT_ID = var.anthropic_service_account_id
      ANTHROPIC_WORKSPACE_ID       = var.anthropic_workspace_id
      GOOGLE_CLIENT_ID             = var.google_client_id
      ALLOWED_EMAILS               = join(",", var.allowed_emails)
      USAGE_TABLE                  = aws_dynamodb_table.usage.name
      DAILY_SCAN_LIMIT             = tostring(var.daily_scan_limit)
      DAILY_SCAN_LIMIT_PER_USER    = tostring(var.daily_scan_limit_per_user)
    }
  }

  depends_on = [aws_cloudwatch_log_group.scan, aws_iam_role_policy.scan]
}

resource "aws_lambda_function_url" "scan" {
  function_name      = aws_lambda_function.scan.function_name
  authorization_type = "NONE" # access is checked in the handler (Google sign-in + daily limits)

  cors {
    allow_origins = [local.site_origin]
    allow_methods = ["POST"]
    allow_headers = ["content-type", "authorization"]
    max_age       = 86400
  }
}

# A public function URL needs both permissions; the second is limited to calls made through the URL.
resource "aws_lambda_permission" "url" {
  statement_id           = "AllowPublicFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.scan.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "url_invoke" {
  statement_id             = "AllowPublicInvokeViaFunctionUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.scan.function_name
  principal                = "*"
  invoked_via_function_url = true
}

# -----------------------------------------------------------------------------
# Billing alert: an email when this project's AWS costs this month (actual or forecast) pass the
# budget.
# A backstop against anything the limits above miss, like a long flood of rejected requests.
# -----------------------------------------------------------------------------

# Lets billing break costs down by the Project tag that every resource here gets. AWS takes up to
# a day to start applying a newly activated tag.
resource "aws_ce_cost_allocation_tag" "project" {
  count   = var.budget_alert_email == "" ? 0 : 1
  tag_key = "Project"
  status  = "Active"
}

resource "aws_budgets_budget" "monthly" {
  count        = var.budget_alert_email == "" ? 0 : 1
  name         = "${var.project}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Only this project's resources.
  cost_filter {
    name   = "TagKeyValue"
    values = [format("user:Project$%s", var.project)]
  }

  dynamic "notification" {
    for_each = ["ACTUAL", "FORECASTED"]
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = 100
      threshold_type             = "PERCENTAGE"
      notification_type          = notification.value
      subscriber_email_addresses = [var.budget_alert_email]
    }
  }
}
