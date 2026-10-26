export type ErrorCategory = "RATE_LIMIT" | "TRANSIENT" | "PERMANENT";

export interface ClassificationResult {
  category: ErrorCategory;
  isRetryable: boolean;
  code: string;
  message: string;
  suggestedDelayMs: number;
}

export const MAX_RATE_LIMIT_RETRIES = 3;
export const MAX_TRANSIENT_RETRIES = 5;

// Known Meta API permanent error codes that must never be retried
const PERMANENT_ERROR_CODES = new Set([
  "100", // Invalid parameter
  "131026", // Message undeliverable (not on WhatsApp)
  "131047", // Re-engagement message required (24h window closed)
  "131051", // Unsupported message type
  "131052", // Media download error
  "131053", // Media upload error
  "132000", // Template param count mismatch
  "132001", // Template does not exist
  "132005", // Template hydrated text too long
  "132007", // Template param format mismatch
  "132012", // Template paused or disabled
  "132015", // Template not found
  "133010", // Phone number is not registered
  "133004" // Account banned or restricted
]);

// Known Meta API rate limit error codes
const RATE_LIMIT_ERROR_CODES = new Set([
  "130429", // Cloud API message throughput limit reached
  "80007", // Rate limit issues
  "131048", // Spam rate limit hit
  "131056" // Pair-rate limit reached
]);

// Known transient server / network codes
const TRANSIENT_ERROR_CODES = new Set([
  "1", // Meta internal error
  "2", // Meta service temporarily unavailable
  "500",
  "502",
  "503",
  "504",
  "HTTP_500",
  "HTTP_502",
  "HTTP_503",
  "HTTP_504"
]);

/**
 * Calculates rate-limit retry delay:
 * Attempt 1: 1 minute (60s) + jitter
 * Attempt 2: 2 minutes (120s) + jitter
 * Attempt 3+: 5 minutes (300s) + jitter
 */
export function getRateLimitDelayMs(attempt: number): number {
  let baseMs: number;
  if (attempt <= 1) {
    baseMs = 60 * 1000; // 1 minute
  } else if (attempt === 2) {
    baseMs = 2 * 60 * 1000; // 2 minutes
  } else {
    baseMs = 5 * 60 * 1000; // 5 minutes
  }

  // Add jitter: ±10% to prevent thundering herd
  const jitterRange = baseMs * 0.1;
  const jitter = Math.floor(Math.random() * (jitterRange * 2) - jitterRange);
  return Math.max(1000, baseMs + jitter);
}

/**
 * Calculates exponential backoff with full jitter for transient network/server errors.
 * Base delay: 2,000ms. Doubles each attempt up to 30,000ms cap.
 */
export function getTransientDelayMs(attempt: number): number {
  const baseMs = Math.min(30000, 2000 * Math.pow(2, Math.max(0, attempt - 1)));
  // Full jitter: random factor between 0.75 and 1.25
  const jitter = baseMs * 0.25 * (Math.random() * 2 - 1);
  return Math.max(500, Math.round(baseMs + jitter));
}

/**
 * Categorize error from Meta API or HTTP transport to determine retry eligibility and delay.
 */
export function classifyMetaError(
  errorCode: string | number | undefined,
  errorMessage: string | undefined,
  statusCode?: number,
  attempt = 1
): ClassificationResult {
  const codeStr = String(errorCode ?? "").trim();
  const msgStr = String(errorMessage ?? "").toLowerCase();
  const status = statusCode ?? 0;

  // 1. Rate Limit Checks (Meta 130429, 80007, HTTP 429, or rate limit in message)
  const isRateLimit =
    RATE_LIMIT_ERROR_CODES.has(codeStr) ||
    status === 429 ||
    codeStr === "429" ||
    msgStr.includes("throughput limit") ||
    msgStr.includes("rate limit") ||
    msgStr.includes("too many requests");

  if (isRateLimit) {
    const isExhausted = attempt > MAX_RATE_LIMIT_RETRIES;
    return {
      category: "RATE_LIMIT",
      isRetryable: !isExhausted,
      code: codeStr || "130429",
      message: errorMessage || "Meta Cloud API throughput rate limit reached",
      suggestedDelayMs: isExhausted ? 0 : getRateLimitDelayMs(attempt)
    };
  }

  // 2. Permanent Checks (explicit error codes or HTTP 400/401/403/404)
  const isPermanent =
    PERMANENT_ERROR_CODES.has(codeStr) ||
    (status >= 400 && status < 500 && status !== 429) ||
    msgStr.includes("does not exist") ||
    msgStr.includes("not registered") ||
    msgStr.includes("customer service window closed") ||
    msgStr.includes("invalid parameter");

  if (isPermanent) {
    return {
      category: "PERMANENT",
      isRetryable: false,
      code: codeStr || `HTTP_${status || 400}`,
      message: errorMessage || "Permanent failure: message cannot be delivered",
      suggestedDelayMs: 0
    };
  }

  // 3. Transient Checks (Meta 1, 2, HTTP 5xx, or network timeouts)
  const isTransient =
    TRANSIENT_ERROR_CODES.has(codeStr) ||
    (status >= 500 && status <= 599) ||
    msgStr.includes("network") ||
    msgStr.includes("timeout") ||
    msgStr.includes("timed out") ||
    msgStr.includes("econnreset") ||
    msgStr.includes("etimedout") ||
    msgStr.includes("enotfound") ||
    msgStr.includes("fetch failed") ||
    msgStr.includes("temporarily unavailable") ||
    msgStr.includes("service unavailable");

  if (isTransient) {
    const isExhausted = attempt > MAX_TRANSIENT_RETRIES;
    return {
      category: "TRANSIENT",
      isRetryable: !isExhausted,
      code: codeStr || (status ? `HTTP_${status}` : "NETWORK_ERROR"),
      message:
        errorMessage ||
        "Transient network or server error occurred during send",
      suggestedDelayMs: isExhausted ? 0 : getTransientDelayMs(attempt)
    };
  }

  // 4. Default: If unknown, treat as transient up to max retries
  const defaultExhausted = attempt > MAX_TRANSIENT_RETRIES;
  return {
    category: "TRANSIENT",
    isRetryable: !defaultExhausted,
    code: codeStr || "UNKNOWN_ERROR",
    message: errorMessage || "Unexpected error occurred during send",
    suggestedDelayMs: defaultExhausted ? 0 : getTransientDelayMs(attempt)
  };
}
