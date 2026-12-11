variable "function_name" {
  type        = string
  description = "Name of sample app function / API gateway"
  default     = "aws-opentelemetry-distro-nodejs"
}

variable "sdk_layer_name" {
  type        = string
  description = "Name of published SDK layer"
  default     = "aws-opentelemetry-distro-nodejs"
}

variable "tracing_mode" {
  type        = string
  description = "Lambda function tracing mode"
  default     = "Active"
}

variable "runtime" {
  type        = string
  description = "NodeJS runtime version used for sample Lambda Function"
  default     = "nodejs20.x"
}

variable "architecture" {
  type        = string
  description = "Lambda function architecture, valid values are arm64 or x86_64"
  default     = "x86_64"
}

variable "lambda_role_arn" {
  type        = string
  description = "ARN of an existing IAM role to use as the Lambda execution role. If empty, a new role is created. A supplied role is used as-is (no policies are attached), so it must trust lambda.amazonaws.com and grant s3:ListAllMyBuckets plus the AWS managed policies AWSLambdaBasicExecutionRole and CloudWatchLambdaApplicationSignalsExecutionRolePolicy."
  default     = ""
}
