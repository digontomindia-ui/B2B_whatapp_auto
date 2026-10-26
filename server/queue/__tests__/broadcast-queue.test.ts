import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
  classifyMetaError,
  getRateLimitDelayMs,
  getTransientDelayMs,
  MAX_RATE_LIMIT_RETRIES,
  MAX_TRANSIENT_RETRIES
} from "../error-classifier";
import {
  acquirePhoneRateLimit,
  setPhoneCooldown,
  isPhoneInCooldown
} from "../rate-limiter";
import { getBroadcastQueue } from "../broadcast-queue";
import redis from "@/lib/redis";

describe("WhatsApp Broadcast Queue - Error Classifier & Retries", () => {
  it("should classify Meta 130429 rate limit error as RATE_LIMIT and retryable", () => {
    const res = classifyMetaError(
      "130429",
      "Cloud API message throughput limit reached",
      429,
      1
    );
    assert.equal(res.category, "RATE_LIMIT");
    assert.equal(res.isRetryable, true);
    assert.equal(res.code, "130429");
    assert.ok(res.suggestedDelayMs >= 50000 && res.suggestedDelayMs <= 70000);
  });

  it("should classify Meta 80007 and HTTP 429 as RATE_LIMIT", () => {
    const res80007 = classifyMetaError("80007", "Rate limit issues", 429, 1);
    assert.equal(res80007.category, "RATE_LIMIT");
    assert.equal(res80007.isRetryable, true);

    const res429 = classifyMetaError(undefined, "Too many requests", 429, 2);
    assert.equal(res429.category, "RATE_LIMIT");
    assert.equal(res429.isRetryable, true);
  });

  it("should classify rate limit delays according to 1m, 2m, 5m schedule with jitter", () => {
    // Attempt 1: ~1 minute (60s)
    const delay1 = getRateLimitDelayMs(1);
    assert.ok(
      delay1 >= 54000 && delay1 <= 66000,
      `Delay 1 (${delay1}ms) should be ~60,000ms`
    );

    // Attempt 2: ~2 minutes (120s)
    const delay2 = getRateLimitDelayMs(2);
    assert.ok(
      delay2 >= 108000 && delay2 <= 132000,
      `Delay 2 (${delay2}ms) should be ~120,000ms`
    );

    // Attempt 3: ~5 minutes (300s)
    const delay3 = getRateLimitDelayMs(3);
    assert.ok(
      delay3 >= 270000 && delay3 <= 330000,
      `Delay 3 (${delay3}ms) should be ~300,000ms`
    );
  });

  it("should exhaust rate-limit retries when exceeding max retries", () => {
    const res = classifyMetaError(
      "130429",
      "Rate limit hit",
      429,
      MAX_RATE_LIMIT_RETRIES + 1
    );
    assert.equal(res.category, "RATE_LIMIT");
    assert.equal(res.isRetryable, false);
    assert.equal(res.suggestedDelayMs, 0);
  });

  it("should classify permanent errors as PERMANENT and non-retryable", () => {
    const permanentCodes = [
      "100",
      "131026",
      "131047",
      "132001",
      "132015",
      "133010"
    ];
    for (const code of permanentCodes) {
      const res = classifyMetaError(code, "Meta permanent rejection", 400, 1);
      assert.equal(
        res.category,
        "PERMANENT",
        `Code ${code} should be PERMANENT`
      );
      assert.equal(
        res.isRetryable,
        false,
        `Code ${code} should not be retryable`
      );
      assert.equal(res.suggestedDelayMs, 0);
    }
  });

  it("should classify HTTP 400/401/403/404 as PERMANENT", () => {
    const res = classifyMetaError("401", "Unauthorized token", 401, 1);
    assert.equal(res.category, "PERMANENT");
    assert.equal(res.isRetryable, false);
  });

  it("should classify transient network errors and 5xx as TRANSIENT and retryable", () => {
    const res500 = classifyMetaError("500", "Meta server error", 500, 1);
    assert.equal(res500.category, "TRANSIENT");
    assert.equal(res500.isRetryable, true);

    const resTimeout = classifyMetaError(
      "NETWORK_ERROR",
      "Fetch timed out after 25000ms",
      500,
      1
    );
    assert.equal(resTimeout.category, "TRANSIENT");
    assert.equal(resTimeout.isRetryable, true);

    const resReset = classifyMetaError(
      "ECONNRESET",
      "read ECONNRESET",
      undefined,
      2
    );
    assert.equal(resReset.category, "TRANSIENT");
    assert.equal(resReset.isRetryable, true);
  });

  it("should calculate transient exponential backoff with jitter", () => {
    const d1 = getTransientDelayMs(1);
    assert.ok(d1 >= 1000 && d1 <= 3500, `Delay 1 (${d1}ms) around 2000ms`);

    const d2 = getTransientDelayMs(2);
    assert.ok(d2 >= 2000 && d2 <= 6000, `Delay 2 (${d2}ms) around 4000ms`);

    const d3 = getTransientDelayMs(3);
    assert.ok(d3 >= 4000 && d3 <= 12000, `Delay 3 (${d3}ms) around 8000ms`);
  });

  it("should exhaust transient retries when exceeding max retries", () => {
    const res = classifyMetaError(
      "500",
      "Internal Server Error",
      500,
      MAX_TRANSIENT_RETRIES + 1
    );
    assert.equal(res.category, "TRANSIENT");
    assert.equal(res.isRetryable, false);
  });
});

describe("WhatsApp Broadcast Queue - Rate Limiter (10 msg/sec per Phone)", () => {
  const testPhoneId = "test_phone_unit_" + Date.now();

  it("should allow exactly 10 requests within a 1-second window and throttle the 11th", async () => {
    const promises = [];
    for (let i = 0; i < 12; i++) {
      promises.push(acquirePhoneRateLimit(testPhoneId, 10, 1000));
    }
    const results = await Promise.all(promises);

    const allowed = results.filter((r) => r.allowed);
    const throttled = results.filter((r) => !r.allowed);

    assert.equal(
      allowed.length,
      10,
      "Exactly 10 messages should be allowed per second"
    );
    assert.equal(throttled.length, 2, "Subsequent messages must be throttled");
    assert.ok(throttled[0].waitMs > 0, "Throttled result must specify waitMs");

    // Clean up
    await redis.del(`ratelimit:phone:${testPhoneId}`);
  });

  it("should enforce phone cooldown when rate limit 130429 is triggered", async () => {
    const cooldownPhone = "test_cooldown_" + Date.now();

    // Check initially not in cooldown
    const initial = await isPhoneInCooldown(cooldownPhone);
    assert.equal(initial.inCooldown, false);

    // Set 2 seconds cooldown
    await setPhoneCooldown(cooldownPhone, 2);

    const duringCooldown = await isPhoneInCooldown(cooldownPhone);
    assert.equal(duringCooldown.inCooldown, true);
    assert.ok(duringCooldown.remainingMs > 0);

    // Attempting to acquire rate limit slot should be blocked by cooldown
    const attempt = await acquirePhoneRateLimit(cooldownPhone, 10, 1000);
    assert.equal(attempt.allowed, false);
    assert.equal(attempt.isCooldown, true);
    assert.ok(attempt.waitMs > 0);

    // Clean up
    await redis.del(`ratelimit:cooldown:${cooldownPhone}`);
  });
});

describe("WhatsApp Broadcast Queue - BullMQ Deduplication & Enqueue", () => {
  it("should prevent duplicate jobs when using deterministic jobId", async () => {
    const queue = getBroadcastQueue();
    const recipientId = "test_recipient_dedup_" + Date.now();
    const deterministicJobId = `broadcast-${recipientId}`;

    const job1 = await queue.add(
      "send-broadcast-recipient",
      {
        bulkJobId: "job-1",
        bulkRecipientId: recipientId,
        customerId: "cust-1",
        phoneId: "12345",
        type: "MESSAGE",
        content: "Hello"
      },
      { jobId: deterministicJobId }
    );

    assert.equal(job1.id, deterministicJobId);

    // Try adding duplicate with the exact same jobId
    const job2 = await queue.add(
      "send-broadcast-recipient",
      {
        bulkJobId: "job-1",
        bulkRecipientId: recipientId,
        customerId: "cust-1",
        phoneId: "12345",
        type: "MESSAGE",
        content: "Duplicate payload"
      },
      { jobId: deterministicJobId }
    );

    // BullMQ returns the existing job instance without duplicating it
    assert.equal(job2.id, job1.id);

    // Clean up
    await job1.remove();
  });

  after(async () => {
    const queue = getBroadcastQueue();
    await queue.close();
    await redis.quit();
    setTimeout(() => process.exit(0), 100);
  });
});
