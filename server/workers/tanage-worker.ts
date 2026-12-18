import type {
  DeclarativePushKind,
  PillarTabId,
  ServerExecutiveDigest,
} from "../../shared/contracts";
import { hashEndpoint16 } from "../adapters/job-id-normalizer";
import {
  VIETNAM_TIMEZONE,
  buildCourseReminderDedupeKey,
  buildDeadlineAlertDedupeKey,
  buildPomodoroAlarmDedupeKey,
  buildTutoringReminderDedupeKey,
  buildWeeklyDigestDedupeKey,
  composeDeclarativePushEnvelope,
  computeUserExecutiveDigest,
  getVietnamWeekKey,
  resolveCourseStartTimeHm,
  revalidateReminderJustInTime,
} from "../domain/executive-brain";
import {
  resolveEffectiveUserPreferences,
  syncUserRemindersForUser,
} from "../domain/reminder-scheduler";
import { createNoopErrorTracker, createNoopLogger } from "../ports";
import type {
  AllowlistStorePort,
  AuthGatewayPort,
  ErrorTrackerPort,
  JobQueuePort,
  LoggerPort,
  MediaVaultPort,
  PushGatewayPort,
  PushSubscriptionStorePort,
  PushUrgency,
  RateLimiterPort,
  StoredPushSubscription,
  SyncJournalPort,
  SystemHealthPort,
} from "../ports";

const SEVEN_DAYS_MS = 7 * 86_400_000;
const WORKER_HEARTBEAT_INTERVAL_MS = 45_000;

const TAB_LABELS_VI: Readonly<Record<PillarTabId, string>> = {
  routine: "Nhịp sống",
  schedule: "Lịch trình",
  academics: "Học vụ",
  tutoring: "Dạy thêm",
  codelab: "Lịch trình",
};

export interface TanageWorkerDeps {
  readonly journalStore: SyncJournalPort;
  readonly allowlistStore: AllowlistStorePort;
  readonly authGateway: AuthGatewayPort;
  readonly pushStore: PushSubscriptionStorePort;
  readonly pushGateway: PushGatewayPort;
  readonly jobQueue: JobQueuePort;
  readonly rateLimiter: RateLimiterPort;
  readonly mediaVault?: MediaVaultPort;
  readonly systemHealth?: SystemHealthPort;
  readonly logger?: LoggerPort;
  readonly errorTracker?: ErrorTrackerPort;
  readonly buildSha?: string;
}

export interface TanageWorkerController {
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface FanOutContent {
  readonly kind: DeclarativePushKind;
  readonly targetTab: PillarTabId;
  readonly targetPath?: string;
  readonly title: string;
  readonly body: string;
  readonly eventId: string;
  readonly entityId?: string;
  readonly tag?: string;
  readonly appBadge?: number;
  readonly topicSeed?: string;
  readonly ttlSeconds: number;
  readonly urgency: PushUrgency;
}

function formatVndShortVi(amount: number): string {
  const safe = Math.max(0, Math.round(amount));
  if (safe >= 1_000_000) {
    const tr = safe / 1_000_000;
    return `${tr % 1 === 0 ? tr.toFixed(0) : tr.toFixed(2).replace(/0$/, "")}tr`;
  }
  if (safe >= 1_000) {
    return `${Math.round(safe / 1_000)}k`;
  }
  return `${safe}đ`;
}

function formatWeeklyDigestBody(digest: ServerExecutiveDigest): string {
  const parts: string[] = [
    `Tuần ${digest.weekRangeLabel}: chi ${formatVndShortVi(digest.totalSpentWeek)}`,
    `tập trung ${digest.focusMinutesWeek}p`,
  ];

  if (digest.atRiskCourses.length > 0) {
    parts.push(`${digest.atRiskCourses.length} môn sát trần nghỉ`);
  }
  if (digest.upcomingDeadlines48h > 0) {
    parts.push(`${digest.upcomingDeadlines48h} hạn nộp 48h`);
  }
  if (digest.pendingTuitionTotal > 0) {
    parts.push(
      `học phí chờ thu ${formatVndShortVi(digest.pendingTuitionTotal)}`,
    );
  }
  return `${parts.join(" • ")}. Chạm xem bảng tổng kết chi tiết.`;
}

/**
 * Creates the Layer 6 2-Stage Per-User Isolated Background Worker:
 * - Stage 1 (`orchestrate.*`): Strict single-`userId` JIT Revalidation against live
 *   vault/allowlist/preferences, then fans out 1 independent Stage-2 job per device.
 * - Stage 2 (`deliver.single_push`): Sends strictly 1 endpoint per job so a 429/503
 *   failure retries ONLY that single device without double-ringing sibling devices or
 *   blocking any other account on the server.
 * - Registers 3 `Asia/Ho_Chi_Minh` Crons: 5-min reminder scan, Sunday 08:00 digest,
 *   and 03:30 nightly maintenance.
 */
export function createTanageWorker(
  deps: TanageWorkerDeps,
): TanageWorkerController {
  let registered = false;
  let heartbeatTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  const logger = (deps.logger ?? createNoopLogger()).child({
    component: "tanage-worker",
  });
  const errorTracker = deps.errorTracker ?? createNoopErrorTracker();
  const buildSha = deps.buildSha ?? "local-dev";

  const ensureActiveSeatOrPurge = async (userId: string): Promise<boolean> => {
    await deps.allowlistStore.reloadIfDiskChanged();
    if (deps.allowlistStore.isUserActive(userId)) {
      return true;
    }
    await Promise.all([
      deps.pushStore.deleteAllForUser(userId),
      deps.jobQueue.cancelUserJobs(userId),
    ]);
    return false;
  };

  const computeRecommendedBadgeForUser = async (
    userId: string,
    activeDevicesCount: number,
    nowMs: number,
  ): Promise<number> => {
    const [vault, queueHealth] = await Promise.all([
      deps.journalStore.getUserVaultSnapshot(userId),
      deps.jobQueue.getHealthSummary(nowMs),
    ]);
    const digest = computeUserExecutiveDigest({
      vault,
      activePushDevicesCount: activeDevicesCount,
      queueHealth,
      nowMs,
    });
    return digest.recommendedAppBadge;
  };

  const fanOutStage2Deliveries = async (
    userId: string,
    subscriptions: readonly StoredPushSubscription[],
    content: FanOutContent,
  ): Promise<number> => {
    let enqueuedCount = 0;

    for (const sub of subscriptions) {
      // Defense-in-depth strict per-user isolation assertion
      if (sub.userId !== userId) continue;

      const composed = composeDeclarativePushEnvelope({
        appOrigin: sub.appOrigin,
        targetTab: content.targetTab,
        targetPath: content.targetPath,
        kind: content.kind,
        title: content.title,
        body: content.body,
        eventId: content.eventId,
        entityId: content.entityId,
        tag: content.tag,
        appBadge: content.appBadge,
        topicSeed: content.topicSeed,
      });

      const endpointHash = hashEndpoint16(sub.endpoint);
      await deps.jobQueue.enqueue(
        "deliver.single_push",
        {
          userId,
          eventId: content.eventId,
          endpoint: sub.endpoint,
          envelope: composed.envelope,
          ttlSeconds: content.ttlSeconds,
          urgency: content.urgency,
          topic: composed.topic,
        },
        {
          dedupeKey: `deliver-${content.eventId}-${endpointHash}`,
          userId,
          delayMs: 0,
        },
      );
      enqueuedCount += 1;
    }

    return enqueuedCount;
  };

  const registerHandlersAndCrons = (): void => {
    if (registered) return;
    registered = true;

    /* ----------------------------------------------------------------------
     * STAGE 1: Per-User Orchestration Jobs (`orchestrate.*`) with JIT Check
     * -------------------------------------------------------------------- */

    deps.jobQueue.registerHandler("orchestrate.pomodoro_alarm", async (ctx) => {
      const { userId, focusLabel, expectedEndAtEpochMs } = ctx.payload;
      if (!(await ensureActiveSeatOrPurge(userId))) return;

      const devices = await deps.pushStore.listByUser(userId);
      const eligible = devices.filter(
        (sub) => sub.preferences.enabled && sub.preferences.pomodoroPushEnabled,
      );
      if (eligible.length === 0) return;

      const nowMs = Date.now();
      const effectivePrefs = resolveEffectiveUserPreferences(eligible);
      const jit = revalidateReminderJustInTime({
        kind: "pomodoro_alarm",
        expectedEndAtEpochMs,
        preferences: effectivePrefs,
        nowMs,
      });

      if (!jit.shouldSendNow) {
        if (jit.reason === "rescheduled" && jit.rescheduleAtMs) {
          await deps.jobQueue.enqueue(
            "orchestrate.pomodoro_alarm",
            ctx.payload,
            {
              dedupeKey: buildPomodoroAlarmDedupeKey(userId),
              userId,
              delayMs: Math.max(0, jit.rescheduleAtMs - nowMs),
            },
          );
        }
        return;
      }

      const appBadge = await computeRecommendedBadgeForUser(
        userId,
        eligible.length,
        nowMs,
      );

      await fanOutStage2Deliveries(userId, eligible, {
        kind: "pomodoro_done",
        targetTab: "routine",
        title: "Hết giờ Pomodoro!",
        body: `Hoàn tất phiên "${focusLabel}". Nghỉ giải lao ngắn rồi giữ nhịp tập trung tiếp nhé!`,
        eventId: `pomo-${userId}-${expectedEndAtEpochMs}`,
        tag: `tanage-pomo-${userId}`,
        appBadge,
        topicSeed: `pomo-${userId}`,
        ttlSeconds: 900,
        urgency: "high",
      });
    });

    deps.jobQueue.registerHandler(
      "orchestrate.course_reminder",
      async (ctx) => {
        const { userId, courseId, occurrenceDateKey } = ctx.payload;
        if (!(await ensureActiveSeatOrPurge(userId))) return;

        const [course, devices] = await Promise.all([
          deps.journalStore.getEntityRecord(userId, "courses", courseId),
          deps.pushStore.listByUser(userId),
        ]);
        const eligible = devices.filter((sub) => sub.preferences.enabled);
        if (eligible.length === 0) return;

        const nowMs = Date.now();
        const effectivePrefs = resolveEffectiveUserPreferences(eligible);
        const jit = revalidateReminderJustInTime({
          kind: "course_reminder",
          course,
          occurrenceDateKey,
          preferences: effectivePrefs,
          nowMs,
        });

        if (!jit.shouldSendNow) {
          if (
            jit.reason === "rescheduled" &&
            jit.rescheduleAtMs &&
            jit.targetStartOrDueMs
          ) {
            await deps.jobQueue.enqueue(
              "orchestrate.course_reminder",
              {
                userId,
                courseId,
                occurrenceDateKey,
                expectedStartEpochMs: jit.targetStartOrDueMs,
              },
              {
                dedupeKey: buildCourseReminderDedupeKey(
                  userId,
                  courseId,
                  occurrenceDateKey,
                ),
                userId,
                delayMs: Math.max(0, jit.rescheduleAtMs - nowMs),
              },
            );
          }
          return;
        }

        if (!course) return;
        const startTimeHm = resolveCourseStartTimeHm(course);
        const atRiskWarning =
          course.absentCount >= Math.max(1, course.maxAllowedAbsences - 1)
            ? ` • Cảnh báo vắng ${course.absentCount}/${course.maxAllowedAbsences}!`
            : "";
        const bringPart = course.bringNote.trim()
          ? ` • Mang theo: ${course.bringNote.trim()}`
          : "";
        const roomPart = course.room.trim() ? `Phòng ${course.room.trim()}` : "Giảng đường";

        const appBadge = await computeRecommendedBadgeForUser(
          userId,
          eligible.length,
          nowMs,
        );

        await fanOutStage2Deliveries(userId, eligible, {
          kind: "class_reminder",
          targetTab: "academics",
          title: `Sắp vào lớp: ${course.name}`,
          body: `${startTimeHm} tại ${roomPart}${bringPart}${atRiskWarning}`,
          eventId: `crs-${userId}-${course.id}-${occurrenceDateKey}`,
          entityId: course.id,
          tag: `tanage-course-${course.id}`,
          appBadge,
          topicSeed: `crs-${course.id}-${occurrenceDateKey}`,
          ttlSeconds: 1_800,
          urgency: "high",
        });
      },
    );

    deps.jobQueue.registerHandler(
      "orchestrate.tutoring_reminder",
      async (ctx) => {
        const { userId, sessionId } = ctx.payload;
        if (!(await ensureActiveSeatOrPurge(userId))) return;

        const [session, devices] = await Promise.all([
          deps.journalStore.getEntityRecord(
            userId,
            "tutoringSessions",
            sessionId,
          ),
          deps.pushStore.listByUser(userId),
        ]);
        const eligible = devices.filter((sub) => sub.preferences.enabled);
        if (eligible.length === 0) return;

        const nowMs = Date.now();
        const effectivePrefs = resolveEffectiveUserPreferences(eligible);
        const jit = revalidateReminderJustInTime({
          kind: "tutoring_reminder",
          session,
          preferences: effectivePrefs,
          nowMs,
        });

        if (!jit.shouldSendNow) {
          if (
            jit.reason === "rescheduled" &&
            jit.rescheduleAtMs &&
            jit.targetStartOrDueMs
          ) {
            await deps.jobQueue.enqueue(
              "orchestrate.tutoring_reminder",
              {
                userId,
                sessionId,
                expectedStartEpochMs: jit.targetStartOrDueMs,
              },
              {
                dedupeKey: buildTutoringReminderDedupeKey(userId, sessionId),
                userId,
                delayMs: Math.max(0, jit.rescheduleAtMs - nowMs),
              },
            );
          }
          return;
        }

        if (!session) return;
        const tutoringClass = await deps.journalStore.getEntityRecord(
          userId,
          "tutoringClasses",
          session.classId,
        );
        const activeClass =
          tutoringClass && tutoringClass.deletedAt === null
            ? tutoringClass
            : null;

        const title = activeClass
          ? `Ca dạy ${activeClass.studentName} (${activeClass.subject})`
          : "Sắp đến ca dạy thêm";
        const body = `${session.startTimeHm} (${session.mode}, ${session.durationMin}p) — Nội dung: ${session.topic}`;

        const appBadge = await computeRecommendedBadgeForUser(
          userId,
          eligible.length,
          nowMs,
        );

        await fanOutStage2Deliveries(userId, eligible, {
          kind: "tutoring_reminder",
          targetTab: "tutoring",
          title,
          body,
          eventId: `tut-${userId}-${session.id}-${jit.targetStartOrDueMs}`,
          entityId: session.id,
          tag: `tanage-tutoring-${session.id}`,
          appBadge,
          topicSeed: `tut-${session.id}`,
          ttlSeconds: 1_800,
          urgency: "high",
        });
      },
    );

    deps.jobQueue.registerHandler("orchestrate.deadline_alert", async (ctx) => {
      const { userId, deadlineId } = ctx.payload;
      if (!(await ensureActiveSeatOrPurge(userId))) return;

      const [deadline, devices] = await Promise.all([
        deps.journalStore.getEntityRecord(userId, "deadlines", deadlineId),
        deps.pushStore.listByUser(userId),
      ]);
      const eligible = devices.filter(
        (sub) =>
          sub.preferences.enabled && sub.preferences.deadlineAndTuitionAlerts,
      );
      if (eligible.length === 0) return;

      const nowMs = Date.now();
      const effectivePrefs = resolveEffectiveUserPreferences(eligible);
      const jit = revalidateReminderJustInTime({
        kind: "deadline_alert",
        deadline,
        preferences: effectivePrefs,
        nowMs,
      });

      if (!jit.shouldSendNow) {
        if (
          jit.reason === "rescheduled" &&
          jit.rescheduleAtMs &&
          jit.targetStartOrDueMs
        ) {
          await deps.jobQueue.enqueue(
            "orchestrate.deadline_alert",
            {
              userId,
              deadlineId,
              expectedDueEpochMs: jit.targetStartOrDueMs,
            },
            {
              dedupeKey: buildDeadlineAlertDedupeKey(userId, deadlineId),
              userId,
              delayMs: Math.max(0, jit.rescheduleAtMs - nowMs),
            },
          );
        }
        return;
      }

      if (!deadline) return;
      const appBadge = await computeRecommendedBadgeForUser(
        userId,
        eligible.length,
        nowMs,
      );

      await fanOutStage2Deliveries(userId, eligible, {
        kind: "deadline_alert",
        targetTab: "academics",
        title:
          deadline.kind === "exam"
            ? `Sắp thi trong 24h: ${deadline.title}`
            : `Hạn chót trong 24h: ${deadline.title}`,
        body: `Học phần: ${deadline.courseName}. Kiểm tra checklist đầu việc để hoàn thành kịp tiến độ.`,
        eventId: `dl-${userId}-${deadline.id}-24h`,
        entityId: deadline.id,
        tag: `tanage-deadline-${deadline.id}`,
        appBadge,
        topicSeed: `dl-${deadline.id}`,
        ttlSeconds: 3_600,
        urgency: "high",
      });
    });

    deps.jobQueue.registerHandler("orchestrate.weekly_digest", async (ctx) => {
      const { userId, weekKey, manual } = ctx.payload;
      if (!(await ensureActiveSeatOrPurge(userId))) return;

      const [vault, devices, queueHealth] = await Promise.all([
        deps.journalStore.getUserVaultSnapshot(userId),
        deps.pushStore.listByUser(userId),
        deps.jobQueue.getHealthSummary(),
      ]);

      const eligible = devices.filter((sub) =>
        manual
          ? sub.preferences.enabled
          : sub.preferences.enabled && sub.preferences.weeklySundayDigest,
      );
      if (eligible.length === 0) return;

      const nowMs = Date.now();
      const digest = computeUserExecutiveDigest({
        vault,
        activePushDevicesCount: eligible.length,
        queueHealth,
        nowMs,
      });

      const eventId = manual
        ? `digest-manual-${userId}-${nowMs}`
        : `digest-sun-${userId}-${weekKey}`;

      await fanOutStage2Deliveries(userId, eligible, {
        kind: "weekly_digest",
        targetTab: "routine",
        title: `Tổng kết tuần Tanage (${digest.weekRangeLabel})`,
        body: formatWeeklyDigestBody(digest),
        eventId,
        tag: `tanage-digest-${userId}`,
        appBadge: digest.recommendedAppBadge,
        topicSeed: `digest-${userId}-${weekKey}`,
        ttlSeconds: 7_200,
        urgency: "normal",
      });
    });

    deps.jobQueue.registerHandler("orchestrate.test_bell", async (ctx) => {
      const { userId, targetTab, requestedAtMs } = ctx.payload;
      if (!(await ensureActiveSeatOrPurge(userId))) return;

      const devices = await deps.pushStore.listByUser(userId);
      const eligible = devices.filter((sub) => sub.preferences.enabled);
      if (eligible.length === 0) return;

      const nowMs = Date.now();
      const appBadge = await computeRecommendedBadgeForUser(
        userId,
        eligible.length,
        nowMs,
      );
      const tabLabel = TAB_LABELS_VI[targetTab];

      await fanOutStage2Deliveries(userId, eligible, {
        kind: "test_bell",
        targetTab,
        title: "Chuông thử Tanage đã vang!",
        body: `Chạm để mở khóa và nhảy thẳng tới tab ${tabLabel} trên thiết bị cá nhân của bạn.`,
        eventId: `test-${userId}-${requestedAtMs}`,
        tag: `tanage-test-${userId}`,
        appBadge,
        topicSeed: `test-${userId}`,
        ttlSeconds: 300,
        urgency: "high",
      });
    });

    /* ----------------------------------------------------------------------
     * STAGE 2: Isolated Single-Endpoint Delivery (`deliver.single_push`)
     * 1 job = 1 endpoint; 429/5xx throws RetryablePushDeliveryError for ONLY
     * this endpoint; 404/410 auto-purges dead endpoint cleanly.
     * -------------------------------------------------------------------- */

    deps.jobQueue.registerHandler("deliver.single_push", async (ctx) => {
      const { userId, endpoint, envelope, ttlSeconds, urgency, topic } =
        ctx.payload;

      const sub = await deps.pushStore.getByEndpoint(endpoint);
      if (!sub || sub.userId !== userId) {
        return;
      }

      if (!(await ensureActiveSeatOrPurge(userId))) {
        return;
      }

      const result = await deps.pushGateway.sendDeclarativePush(sub, envelope, {
        ttlSeconds,
        urgency,
        topic,
      });

      if (!result.ok && result.outcome === "permanent_error") {
        logger.warn(
          {
            userId,
            deviceId: sub.deviceId,
            statusCode: result.statusCode,
            reason: result.message,
          },
          "Push permanent delivery error",
        );
      }
    });

    /* ----------------------------------------------------------------------
     * LAYER 7: Delayed Media Object Purge (`media-purge-object`) with JIT Check
     * Verifies `deleted_at IS NOT NULL` before removing blob (protects Undo).
     * -------------------------------------------------------------------- */

    deps.jobQueue.registerHandler("media-purge-object", async (ctx) => {
      if (!deps.mediaVault) return;
      const { userId, attachmentId, objectKey } = ctx.payload;
      await deps.mediaVault.purgeAttachmentObjectIfDeleted(
        userId,
        attachmentId,
        objectKey,
      );
    });

    /* ----------------------------------------------------------------------
     * 4 CRON SCHEDULES (Asia/Ho_Chi_Minh, protect: true)
     * -------------------------------------------------------------------- */

    // 1. Every 5 minutes: scan per-user active schedules independently
    deps.jobQueue.registerCron(
      "reminder-scanner",
      "*/5 * * * *",
      VIETNAM_TIMEZONE,
      async () => {
        await deps.allowlistStore.reloadIfDiskChanged();
        const userIds = await deps.pushStore.listDistinctUserIdsWithEnabledPush();
        const nowMs = Date.now();

        for (const userId of userIds) {
          try {
            await syncUserRemindersForUser(deps, userId, nowMs);
          } catch (err) {
            logger.error({ err, userId }, "Reminder scan failed");
            errorTracker.captureException(err, {
              userId,
              tags: { component: "tanage-worker", cron: "reminder-scanner" },
            });
          }
        }
      },
    );

    // 2. Sunday 08:00 AM VN: per-user executive digest for users with weeklySundayDigest enabled
    deps.jobQueue.registerCron(
      "sunday-executive-digest",
      "0 8 * * 0",
      VIETNAM_TIMEZONE,
      async () => {
        await deps.allowlistStore.reloadIfDiskChanged();
        const userIds = await deps.pushStore.listDistinctUserIdsWithEnabledPush();
        const nowMs = Date.now();
        const weekKey = getVietnamWeekKey(nowMs);

        for (const userId of userIds) {
          try {
            if (!deps.allowlistStore.isUserActive(userId)) continue;
            const devices = await deps.pushStore.listByUser(userId);
            const wantsDigest = devices.some(
              (sub) =>
                sub.preferences.enabled && sub.preferences.weeklySundayDigest,
            );
            if (!wantsDigest) continue;

            await deps.jobQueue.enqueue(
              "orchestrate.weekly_digest",
              {
                userId,
                weekKey,
                manual: false,
              },
              {
                dedupeKey: buildWeeklyDigestDedupeKey(userId, weekKey),
                userId,
                delayMs: 0,
              },
            );
          } catch (err) {
            logger.error({ err, userId }, "Sunday digest enqueue failed");
            errorTracker.captureException(err, {
              userId,
              tags: {
                component: "tanage-worker",
                cron: "sunday-executive-digest",
              },
            });
          }
        }
      },
    );

    // 3. Daily 03:30 AM VN: purge jobs > 7 days, expired rate-limit windows & expired auth sessions
    deps.jobQueue.registerCron(
      "nightly-maintenance",
      "30 3 * * *",
      VIETNAM_TIMEZONE,
      async () => {
        const nowMs = Date.now();
        const [purgedJobs, purgedRateLimits, purgedSessions] =
          await Promise.all([
            deps.jobQueue.purgeOldJobs(nowMs - SEVEN_DAYS_MS),
            deps.rateLimiter.purgeExpired(nowMs),
            deps.authGateway.purgeExpiredSessions(nowMs),
          ]);
        logger.info(
          {
            purgedJobs,
            purgedRateLimits,
            purgedSessions,
          },
          "Nightly maintenance complete",
        );
      },
    );

    // 4. Every 15 minutes: reclaim expired pending_upload (> 20m) & soft-deleted (> 30m) media blobs
    deps.jobQueue.registerCron(
      "media-reclaim-sweep",
      "*/15 * * * *",
      VIETNAM_TIMEZONE,
      async () => {
        if (!deps.mediaVault) return;
        try {
          const summary =
            await deps.mediaVault.reclaimExpiredAndSoftDeletedObjects(
              Date.now(),
            );
          if (
            summary.reclaimedPendingCount > 0 ||
            summary.purgedDeletedCount > 0
          ) {
            logger.info(
              {
                reclaimedPending: summary.reclaimedPendingCount,
                purgedDeleted: summary.purgedDeletedCount,
              },
              "Media reclaim sweep complete",
            );
          }
        } catch (err) {
          logger.error({ err }, "Media reclaim sweep failed");
          errorTracker.captureException(err, {
            tags: { component: "tanage-worker", cron: "media-reclaim-sweep" },
          });
        }
      },
    );
  };

  const pulseHeartbeat = async (): Promise<void> => {
    if (!deps.systemHealth) return;
    await deps.systemHealth.recordWorkerHeartbeat(Date.now(), buildSha);
  };

  return {
    async start(): Promise<void> {
      registerHandlersAndCrons();
      await deps.jobQueue.startWorker();

      // Anti-deadlock boot heartbeat at second 0 (with buildSha) BEFORE starting 45s loop
      if (deps.systemHealth) {
        await pulseHeartbeat();
        if (heartbeatTimer !== null) {
          globalThis.clearInterval(heartbeatTimer);
        }
        heartbeatTimer = globalThis.setInterval(() => {
          void pulseHeartbeat().catch((err: unknown) => {
            logger.error({ err }, "Worker heartbeat update failed");
            errorTracker.captureException(err, {
              tags: { component: "tanage-worker", task: "heartbeat" },
            });
          });
        }, WORKER_HEARTBEAT_INTERVAL_MS);
      }
    },
    async stop(): Promise<void> {
      if (heartbeatTimer !== null) {
        globalThis.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      await deps.jobQueue.stopWorker();
    },
  };
}
