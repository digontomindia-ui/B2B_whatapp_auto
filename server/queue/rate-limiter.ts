import redis from "@/lib/redis";

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local window = tonumber(ARGV[3])
local clearBefore = now - window

-- Remove expired entries older than the sliding window
redis.call('ZREMRANGEBYSCORE', key, 0, clearBefore)
local current = redis.call('ZCARD', key)

if current < limit then
    redis.call('ZADD', key, now, now .. '-' .. math.random(100000, 999999))
    redis.call('PEXPIRE', key, window + 2000)
    return 0
else
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    if #oldest > 0 then
        local oldestScore = tonumber(oldest[2])
        local waitMs = (oldestScore + window) - now
        if waitMs < 10 then waitMs = 10 end
        return waitMs
    else
        return 100
    end
end
`;

export interface RateLimitCheckResult {
  allowed: boolean;
  waitMs: number;
  isCooldown?: boolean;
}

/**
 * Checks and sets a cooldown on a phone number when Meta responds with 130429.
 */
export async function setPhoneCooldown(
  phoneId: string,
  durationSeconds: number
): Promise<void> {
  const key = `ratelimit:cooldown:${phoneId}`;
  await redis.set(key, "1", "EX", Math.max(1, durationSeconds));
}

/**
 * Checks if a phone number is currently in cooldown from Meta rate limiting.
 */
export async function isPhoneInCooldown(
  phoneId: string
): Promise<{ inCooldown: boolean; remainingMs: number }> {
  const key = `ratelimit:cooldown:${phoneId}`;
  const ttl = await redis.ttl(key);
  if (ttl > 0) {
    return { inCooldown: true, remainingMs: ttl * 1000 };
  }
  return { inCooldown: false, remainingMs: 0 };
}

/**
 * Attempt to acquire a rate limit slot for a WhatsApp phone number.
 * Enforces a global rate limit of 10 messages per second per phone number.
 */
export async function acquirePhoneRateLimit(
  phoneId: string,
  limit = 10,
  windowMs = 1000
): Promise<RateLimitCheckResult> {
  // 1. Check cooldown first
  const cooldown = await isPhoneInCooldown(phoneId);
  if (cooldown.inCooldown) {
    return {
      allowed: false,
      waitMs: cooldown.remainingMs,
      isCooldown: true
    };
  }

  // 2. Sliding window check in Redis
  const key = `ratelimit:phone:${phoneId}`;
  const now = Date.now();
  const waitMs = (await redis.eval(
    SLIDING_WINDOW_LUA,
    1,
    key,
    now,
    limit,
    windowMs
  )) as number;

  if (waitMs === 0) {
    return { allowed: true, waitMs: 0 };
  }

  return { allowed: false, waitMs, isCooldown: false };
}

/**
 * Helper that pauses until a rate limit slot is acquired, up to maxWaitMs.
 */
export async function waitForPhoneRateLimit(
  phoneId: string,
  limit = 10,
  windowMs = 1000,
  maxWaitMs = 10000
): Promise<boolean> {
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    const result = await acquirePhoneRateLimit(phoneId, limit, windowMs);
    if (result.allowed) {
      return true;
    }

    if (result.isCooldown) {
      // If in cooldown, do not spin-wait; caller should re-schedule
      return false;
    }

    const sleepMs = Math.min(Math.max(15, result.waitMs), 500);
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }

  return false;
}
