import { DEFAULT_NOTIFICATION_PREFERENCES } from "../../shared/contracts";
import type {
  NotificationPreferences,
  PushDeviceSummary,
} from "../../shared/contracts";
import type {
  AllowlistStorePort,
  JobQueuePort,
  PushSubscriptionStorePort,
  StoredPushSubscription,
  SyncJournalPort,
} from "../ports";
import { planReminderOrchestrationJobs } from "./executive-brain";

/* ============================================================================
 * Pure-Port Per-User Reminder Rescheduler & Safe Device Projection
 * ZERO node:* / ZERO adapters / ZERO process / ZERO Buffer.
 * ========================================================================== */

export interface ReminderSchedulerDeps {
  readonly journalStore: SyncJournalPort;
  readonly allowlistStore: AllowlistStorePort;
  readonly pushStore: PushSubscriptionStorePort;
  readonly jobQueue: JobQueuePort;
}

export function resolveEffectiveUserPreferences(
  devices: readonly StoredPushSubscription[],
): NotificationPreferences {
  const latest = devices[0];
  if (!latest) {
    return {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      quietHours: { ...DEFAULT_NOTIFICATION_PREFERENCES.quietHours },
    };
  }
  return {
    ...latest.preferences,
    quietHours: { ...latest.preferences.quietHours },
  };
}

export function toPushDeviceSummary(
  sub: StoredPushSubscription,
): PushDeviceSummary {
  let endpointHost = "push-service";
  try {
    endpointHost = new URL(sub.endpoint).host || endpointHost;
  } catch {
    // Keep safe fallback label
  }

  return {
    deviceId: sub.deviceId,
    deviceLabel: sub.deviceLabel,
    appOrigin: sub.appOrigin,
    vapidPublicKey: sub.vapidPublicKey,
    preferences: sub.preferences,
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
    lastSuccessAt: sub.lastSuccessAt,
    failureCount: sub.failureCount,
    endpointHost,
  };
}

export async function cancelScheduledRemindersForUser(
  jobQueue: JobQueuePort,
  userId: string,
): Promise<number> {
  const [c1, c2, c3] = await Promise.all([
    jobQueue.cancelUserJobs(userId, "orchestrate.course_reminder"),
    jobQueue.cancelUserJobs(userId, "orchestrate.tutoring_reminder"),
    jobQueue.cancelUserJobs(userId, "orchestrate.deadline_alert"),
  ]);
  return c1 + c2 + c3;
}

/**
 * Recomputes and upserts all upcoming Stage-1 reminder jobs (`course`, `tutoring`,
 * `deadline`) strictly inside a single `userId`'s isolated personal vault.
 */
export async function syncUserRemindersForUser(
  deps: ReminderSchedulerDeps,
  userId: string,
  nowMs = Date.now(),
): Promise<number> {
  if (!deps.allowlistStore.isUserActive(userId)) {
    await deps.jobQueue.cancelUserJobs(userId);
    return 0;
  }

  const devices = await deps.pushStore.listByUser(userId);
  const enabledDevices = devices.filter((sub) => sub.preferences.enabled);

  if (enabledDevices.length === 0) {
    await cancelScheduledRemindersForUser(deps.jobQueue, userId);
    return 0;
  }

  const effectivePreferences = resolveEffectiveUserPreferences(enabledDevices);
  const vault = await deps.journalStore.getUserVaultSnapshot(userId);
  const plannedJobs = planReminderOrchestrationJobs({
    userId,
    vault,
    preferences: effectivePreferences,
    nowMs,
  });

  for (const job of plannedJobs) {
    await deps.jobQueue.enqueue(job.jobName, job.payload, {
      dedupeKey: job.dedupeKey,
      userId,
      delayMs: job.delayMs,
    });
  }

  return plannedJobs.length;
}
