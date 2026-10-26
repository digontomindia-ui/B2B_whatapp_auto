import { Queue, QueueOptions } from "bullmq";
import { createRedisInstance } from "@/lib/redis";
import { IS_PRODUCTION, WHATSAPP_CONFIG } from "@/lib/env";

export const BROADCAST_QUEUE_NAME = "whatsapp-broadcast";

export interface BroadcastJobData {
  bulkJobId: string;
  bulkRecipientId: string;
  customerId: string;
  phoneId: string;
  type: "MESSAGE" | "TEMPLATE";
  content?: string;
  templateSnapshot?: {
    templateId?: string;
    templateName: string;
    language: string;
    components?: unknown[];
    variableConfigurations?: Record<string, unknown>;
  };
}

declare global {
  var broadcastQueueGlobal: Queue<BroadcastJobData> | undefined;
}

export function getBroadcastQueue(): Queue<BroadcastJobData> {
  if (!globalThis.broadcastQueueGlobal) {
    const queueOptions: QueueOptions = {
      connection: createRedisInstance("queue"),
      defaultJobOptions: {
        attempts: 6,
        backoff: {
          type: "whatsappBroadcastBackoff"
        },
        removeOnComplete: {
          age: 86400, // keep 24 hours
          count: 10000
        },
        removeOnFail: {
          age: 86400 * 3, // keep 3 days
          count: 10000
        }
      }
    };

    const q = new Queue<BroadcastJobData>(BROADCAST_QUEUE_NAME, queueOptions);
    q.on("error", (err) => {
      console.error("[BroadcastQueue] Redis error:", err.message);
    });

    if (!IS_PRODUCTION) {
      globalThis.broadcastQueueGlobal = q;
    }
    return q;
  }
  return globalThis.broadcastQueueGlobal;
}

export const broadcastQueue = getBroadcastQueue();

/**
 * Enqueue bulk recipients into BullMQ.
 * Uses deterministic job IDs (broadcast:${recipientId}) to prevent duplicates.
 */
export async function enqueueBroadcastRecipients(
  bulkJobId: string,
  type: "MESSAGE" | "TEMPLATE",
  recipients: Array<{
    id: string;
    customerId: string;
  }>,
  options?: {
    content?: string;
    templateSnapshot?: BroadcastJobData["templateSnapshot"];
    phoneId?: string;
  }
): Promise<number> {
  const queue = getBroadcastQueue();
  const phoneId = options?.phoneId || WHATSAPP_CONFIG.PHONE_ID;

  const jobs = recipients.map((r) => ({
    name: "send-broadcast-recipient",
    data: {
      bulkJobId,
      bulkRecipientId: r.id,
      customerId: r.customerId,
      phoneId,
      type,
      content: options?.content,
      templateSnapshot: options?.templateSnapshot
    },
    opts: {
      jobId: `broadcast-${r.id}`
    }
  }));

  if (jobs.length === 0) return 0;

  // Add in chunks of 1000 to keep Redis pipeline payload reasonable
  const chunkSize = 1000;
  for (let i = 0; i < jobs.length; i += chunkSize) {
    const chunk = jobs.slice(i, i + chunkSize);
    await queue.addBulk(chunk);
  }

  return jobs.length;
}
