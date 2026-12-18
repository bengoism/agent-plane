import { Data } from "effect";

export class AuthError extends Data.TaggedError("AuthError") {}
export class ForbiddenError extends Data.TaggedError("ForbiddenError") {}
export class NotFoundError extends Data.TaggedError("NotFoundError") {}
export class ValidationError extends Data.TaggedError("ValidationError")<{
  message: "Invalid request" | "Invalid JSON" | "Invalid filter" | "Invalid event cursor"
    | "Environment unavailable" | "Invalid eval group" | "Unconfigured MCP URL" | "Webhook signing unavailable";
}> {}
export class OpenAIPolicyError extends Data.TaggedError("OpenAIPolicyError")<{
  message: "OpenAI requires a new run after shell changes"
    | "OpenAI shell requires unrestricted egress"
    | "OpenAI requires HTTPS Streamable HTTP MCP without extra headers";
}> {}

export class GooglePolicyError extends Data.TaggedError("GooglePolicyError")<{
  message: "Google requires shell access or at least one MCP server"
    | "Google requires lowercase MCP names and Streamable HTTP over HTTPS"
    | "Google does not support extra MCP headers securely"
    | "Start a new Google run after changing shell access";
}> {}
export class ContentTypeError extends Data.TaggedError("ContentTypeError") {}
export class PayloadTooLargeError extends Data.TaggedError("PayloadTooLargeError") {}
export class ConflictError extends Data.TaggedError("ConflictError")<{
  message: "No resumable session" | "Run is not active" | "Environment already exists" | "Project already exists" | "Project changed, retry"
    | "Managed run is active" | "Managed cleanup pending";
}> {}
export class CapacityError extends Data.TaggedError("CapacityError") {}
export class UnavailableError extends Data.TaggedError("UnavailableError")<{
  message: "Harness unavailable" | "Shutting down";
}> {}
export class StorageError extends Data.TaggedError("StorageError") {}
export class WebhookSsrfError extends Data.TaggedError("WebhookSsrfError") {}
export class WebhookDeliveryError extends Data.TaggedError("WebhookDeliveryError") {}
export class HarnessError extends Data.TaggedError("HarnessError") {}
export class McpProxyError extends Data.TaggedError("McpProxyError") {}
export class BudgetExceededError extends Data.TaggedError("BudgetExceededError") {}
export class RunTimeoutError extends Data.TaggedError("RunTimeoutError") {}
export class RunCancelledError extends Data.TaggedError("RunCancelledError") {}
export class ProvisionError extends Data.TaggedError("ProvisionError")<{ message: string }> {}
export class MonthlyBudgetExceededError extends Data.TaggedError("MonthlyBudgetExceededError") {}
export class ProviderUnavailableError extends Data.TaggedError("ProviderUnavailableError") {}
export class CryptoError extends Data.TaggedError("CryptoError") {}
