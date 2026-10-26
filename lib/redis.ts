import Redis, { RedisOptions } from "ioredis";
import { REDIS_URL, IS_PRODUCTION } from "./env";

const defaultRedisUrl = REDIS_URL || "redis://localhost:6379";

export const defaultRedisOptions: RedisOptions = {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  lazyConnect: false,
  retryStrategy(times) {
    // Reconnect with exponential backoff capped at 3 seconds
    return Math.min(times * 100, 3000);
  }
};

export function createRedisInstance(name = "default"): Redis {
  const client = new Redis(defaultRedisUrl, defaultRedisOptions);

  client.on("error", (err) => {
    console.error(`[Redis:${name}] Connection error:`, err.message);
  });

  return client;
}

declare global {
  var redisGlobal: Redis | undefined;
}

const redis = globalThis.redisGlobal ?? createRedisInstance("shared");
if (!IS_PRODUCTION) {
  globalThis.redisGlobal = redis;
}

export default redis;
