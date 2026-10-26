import {
  BulkJobStatus,
  BulkJobType,
  CustomerState,
  MessageStatus
} from "@prisma/client";
import prisma from "@/lib/prisma";
import { realtimeBroadcaster } from "@/server/realtime/broadcaster";
import { enqueueBroadcastRecipients } from "@/server/queue/broadcast-queue";

export async function createBulkMessageJob({
  type,
  title,
  content,
  templateId,
  templateName,
  language = "en",
  components = [],
  customerIds,
  groupIds,
  statuses,
  targetMode = "CUSTOM",
  assignedStaffId,
  variableConfigurations,
  allowOverrideBlocked = false,
  adminId,
  createdByAdminId
}: {
  type: "MESSAGE" | "TEMPLATE";
  title?: string;
  content?: string;
  templateId?: string;
  templateName?: string;
  language?: string;
  components?: unknown[];
  customerIds?: string[];
  groupIds?: string[];
  statuses?: ("HOT" | "WARM" | "COLD")[];
  targetMode?: "ALL" | "CUSTOM" | "GROUPS" | "STATUS";
  assignedStaffId?: string;
  variableConfigurations?: Record<string, unknown>;
  allowOverrideBlocked?: boolean;
  adminId?: string;
  createdByAdminId?: string;
}) {
  const where: Record<string, unknown> = {};

  if (assignedStaffId) {
    where.assignedStaffId = assignedStaffId;
  }

  if (targetMode === "CUSTOM") {
    if (!customerIds || customerIds.length === 0) {
      throw new Error("No customer recipients selected for custom broadcast");
    }
    where.id = { in: customerIds };
  } else if (targetMode === "GROUPS") {
    if (!groupIds || groupIds.length === 0) {
      throw new Error("No groups selected for broadcast");
    }
    where.groupId = { in: groupIds };
  } else if (targetMode === "STATUS") {
    if (!statuses || statuses.length === 0) {
      throw new Error("No lead statuses selected for broadcast");
    }
    where.status = { in: statuses };
  }

  // 1. Fetch customers to categorize eligibility
  const customers = await prisma.customer.findMany({
    where,
    select: { id: true, state: true, normalizedPhone: true }
  });

  const blockedCount = customers.filter(
    (c) => c.state === CustomerState.BLOCKED
  ).length;
  const optedOutCount = customers.filter(
    (c) => c.state === CustomerState.OPTED_OUT
  ).length;

  const eligibleCustomers = allowOverrideBlocked
    ? customers
    : customers.filter((c) => c.state === CustomerState.ACTIVE);

  if (eligibleCustomers.length === 0) {
    throw new Error(
      `All ${customers.length} selected recipients are blocked (${blockedCount}) or opted-out (${optedOutCount}).`
    );
  }

  const jobType =
    type === "MESSAGE" ? BulkJobType.MESSAGE : BulkJobType.TEMPLATE;
  const total = eligibleCustomers.length;

  // 2. Create Bulk Job and Recipients in Prisma transaction
  const bulkJob = await prisma.$transaction(async (tx) => {
    const job = await tx.bulkMessageJob.create({
      data: {
        type: jobType,
        status: BulkJobStatus.PENDING,
        title:
          title ||
          `${type === "MESSAGE" ? "Text Broadcast" : `Template: ${templateName}`} (${total} recipients)`,
        content: content || null,
        templateSnapshot: templateName
          ? JSON.parse(
              JSON.stringify({
                templateId,
                templateName,
                language,
                components,
                variableConfigurations
              })
            )
          : undefined,
        createdByAdminId: createdByAdminId || adminId || null,
        totalRecipients: total,
        queuedCount: total,
        rawMetadata: {
          targetMode,
          groupIds: groupIds || [],
          statuses: statuses || []
        }
      }
    });

    await tx.bulkMessageRecipient.createMany({
      data: eligibleCustomers.map((c) => ({
        bulkJobId: job.id,
        customerId: c.id,
        status: MessageStatus.QUEUED
      }))
    });

    return job;
  });

  realtimeBroadcaster.broadcast("BULK_JOB_CREATED", bulkJob);

  // 3. Fetch recipient records with IDs to enqueue into BullMQ
  const recipients = await prisma.bulkMessageRecipient.findMany({
    where: { bulkJobId: bulkJob.id },
    select: { id: true, customerId: true }
  });

  // 4. Enqueue into BullMQ queue with rate-limited worker (10 msg/sec per phone number)
  await enqueueBroadcastRecipients(bulkJob.id, type, recipients, {
    content: content || undefined,
    templateSnapshot: templateName
      ? {
          templateId,
          templateName,
          language,
          components,
          variableConfigurations
        }
      : undefined
  });

  return {
    job: bulkJob,
    stats: {
      totalSelected: customers.length,
      eligible: eligibleCustomers.length,
      blocked: blockedCount,
      optedOut: optedOutCount
    }
  };
}

export async function getBulkJob(id: string) {
  return prisma.bulkMessageJob.findUniqueOrThrow({
    where: { id },
    include: {
      recipients: {
        take: 100,
        include: {
          customer: {
            select: {
              id: true,
              customName: true,
              whatsappName: true,
              normalizedPhone: true
            }
          }
        }
      }
    }
  });
}

export async function listBulkJobs(page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [total, jobs] = await Promise.all([
    prisma.bulkMessageJob.count(),
    prisma.bulkMessageJob.findMany({
      skip,
      take: limit,
      orderBy: { createdAt: "desc" }
    })
  ]);

  return {
    jobs,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit)
    }
  };
}
