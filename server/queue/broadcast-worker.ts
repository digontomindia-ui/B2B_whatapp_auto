import { Worker, Job, UnrecoverableError } from "bullmq";
import { createRedisInstance } from "@/lib/redis";
import { IS_PRODUCTION } from "@/lib/env";
import prisma from "@/lib/prisma";
import { BulkJobStatus, MessageStatus } from "@prisma/client";
import { realtimeBroadcaster } from "@/server/realtime/broadcaster";
import {
  sendOutboundTextMessage,
  sendOutboundTemplateMessage,
  resolveCustomerTemplateVariable
} from "@/server/messages/service";
import { BROADCAST_QUEUE_NAME, BroadcastJobData } from "./broadcast-queue";
import {
  classifyMetaError,
  getRateLimitDelayMs,
  getTransientDelayMs
} from "./error-classifier";
import {
  waitForPhoneRateLimit,
  setPhoneCooldown,
  isPhoneInCooldown
} from "./rate-limiter";

export class RateLimitError extends Error {
  metaCategory = "RATE_LIMIT" as const;
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}

export class TransientError extends Error {
  metaCategory = "TRANSIENT" as const;
  constructor(message: string) {
    super(message);
    this.name = "TransientError";
  }
}

declare global {
  var broadcastWorkerGlobal: Worker<BroadcastJobData> | undefined;
}

/**
 * Checks if all recipients for a bulk message job are finished, and marks the job as complete.
 */
async function checkAndFinalizeJob(bulkJobId: string) {
  try {
    const job = await prisma.bulkMessageJob.findUnique({
      where: { id: bulkJobId },
      select: {
        id: true,
        totalRecipients: true,
        sentCount: true,
        failedCount: true,
        status: true
      }
    });

    if (!job) return;

    if (job.sentCount + job.failedCount >= job.totalRecipients) {
      const finalStatus =
        job.failedCount === 0
          ? BulkJobStatus.COMPLETED
          : job.sentCount > 0
            ? BulkJobStatus.PARTIAL
            : BulkJobStatus.FAILED;

      const completedJob = await prisma.bulkMessageJob.update({
        where: { id: bulkJobId },
        data: {
          status: finalStatus,
          queuedCount: 0,
          completedAt: new Date()
        }
      });

      realtimeBroadcaster.broadcast("BULK_JOB_UPDATED", completedJob);
    }
  } catch (err) {
    console.error(`[BroadcastWorker] Failed finalizing job ${bulkJobId}:`, err);
  }
}

/**
 * Resolve template component variables for an individual recipient.
 */
function resolveRecipientComponents(
  customer: Parameters<typeof resolveCustomerTemplateVariable>[0],
  snap: NonNullable<BroadcastJobData["templateSnapshot"]>
): unknown[] {
  let recipientComponents = snap.components || [];

  if (
    snap.variableConfigurations &&
    Object.keys(snap.variableConfigurations).length > 0
  ) {
    if (Array.isArray(snap.components) && snap.components.length > 0) {
      recipientComponents = snap.components.map((comp: unknown) => {
        const c = comp as Record<string, unknown>;
        const cType = String(c.type || "").toLowerCase();
        if (
          (cType === "body" || cType === "header") &&
          Array.isArray(c.parameters)
        ) {
          return {
            ...c,
            parameters: c.parameters.map((param: unknown, idx: number) => {
              const p = param as Record<string, unknown>;
              const varKey = cType === "header" ? "header_1" : String(idx + 1);
              const cfg =
                snap.variableConfigurations?.[varKey] ||
                snap.variableConfigurations?.[String(idx + 1)];
              if (cfg) {
                const val =
                  (cfg as { type?: string }).type === "static"
                    ? (cfg as { staticValue?: string; sample?: string })
                        .staticValue ||
                      (cfg as { sample?: string }).sample ||
                      ""
                    : resolveCustomerTemplateVariable(
                        customer,
                        cfg as Parameters<
                          typeof resolveCustomerTemplateVariable
                        >[1]
                      );
                return { ...p, text: val };
              }
              return p;
            })
          };
        }
        return c;
      });
    } else {
      const keys = Object.keys(snap.variableConfigurations)
        .filter((k) => !k.startsWith("header_"))
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

      const parameters = keys.map((k) => {
        const cfg = snap.variableConfigurations![k] as {
          type?: string;
          staticValue?: string;
          sample?: string;
        };
        const val =
          cfg.type === "static"
            ? cfg.staticValue || cfg.sample || ""
            : resolveCustomerTemplateVariable(
                customer,
                cfg as Parameters<typeof resolveCustomerTemplateVariable>[1]
              );
        return { type: "text", text: val };
      });

      const headerCfg = snap.variableConfigurations["header_1"] as
        | {
            type?: string;
            staticValue?: string;
            sample?: string;
          }
        | undefined;
      const newComps: unknown[] = [];
      if (headerCfg) {
        const hVal =
          headerCfg.type === "static"
            ? headerCfg.staticValue || headerCfg.sample || ""
            : resolveCustomerTemplateVariable(
                customer,
                headerCfg as Parameters<
                  typeof resolveCustomerTemplateVariable
                >[1]
              );
        newComps.push({
          type: "header",
          parameters: [{ type: "text", text: hVal }]
        });
      }
      if (parameters.length > 0) {
        newComps.push({ type: "body", parameters });
      }
      recipientComponents = newComps;
    }
  }

  return recipientComponents;
}

/**
 * Core processor for individual broadcast recipient jobs.
 */
export async function processBroadcastJob(
  job: Job<BroadcastJobData>
): Promise<void> {
  const { data } = job;
  const attempt = job.attemptsMade + 1;

  // 1. Enforce global rate limit of 10 msg/s per WhatsApp phone number
  const rateLimitOk = await waitForPhoneRateLimit(
    data.phoneId,
    10,
    1000,
    10000
  );
  if (!rateLimitOk) {
    const cooldown = await isPhoneInCooldown(data.phoneId);
    if (cooldown.inCooldown) {
      throw new RateLimitError(
        `WhatsApp phone ${data.phoneId} in cooldown from Meta rate limit (${Math.ceil(cooldown.remainingMs / 1000)}s remaining)`
      );
    }
  }

  // 2. Fetch recipient record and check idempotency
  const recipient = await prisma.bulkMessageRecipient.findUnique({
    where: { id: data.bulkRecipientId },
    include: { customer: true }
  });

  if (!recipient) {
    console.warn(
      `[BroadcastWorker] Recipient ${data.bulkRecipientId} not found, skipping.`
    );
    return;
  }

  // If already sent or delivered via webhook or previous attempt, avoid duplicate processing
  if (
    recipient.status === MessageStatus.SENT ||
    recipient.status === MessageStatus.DELIVERED ||
    recipient.status === MessageStatus.READ
  ) {
    return;
  }

  // Pre-check: If message already exists with metaMessageId, Meta already accepted it
  const existingMessage = await prisma.message.findFirst({
    where: { bulkRecipientId: data.bulkRecipientId }
  });

  if (
    existingMessage?.metaMessageId ||
    existingMessage?.status === MessageStatus.SENT ||
    existingMessage?.status === MessageStatus.DELIVERED ||
    existingMessage?.status === MessageStatus.READ
  ) {
    await prisma.bulkMessageRecipient.update({
      where: { id: recipient.id },
      data: {
        status: MessageStatus.SENT,
        messageId: existingMessage.id,
        sentAt: existingMessage.sentAt || new Date()
      }
    });
    await prisma.bulkMessageJob.update({
      where: { id: data.bulkJobId },
      data: {
        sentCount: { increment: 1 },
        queuedCount: { decrement: 1 }
      }
    });
    realtimeBroadcaster.broadcast("BULK_RECIPIENT_UPDATED", {
      bulkJobId: data.bulkJobId,
      recipientId: recipient.id,
      status: MessageStatus.SENT
    });
    await checkAndFinalizeJob(data.bulkJobId);
    return;
  }

  // 3. Ensure BulkMessageJob status is RUNNING
  await prisma.bulkMessageJob.updateMany({
    where: { id: data.bulkJobId, status: BulkJobStatus.PENDING },
    data: { status: BulkJobStatus.RUNNING, startedAt: new Date() }
  });

  // 4. Mark recipient as SENDING
  await prisma.bulkMessageRecipient.update({
    where: { id: recipient.id },
    data: { status: MessageStatus.SENDING }
  });

  // 5. Dispatch message via existing WhatsApp integration
  try {
    let resultingMsg;

    if (data.type === "MESSAGE" && data.content) {
      resultingMsg = await sendOutboundTextMessage({
        customerId: recipient.customerId,
        text: data.content,
        bulkJobId: data.bulkJobId,
        bulkRecipientId: recipient.id
      });
    } else if (data.type === "TEMPLATE" && data.templateSnapshot) {
      const snap = data.templateSnapshot;
      const recipientComponents = resolveRecipientComponents(
        recipient.customer,
        snap
      );

      resultingMsg = await sendOutboundTemplateMessage({
        customerId: recipient.customerId,
        templateId: snap.templateId,
        templateName: snap.templateName,
        language: snap.language,
        components: recipientComponents,
        bulkJobId: data.bulkJobId,
        bulkRecipientId: recipient.id
      });
    }

    if (resultingMsg?.status === MessageStatus.SENT) {
      // Success! Update DB and job counters
      await prisma.bulkMessageRecipient.update({
        where: { id: recipient.id },
        data: {
          status: MessageStatus.SENT,
          messageId: resultingMsg.id,
          sentAt: new Date(),
          errorCode: null,
          errorMessage: null
        }
      });

      await prisma.bulkMessageJob.update({
        where: { id: data.bulkJobId },
        data: {
          sentCount: { increment: 1 },
          queuedCount: { decrement: 1 }
        }
      });

      realtimeBroadcaster.broadcast("BULK_RECIPIENT_UPDATED", {
        bulkJobId: data.bulkJobId,
        recipientId: recipient.id,
        status: MessageStatus.SENT
      });

      await checkAndFinalizeJob(data.bulkJobId);
      return;
    }

    // Message sending was rejected by Meta API
    const errorCode = resultingMsg?.errorCode || "META_SEND_FAILED";
    const errorMessage =
      resultingMsg?.errorMessage || "Failed to deliver message";

    await handleFailedSend(
      job,
      recipient.id,
      data.bulkJobId,
      data.phoneId,
      errorCode,
      errorMessage,
      attempt
    );
  } catch (err: unknown) {
    if (
      err instanceof UnrecoverableError ||
      err instanceof RateLimitError ||
      err instanceof TransientError
    ) {
      throw err;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    const errorCode = (err as { code?: string })?.code || "EXCEPTION";
    await handleFailedSend(
      job,
      recipient.id,
      data.bulkJobId,
      data.phoneId,
      errorCode,
      errorMsg,
      attempt
    );
  }
}

/**
 * Handle failed send with error classification, exponential backoff, rate-limit cooldown, and permanent fail.
 */
async function handleFailedSend(
  job: Job<BroadcastJobData>,
  recipientId: string,
  bulkJobId: string,
  phoneId: string,
  errorCode: string,
  errorMessage: string,
  attempt: number
) {
  const classification = classifyMetaError(
    errorCode,
    errorMessage,
    undefined,
    attempt
  );

  if (classification.category === "RATE_LIMIT") {
    // Set cooldown in Redis for this phone number
    await setPhoneCooldown(
      phoneId,
      Math.ceil(classification.suggestedDelayMs / 1000)
    );

    if (!classification.isRetryable) {
      // Rate limit retries exhausted: Mark permanently failed
      await markRecipientFailed(
        recipientId,
        bulkJobId,
        classification.code,
        classification.message
      );
      throw new UnrecoverableError(
        `Meta rate limit retries exhausted: ${classification.message}`
      );
    }

    // Update recipient with current error context while retaining retryable state
    await prisma.bulkMessageRecipient.update({
      where: { id: recipientId },
      data: {
        errorCode: classification.code,
        errorMessage: `Rate limit hit (attempt ${attempt}). Retrying...`
      }
    });

    throw new RateLimitError(classification.message);
  }

  if (classification.category === "PERMANENT") {
    // Permanent failure: Do NOT retry
    await markRecipientFailed(
      recipientId,
      bulkJobId,
      classification.code,
      classification.message
    );
    throw new UnrecoverableError(
      `Permanent error (no retry): ${classification.message}`
    );
  }

  // Transient network / server error
  if (!classification.isRetryable) {
    // Retries exhausted
    await markRecipientFailed(
      recipientId,
      bulkJobId,
      classification.code,
      classification.message
    );
    throw new UnrecoverableError(
      `Transient retries exhausted: ${classification.message}`
    );
  }

  await prisma.bulkMessageRecipient.update({
    where: { id: recipientId },
    data: {
      errorCode: classification.code,
      errorMessage: `Transient error (attempt ${attempt}). Retrying...`
    }
  });

  throw new TransientError(classification.message);
}

/**
 * Permanently mark a recipient as FAILED and update bulk job counters.
 */
async function markRecipientFailed(
  recipientId: string,
  bulkJobId: string,
  errorCode: string,
  errorMessage: string
) {
  await prisma.bulkMessageRecipient.update({
    where: { id: recipientId },
    data: {
      status: MessageStatus.FAILED,
      errorCode,
      errorMessage,
      failedAt: new Date()
    }
  });

  await prisma.bulkMessageJob.update({
    where: { id: bulkJobId },
    data: {
      failedCount: { increment: 1 },
      queuedCount: { decrement: 1 }
    }
  });

  realtimeBroadcaster.broadcast("BULK_RECIPIENT_UPDATED", {
    bulkJobId,
    recipientId,
    status: MessageStatus.FAILED
  });

  await checkAndFinalizeJob(bulkJobId);
}

/**
 * Starts the singleton BullMQ Broadcast Worker.
 */
export function startBroadcastWorker(): Worker<BroadcastJobData> {
  if (globalThis.broadcastWorkerGlobal) {
    return globalThis.broadcastWorkerGlobal;
  }

  const worker = new Worker<BroadcastJobData>(
    BROADCAST_QUEUE_NAME,
    async (job) => {
      await processBroadcastJob(job);
    },
    {
      connection: createRedisInstance("worker"),
      // Enforce 10 messages per second rate limit on BullMQ
      limiter: {
        max: 10,
        duration: 1000
      },
      concurrency: 5,
      settings: {
        backoffStrategy(attemptsMade: number, _type?: string, err?: Error) {
          const isRateLimit =
            (err as { metaCategory?: string })?.metaCategory === "RATE_LIMIT" ||
            err?.name === "RateLimitError" ||
            err?.message?.includes("130429") ||
            err?.message?.toLowerCase().includes("rate limit");

          if (isRateLimit) {
            return getRateLimitDelayMs(attemptsMade);
          }
          return getTransientDelayMs(attemptsMade);
        }
      }
    }
  );

  worker.on("failed", (job, err) => {
    if (job) {
      console.warn(
        `[BroadcastWorker] Job ${job.id} attempt ${job.attemptsMade} failed: ${err.message}`
      );
    }
  });

  worker.on("error", (err) => {
    console.error("[BroadcastWorker] Error:", err.message);
  });

  if (!IS_PRODUCTION) {
    globalThis.broadcastWorkerGlobal = worker;
  }

  return worker;
}

/**
 * Gracefully close worker on shutdown.
 */
export async function closeBroadcastWorker(): Promise<void> {
  if (globalThis.broadcastWorkerGlobal) {
    await globalThis.broadcastWorkerGlobal.close();
    globalThis.broadcastWorkerGlobal = undefined;
  }
}
