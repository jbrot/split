output "site_url" {
  value = local.site_origin
}

output "scan_url" {
  description = "Lambda function URL the app posts receipts to (written into config.js)"
  value       = aws_lambda_function_url.scan.function_url
}

output "google_client_id" {
  value = var.google_client_id
}

output "s3_bucket" {
  value = aws_s3_bucket.site.id
}

output "cloudfront_distribution_id" {
  value = aws_cloudfront_distribution.site.id
}

output "aws_region" {
  value = var.aws_region
}

output "scan_role_arn" {
  description = "Subject of the scan Lambda's identity tokens (the federation rule's subject)"
  value       = aws_iam_role.scan.arn
}

output "lambda_function_name" {
  value = aws_lambda_function.scan.function_name
}
