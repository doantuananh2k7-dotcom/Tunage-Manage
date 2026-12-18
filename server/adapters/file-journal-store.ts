import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  ADDITIVE_NUMERIC_FIELDS_BY_TABLE,
  ENTITY_RECORD_SCHEMAS,
} from "../../shared/contracts";
import type {
  AcademicDeadlineRecord,
  AccountRole,
  CourseScheduleRecord,
  DailyVitalsRecord,
  DomainTableRecordMap,
  EntityTableName,
  ExpenseRecord,
  FlashcardRecord,
  GradeSimPresetRecord,
  MediaAttachmentRecord,
  OutboxPushOperation,
  ReadingLinkRecord,
  SkillTrackRecord,
  SnippetBugRecord,
  SyncChangeEntry,
  SyncPullResponse,
  SyncPushBatchRequest,
  SyncPushItemResult,
  SyncPushOutcome,
  TimeBlockRecord,
  TutoringClassRecord,
  TutoringSessionRecord,
  ValidatedEntityRecord,
} from "../../shared/contracts";
import type {
  SyncJournalPort,
  SyncPushBatchOutcome,
  UserVaultSnapshot,
} from "../ports";
import { AsyncPersistMutex } from "./async-persist-mutex";

const JOURNAL_SCHEMA_VERSION = 2 as const;
const LEGACY_SCHEMA_VERSION = 1 as const;
const LEGACY_UNCLAIMED_TENANT_KEY = "__legacy_unclaimed__" as const;
const MAX_PROCESSED_OPS_PER_TENANT = 2_000;
const META_EXCLUDED_FIELDS = new Set([
  "id",
  "updatedAt",
  "syncStatus",
  "hasEverSynced",
]);

interface StoredEntityEnvelope {
  readonly entityTable: EntityTableName;
  readonly entityId: string;
  readonly cursor: number;
  readonly record: ValidatedEntityRecord;
  readonly fieldTimestamps: Record<string, number>;
}

interface ProcessedOpEntry {
  readonly opId: string;
  readonly serverCursor: number;
  readonly outcome: SyncPushOutcome;
  readonly effectiveUpdatedAt?: number;
  readonly entityTable: EntityTableName;
  readonly entityId: string;
}

interface PersistedTenantJournalState {
  serverCursor: number;
  minRetainedCursor: number;
  entities: Record<string, StoredEntityEnvelope>;
  processedOps: ProcessedOpEntry[];
}

interface PersistedJournalFileV2 {
  readonly schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  readonly updatedAt: number;
  readonly tenants: Record<string, PersistedTenantJournalState>;
}

interface LegacyJournalFileV1 {
  readonly schemaVersion?: number;
  readonly scopes?: Record<string, Partial<PersistedTenantJournalState>>;
  readonly serverCursor?: number;
  readonly minRetainedCursor?: number;
  readonly entities?: Record<string, StoredEntityEnvelope>;
  readonly processedOps?: ProcessedOpEntry[];
}

interface TenantJournalState {
  serverCursor: number;
  minRetainedCursor: number;
  entities: Map<string, StoredEntityEnvelope>;
  processedOpsList: ProcessedOpEntry[];
  processedOpsMap: Map<string, ProcessedOpEntry>;
}

function entityKey(table: EntityTableName, id: string): string {
  return `${table}:${id}`;
}

function assertValidTenantUserId(userId: string): void {
  const trimmed = userId.trim();
  if (trimmed.length === 0 || trimmed === LEGACY_UNCLAIMED_TENANT_KEY) {
    throw new Error("Mã định danh người dùng (userId) không hợp lệ.");
  }
}

function stripLocalOnlyFields(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "hasEverSynced") continue;
    cleaned[key] = value;
  }
  return cleaned;
}

function deepValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepValueEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!deepValueEqual(objA[key], objB[key])) return false;
  }
  return true;
}

function payloadDiffersFromMerged(
  clientPayload: Record<string, unknown>,
  mergedRecord: Record<string, unknown>,
): boolean {
  for (const [key, mergedVal] of Object.entries(mergedRecord)) {
    if (META_EXCLUDED_FIELDS.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(clientPayload, key)) {
      return true;
    }
    if (!deepValueEqual(clientPayload[key], mergedVal)) {
      return true;
    }
  }
  return false;
}

function buildInitialFieldTimestamps(
  record: Record<string, unknown>,
  ts: number,
): Record<string, number> {
  const map: Record<string, number> = {};
  for (const key of Object.keys(record)) {
    if (META_EXCLUDED_FIELDS.has(key)) continue;
    map[key] = ts;
  }
  return map;
}

function toSyncChangeEntry(env: StoredEntityEnvelope): SyncChangeEntry {
  return {
    cursor: env.cursor,
    entityTable: env.entityTable,
    entityId: env.entityId,
    updatedAt: env.record.updatedAt,
    record: env.record,
  } as SyncChangeEntry;
}

function hydrateTenantState(
  raw: Partial<PersistedTenantJournalState> | undefined,
): TenantJournalState {
  const entities = new Map<string, StoredEntityEnvelope>();
  if (raw?.entities && typeof raw.entities === "object") {
    for (const [k, env] of Object.entries(raw.entities)) {
      if (env && env.entityTable && env.entityId && env.record) {
        entities.set(k, env);
      }
    }
  }

  const processedOpsList = Array.isArray(raw?.processedOps)
    ? raw.processedOps.slice(-MAX_PROCESSED_OPS_PER_TENANT)
    : [];
  const processedOpsMap = new Map<string, ProcessedOpEntry>();
  for (const entry of processedOpsList) {
    processedOpsMap.set(entry.opId, entry);
  }

  return {
    serverCursor:
      typeof raw?.serverCursor === "number" && raw.serverCursor >= 0
        ? Math.floor(raw.serverCursor)
        : 0,
    minRetainedCursor:
      typeof raw?.minRetainedCursor === "number" && raw.minRetainedCursor >= 0
        ? Math.floor(raw.minRetainedCursor)
        : 0,
    entities,
    processedOpsList,
    processedOpsMap,
  };
}

function isTenantStateEmpty(state: TenantJournalState): boolean {
  return (
    state.serverCursor === 0 &&
    state.entities.size === 0 &&
    state.processedOpsList.length === 0
  );
}

export interface FileJournalStoreOptions {
  readonly filePath?: string;
  /**
   * When `true` (automatically enforced when `TANAGE_SERVER_ROLE=worker`), this store
   * operates strictly read-only and NEVER writes to the JSON journal file, preventing
   * cross-process disk races outside `AsyncPersistMutex`.
   */
  readonly readOnly?: boolean;
}

/**
 * Layer 5/6 Strictly Multi-Tenant Isolated File-backed `SyncJournalPort`:
 * - 100% isolated personal vaults partitioned by `tenants[userId]` (zero cross-user APIs)
 * - Lazy First-Owner Migration: Layer 4 legacy flat/single-scope journal is staged
 *   in `tenants["__legacy_unclaimed__"]` and atomically transferred to the first
 *   authenticated `owner` on their initial sync/pull without losing a single record
 * - Preserves full Layer 4 Field-Level LWW, Atomic `numericDeltas`, Tombstone Guard,
 *   rotating 2,000-op idempotency window, and coalesced atomic `AsyncPersistMutex`
 * - Layer 6 `reloadIfDiskChanged()` checks `fs.stat` (`mtimeMs` & `size`) so a split
 *   `TANAGE_SERVER_ROLE=worker` process on the same host immediately observes writes
 *   committed by `TANAGE_SERVER_ROLE=api` (multi-host horizontal scaling across separate
 *   physical servers will be completed with PostgreSQL + Redis in Layers 7–8).
 */
export class FileJournalStore implements SyncJournalPort {
  private readonly filePath: string;
  private readonly readOnly: boolean;
  private readonly tenants = new Map<string, TenantJournalState>();
  private readonly persistMutex: AsyncPersistMutex;
  private writeLock: Promise<void> = Promise.resolve();
  private initialized = false;
  private lastLoadedMtimeMs: number | null = null;
  private lastLoadedSize: number | null = null;

  constructor(options: FileJournalStoreOptions = {}) {
    this.filePath =
      options.filePath ??
      path.resolve(process.cwd(), ".data", "tanage-server-journal.json");
    this.readOnly =
      options.readOnly ??
      process.env.TANAGE_SERVER_ROLE?.trim().toLowerCase() === "worker";
    this.persistMutex = new AsyncPersistMutex(this.filePath, () =>
      this.serializeState(),
    );
  }

  getFilePath(): string {
    return this.filePath;
  }

  isReadOnly(): boolean {
    return this.readOnly;
  }

  private assertWritable(operation: string): void {
    if (this.readOnly) {
      throw new Error(
        `[tanage-journal] Quy trình ở chế độ chỉ đọc (TANAGE_SERVER_ROLE=worker) không được phép ghi sổ cái (${operation}).`,
      );
    }
  }

  private parseJournalRawToMap(raw: string): {
    readonly map: Map<string, TenantJournalState>;
    readonly migratedLegacyFormat: boolean;
  } {
    const parsed = JSON.parse(raw) as
      | Partial<PersistedJournalFileV2>
      | LegacyJournalFileV1;
    const nextTenants = new Map<string, TenantJournalState>();
    let migratedLegacyFormat = false;

    if (
      parsed &&
      parsed.schemaVersion === JOURNAL_SCHEMA_VERSION &&
      "tenants" in parsed &&
      parsed.tenants &&
      typeof parsed.tenants === "object"
    ) {
      for (const [tenantId, tenantData] of Object.entries(parsed.tenants)) {
        nextTenants.set(tenantId, hydrateTenantState(tenantData));
      }
      return { map: nextTenants, migratedLegacyFormat: false };
    }

    if (parsed && typeof parsed === "object") {
      // Legacy Layer 4 format (`schemaVersion: 1` with `scopes` or flat top-level journal)
      const legacyRaw = parsed as LegacyJournalFileV1;
      let legacyCandidate: Partial<PersistedTenantJournalState> | undefined;

      if (
        legacyRaw.schemaVersion === LEGACY_SCHEMA_VERSION &&
        legacyRaw.scopes &&
        typeof legacyRaw.scopes === "object"
      ) {
        legacyCandidate =
          legacyRaw.scopes["personal-owner"] ??
          Object.values(legacyRaw.scopes).find(
            (scope) =>
              (scope?.serverCursor ?? 0) > 0 ||
              (scope?.entities && Object.keys(scope.entities).length > 0),
          );
      } else if (
        legacyRaw.entities &&
        typeof legacyRaw.entities === "object"
      ) {
        legacyCandidate = {
          serverCursor: legacyRaw.serverCursor,
          minRetainedCursor: legacyRaw.minRetainedCursor,
          entities: legacyRaw.entities,
          processedOps: legacyRaw.processedOps,
        };
      }

      if (legacyCandidate) {
        const hydrated = hydrateTenantState(legacyCandidate);
        if (!isTenantStateEmpty(hydrated)) {
          nextTenants.set(LEGACY_UNCLAIMED_TENANT_KEY, hydrated);
          migratedLegacyFormat = true;
        }
      }
    }

    return { map: nextTenants, migratedLegacyFormat };
  }

  private replaceTenantsFromMap(nextMap: Map<string, TenantJournalState>): void {
    this.tenants.clear();
    for (const [tenantId, state] of nextMap.entries()) {
      this.tenants.set(tenantId, state);
    }
  }

  private async refreshDiskFingerprint(): Promise<void> {
    try {
      const info = await stat(this.filePath);
      this.lastLoadedMtimeMs = info.mtimeMs;
      this.lastLoadedSize = info.size;
    } catch {
      // Keep previous fingerprint if stat transiently fails
    }
  }

  /**
   * Fast cross-process cache invalidation: checks `fs.stat` (`mtimeMs` & `size`)
   * and reloads atomically into a staging Map before swapping RAM. Any transient
   * error during concurrent `fs.rename` keeps the last valid RAM snapshot intact.
   */
  async reloadIfDiskChanged(): Promise<boolean> {
    try {
      const info = await stat(this.filePath);
      if (
        this.lastLoadedMtimeMs !== null &&
        this.lastLoadedSize !== null &&
        info.mtimeMs === this.lastLoadedMtimeMs &&
        info.size === this.lastLoadedSize
      ) {
        return false;
      }

      const raw = await readFile(this.filePath, "utf8");
      const { map } = this.parseJournalRawToMap(raw);
      this.replaceTenantsFromMap(map);
      this.lastLoadedMtimeMs = info.mtimeMs;
      this.lastLoadedSize = info.size;
      return true;
    } catch {
      // Preserve last valid RAM snapshot on ENOENT or transient fs.rename overlap
      return false;
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    let migratedLegacyFormat = false;

    try {
      const info = await stat(this.filePath);
      const raw = await readFile(this.filePath, "utf8");
      const parsed = this.parseJournalRawToMap(raw);
      this.replaceTenantsFromMap(parsed.map);
      this.lastLoadedMtimeMs = info.mtimeMs;
      this.lastLoadedSize = info.size;
      migratedLegacyFormat = parsed.migratedLegacyFormat;

      if (migratedLegacyFormat) {
        const staged = this.tenants.get(LEGACY_UNCLAIMED_TENANT_KEY);
        if (staged) {
          console.log(
            `[tanage-journal] Staged Layer 4 legacy journal (${staged.entities.size} records, cursor ${staged.serverCursor}) into "${LEGACY_UNCLAIMED_TENANT_KEY}" awaiting first Owner login.`,
          );
        }
      }
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code !== "ENOENT") {
        this.tenants.clear();
      }
    }

    if (migratedLegacyFormat && !this.readOnly) {
      await this.persistMutex.flush();
      await this.refreshDiskFingerprint();
    }
  }

  async close(): Promise<void> {
    await this.writeLock;
    await this.persistMutex.drain();
  }

  private getOrCreateTenant(userId: string): TenantJournalState {
    assertValidTenantUserId(userId);
    let tenant = this.tenants.get(userId);
    if (!tenant) {
      tenant = {
        serverCursor: 0,
        minRetainedCursor: 0,
        entities: new Map(),
        processedOpsList: [],
        processedOpsMap: new Map(),
      };
      this.tenants.set(userId, tenant);
    }
    return tenant;
  }

  private recordProcessedOp(
    tenant: TenantJournalState,
    entry: ProcessedOpEntry,
  ): void {
    if (tenant.processedOpsMap.has(entry.opId)) return;
    tenant.processedOpsList.push(entry);
    tenant.processedOpsMap.set(entry.opId, entry);

    while (tenant.processedOpsList.length > MAX_PROCESSED_OPS_PER_TENANT) {
      const evicted = tenant.processedOpsList.shift();
      if (evicted) {
        tenant.processedOpsMap.delete(evicted.opId);
      }
    }
  }

  private withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeLock.then(task, task);
    this.writeLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private serializeState(): string {
    const serializedTenants: Record<string, PersistedTenantJournalState> = {};
    for (const [tenantId, tenant] of this.tenants.entries()) {
      const entitiesObj: Record<string, StoredEntityEnvelope> = {};
      for (const [k, env] of tenant.entities.entries()) {
        entitiesObj[k] = env;
      }
      serializedTenants[tenantId] = {
        serverCursor: tenant.serverCursor,
        minRetainedCursor: tenant.minRetainedCursor,
        entities: entitiesObj,
        processedOps: tenant.processedOpsList,
      };
    }

    const filePayload: PersistedJournalFileV2 = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      updatedAt: Date.now(),
      tenants: serializedTenants,
    };

    return JSON.stringify(filePayload, null, 2);
  }

  private claimLegacyLocked(ownerUserId: string): boolean {
    assertValidTenantUserId(ownerUserId);
    const legacy = this.tenants.get(LEGACY_UNCLAIMED_TENANT_KEY);
    if (!legacy) return false;

    const existingOwner = this.tenants.get(ownerUserId);
    if (existingOwner && !isTenantStateEmpty(existingOwner)) {
      return false;
    }

    this.tenants.set(ownerUserId, legacy);
    this.tenants.delete(LEGACY_UNCLAIMED_TENANT_KEY);
    console.log(
      `[tanage-journal] Atomically claimed legacy Layer 4 vault (${legacy.entities.size} records, cursor ${legacy.serverCursor}) for Owner userId="${ownerUserId}".`,
    );
    return true;
  }

  async claimLegacyForOwner(ownerUserId: string): Promise<boolean> {
    this.assertWritable("claimLegacyForOwner");
    await this.init();
    if (!this.tenants.has(LEGACY_UNCLAIMED_TENANT_KEY)) return false;

    return this.withWriteLock(async () => {
      const claimed = this.claimLegacyLocked(ownerUserId);
      if (claimed) {
        await this.persistMutex.flush();
        await this.refreshDiskFingerprint();
      }
      return claimed;
    });
  }

  async getServerCursor(
    userId: string,
    actorRole?: AccountRole,
  ): Promise<number> {
    await this.init();
    await this.reloadIfDiskChanged();
    assertValidTenantUserId(userId);

    if (
      !this.readOnly &&
      actorRole === "owner" &&
      this.tenants.has(LEGACY_UNCLAIMED_TENANT_KEY) &&
      !this.tenants.has(userId)
    ) {
      await this.claimLegacyForOwner(userId);
    }

    const tenant = this.tenants.get(userId);
    return tenant ? tenant.serverCursor : 0;
  }

  async getUserVaultSnapshot(userId: string): Promise<UserVaultSnapshot> {
    await this.init();
    await this.reloadIfDiskChanged();
    assertValidTenantUserId(userId);

    const tenant = this.tenants.get(userId);
    const timeBlocks: TimeBlockRecord[] = [];
    const expenses: ExpenseRecord[] = [];
    const dailyVitals: DailyVitalsRecord[] = [];
    const courses: CourseScheduleRecord[] = [];
    const deadlines: AcademicDeadlineRecord[] = [];
    const gradeSimPresets: GradeSimPresetRecord[] = [];
    const flashcards: FlashcardRecord[] = [];
    const snippets: SnippetBugRecord[] = [];
    const skillTracks: SkillTrackRecord[] = [];
    const readingLinks: ReadingLinkRecord[] = [];
    const tutoringClasses: TutoringClassRecord[] = [];
    const tutoringSessions: TutoringSessionRecord[] = [];
    const mediaAttachments: MediaAttachmentRecord[] = [];

    if (tenant) {
      for (const env of tenant.entities.values()) {
        switch (env.entityTable) {
          case "timeBlocks":
            timeBlocks.push(env.record as TimeBlockRecord);
            break;
          case "expenses":
            expenses.push(env.record as ExpenseRecord);
            break;
          case "dailyVitals":
            dailyVitals.push(env.record as DailyVitalsRecord);
            break;
          case "courses":
            courses.push(env.record as CourseScheduleRecord);
            break;
          case "deadlines":
            deadlines.push(env.record as AcademicDeadlineRecord);
            break;
          case "gradeSimPresets":
            gradeSimPresets.push(env.record as GradeSimPresetRecord);
            break;
          case "flashcards":
            flashcards.push(env.record as FlashcardRecord);
            break;
          case "snippets":
            snippets.push(env.record as SnippetBugRecord);
            break;
          case "skillTracks":
            skillTracks.push(env.record as SkillTrackRecord);
            break;
          case "readingLinks":
            readingLinks.push(env.record as ReadingLinkRecord);
            break;
          case "tutoringClasses":
            tutoringClasses.push(env.record as TutoringClassRecord);
            break;
          case "tutoringSessions":
            tutoringSessions.push(env.record as TutoringSessionRecord);
            break;
          case "mediaAttachments":
            mediaAttachments.push(env.record as MediaAttachmentRecord);
            break;
        }
      }
    }

    return {
      userId,
      serverCursor: tenant ? tenant.serverCursor : 0,
      timeBlocks,
      expenses,
      dailyVitals,
      courses,
      deadlines,
      gradeSimPresets,
      flashcards,
      snippets,
      skillTracks,
      readingLinks,
      tutoringClasses,
      tutoringSessions,
      mediaAttachments,
    };
  }

  async getEntityRecord<K extends EntityTableName>(
    userId: string,
    table: K,
    entityId: string,
  ): Promise<DomainTableRecordMap[K] | null> {
    await this.init();
    await this.reloadIfDiskChanged();
    assertValidTenantUserId(userId);

    const tenant = this.tenants.get(userId);
    if (!tenant) return null;
    const env = tenant.entities.get(entityKey(table, entityId));
    if (!env || env.entityTable !== table) {
      return null;
    }
    return env.record as DomainTableRecordMap[K];
  }

  async applyPushBatch(
    userId: string,
    request: SyncPushBatchRequest,
    actorRole?: AccountRole,
  ): Promise<SyncPushBatchOutcome> {
    this.assertWritable("applyPushBatch");
    await this.init();
    assertValidTenantUserId(userId);

    return this.withWriteLock(async () => {
      let claimedLegacy = false;
      if (
        actorRole === "owner" &&
        this.tenants.has(LEGACY_UNCLAIMED_TENANT_KEY)
      ) {
        claimedLegacy = this.claimLegacyLocked(userId);
      }

      const tenant = this.getOrCreateTenant(userId);
      const startCursor = tenant.serverCursor;
      const results: SyncPushItemResult[] = [];
      const affectedTables = new Set<EntityTableName>();
      let mutated = claimedLegacy;

      for (const op of request.operations) {
        const result = this.applySingleOperation(tenant, op);
        results.push(result);
        if (result.outcome === "applied") {
          affectedTables.add(op.entityTable);
          mutated = true;
        }
      }

      if (mutated) {
        await this.persistMutex.flush();
        await this.refreshDiskFingerprint();
      }

      const serverTime = Date.now();
      return {
        response: {
          ok: true,
          serverTime,
          serverCursor: tenant.serverCursor,
          results,
        },
        affectedTables: [...affectedTables],
        cursorAdvanced: tenant.serverCursor > startCursor,
      };
    });
  }

  private applySingleOperation(
    tenant: TenantJournalState,
    op: OutboxPushOperation,
  ): SyncPushItemResult {
    const key = entityKey(op.entityTable, op.entityId);

    const alreadyProcessed = tenant.processedOpsMap.get(op.opId);
    if (alreadyProcessed) {
      const currentEnv = tenant.entities.get(key);
      return {
        opId: op.opId,
        outcome: "duplicate_ignored",
        serverCursor: alreadyProcessed.serverCursor,
        effectiveUpdatedAt: alreadyProcessed.effectiveUpdatedAt,
        authoritativeRecord: currentEnv?.record ?? null,
      };
    }

    const serverNow = Date.now();
    const clampedTs = Math.min(op.clientTimestamp, serverNow);
    const existing = tenant.entities.get(key);

    if (op.operation === "CREATE") {
      return this.applyCreate(tenant, op, existing, clampedTs, serverNow);
    }
    if (op.operation === "UPDATE") {
      return this.applyUpdate(tenant, op, existing, clampedTs, serverNow);
    }
    return this.applyDelete(tenant, op, existing, clampedTs, serverNow);
  }

  private applyCreate(
    tenant: TenantJournalState,
    op: OutboxPushOperation,
    existing: StoredEntityEnvelope | undefined,
    clampedTs: number,
    serverNow: number,
  ): SyncPushItemResult {
    const schema = ENTITY_RECORD_SCHEMAS[op.entityTable];
    const parsed = schema.safeParse(op.payload);
    if (!parsed.success) {
      return {
        opId: op.opId,
        outcome: "rejected_validation",
        serverCursor: tenant.serverCursor,
        reason:
          parsed.error.issues[0]?.message ??
          "Bản ghi CREATE không đạt kiểm duyệt lược đồ.",
      };
    }

    const key = entityKey(op.entityTable, op.entityId);
    const cleanIncoming = stripLocalOnlyFields(
      parsed.data as unknown as Record<string, unknown>,
    );

    if (!existing) {
      const effectiveUpdatedAt = clampedTs;
      const candidate = {
        ...cleanIncoming,
        updatedAt: effectiveUpdatedAt,
        syncStatus: "synced" as const,
      };
      const validated = schema.safeParse(candidate);
      if (!validated.success) {
        return {
          opId: op.opId,
          outcome: "rejected_validation",
          serverCursor: tenant.serverCursor,
          reason:
            validated.error.issues[0]?.message ??
            "Không thể chuẩn hóa bản ghi CREATE.",
        };
      }

      const nextCursor = tenant.serverCursor + 1;
      tenant.serverCursor = nextCursor;
      const envelope: StoredEntityEnvelope = {
        entityTable: op.entityTable,
        entityId: op.entityId,
        cursor: nextCursor,
        record: validated.data as ValidatedEntityRecord,
        fieldTimestamps: buildInitialFieldTimestamps(
          validated.data as unknown as Record<string, unknown>,
          clampedTs,
        ),
      };
      tenant.entities.set(key, envelope);
      this.recordProcessedOp(tenant, {
        opId: op.opId,
        serverCursor: nextCursor,
        outcome: "applied",
        effectiveUpdatedAt,
        entityTable: op.entityTable,
        entityId: op.entityId,
      });

      return {
        opId: op.opId,
        outcome: "applied",
        serverCursor: nextCursor,
        effectiveUpdatedAt,
      };
    }

    if (existing.record.deletedAt !== null) {
      const deletedTs =
        existing.fieldTimestamps.deletedAt ?? existing.record.updatedAt;
      if (clampedTs < deletedTs) {
        this.recordProcessedOp(tenant, {
          opId: op.opId,
          serverCursor: tenant.serverCursor,
          outcome: "stale_ignored",
          effectiveUpdatedAt: existing.record.updatedAt,
          entityTable: op.entityTable,
          entityId: op.entityId,
        });
        return {
          opId: op.opId,
          outcome: "stale_ignored",
          serverCursor: tenant.serverCursor,
          effectiveUpdatedAt: existing.record.updatedAt,
          authoritativeRecord: existing.record,
          reason:
            "Bản ghi đã bị xóa mềm với mốc thời gian mới hơn trên máy chủ.",
        };
      }
    }

    const existingObj = stripLocalOnlyFields(
      existing.record as unknown as Record<string, unknown>,
    );
    const mergedObj: Record<string, unknown> = { ...existingObj };
    const nextFieldTs: Record<string, number> = { ...existing.fieldTimestamps };
    let appliedAny = false;

    for (const [field, value] of Object.entries(cleanIncoming)) {
      if (META_EXCLUDED_FIELDS.has(field)) continue;
      const prevFieldTs = nextFieldTs[field] ?? 0;
      if (clampedTs >= prevFieldTs) {
        mergedObj[field] = value;
        nextFieldTs[field] = Math.min(serverNow, clampedTs);
        appliedAny = true;
      }
    }

    if (!appliedAny) {
      this.recordProcessedOp(tenant, {
        opId: op.opId,
        serverCursor: tenant.serverCursor,
        outcome: "stale_ignored",
        effectiveUpdatedAt: existing.record.updatedAt,
        entityTable: op.entityTable,
        entityId: op.entityId,
      });
      return {
        opId: op.opId,
        outcome: "stale_ignored",
        serverCursor: tenant.serverCursor,
        effectiveUpdatedAt: existing.record.updatedAt,
        authoritativeRecord: existing.record,
      };
    }

    const effectiveUpdatedAt = Math.max(clampedTs, existing.record.updatedAt + 1);
    mergedObj.updatedAt = effectiveUpdatedAt;
    mergedObj.syncStatus = "synced";

    const validated = schema.safeParse(mergedObj);
    if (!validated.success) {
      return {
        opId: op.opId,
        outcome: "rejected_validation",
        serverCursor: tenant.serverCursor,
        reason:
          validated.error.issues[0]?.message ??
          "Bản ghi hợp nhất CREATE không hợp lệ.",
      };
    }

    const nextCursor = tenant.serverCursor + 1;
    tenant.serverCursor = nextCursor;
    const authoritative = validated.data as ValidatedEntityRecord;
    tenant.entities.set(key, {
      entityTable: op.entityTable,
      entityId: op.entityId,
      cursor: nextCursor,
      record: authoritative,
      fieldTimestamps: nextFieldTs,
    });
    this.recordProcessedOp(tenant, {
      opId: op.opId,
      serverCursor: nextCursor,
      outcome: "applied",
      effectiveUpdatedAt,
      entityTable: op.entityTable,
      entityId: op.entityId,
    });

    return {
      opId: op.opId,
      outcome: "applied",
      serverCursor: nextCursor,
      effectiveUpdatedAt,
      authoritativeRecord: authoritative,
    };
  }

  private applyUpdate(
    tenant: TenantJournalState,
    op: OutboxPushOperation,
    existing: StoredEntityEnvelope | undefined,
    clampedTs: number,
    serverNow: number,
  ): SyncPushItemResult {
    const schema = ENTITY_RECORD_SCHEMAS[op.entityTable];
    const key = entityKey(op.entityTable, op.entityId);

    if (!existing) {
      const fullParsed = schema.safeParse(op.payload);
      if (!fullParsed.success) {
        return {
          opId: op.opId,
          outcome: "rejected_validation",
          serverCursor: tenant.serverCursor,
          reason:
            "Không tìm thấy bản ghi gốc trên máy chủ cho thao tác UPDATE từng phần.",
        };
      }

      const cleanFull = stripLocalOnlyFields(
        fullParsed.data as unknown as Record<string, unknown>,
      );
      const effectiveUpdatedAt = clampedTs;
      const validated = schema.safeParse({
        ...cleanFull,
        updatedAt: effectiveUpdatedAt,
        syncStatus: "synced",
      });

      if (!validated.success) {
        return {
          opId: op.opId,
          outcome: "rejected_validation",
          serverCursor: tenant.serverCursor,
          reason:
            validated.error.issues[0]?.message ??
            "Không thể khởi tạo bản ghi từ UPDATE.",
        };
      }

      const nextCursor = tenant.serverCursor + 1;
      tenant.serverCursor = nextCursor;
      const touchedSet = new Set<string>([
        ...(op.changedFields ?? []),
        ...Object.keys(op.numericDeltas ?? {}),
      ]);
      const baseTs =
        op.baseUpdatedAt !== null && op.baseUpdatedAt >= 0
          ? Math.min(op.baseUpdatedAt, clampedTs)
          : 0;
      const initialFieldTs: Record<string, number> = {};
      for (const field of Object.keys(
        validated.data as unknown as Record<string, unknown>,
      )) {
        if (META_EXCLUDED_FIELDS.has(field)) continue;
        initialFieldTs[field] =
          touchedSet.size === 0 || touchedSet.has(field) ? clampedTs : baseTs;
      }

      tenant.entities.set(key, {
        entityTable: op.entityTable,
        entityId: op.entityId,
        cursor: nextCursor,
        record: validated.data as ValidatedEntityRecord,
        fieldTimestamps: initialFieldTs,
      });
      this.recordProcessedOp(tenant, {
        opId: op.opId,
        serverCursor: nextCursor,
        outcome: "applied",
        effectiveUpdatedAt,
        entityTable: op.entityTable,
        entityId: op.entityId,
      });

      return {
        opId: op.opId,
        outcome: "applied",
        serverCursor: nextCursor,
        effectiveUpdatedAt,
      };
    }

    if (existing.record.deletedAt !== null) {
      const deletedTs =
        existing.fieldTimestamps.deletedAt ?? existing.record.updatedAt;
      const isExplicitUndoDelete =
        Boolean(op.changedFields?.includes("deletedAt")) &&
        op.payload.deletedAt === null &&
        clampedTs >= deletedTs;

      if (!isExplicitUndoDelete) {
        this.recordProcessedOp(tenant, {
          opId: op.opId,
          serverCursor: tenant.serverCursor,
          outcome: "stale_ignored",
          effectiveUpdatedAt: existing.record.updatedAt,
          entityTable: op.entityTable,
          entityId: op.entityId,
        });
        return {
          opId: op.opId,
          outcome: "stale_ignored",
          serverCursor: tenant.serverCursor,
          effectiveUpdatedAt: existing.record.updatedAt,
          authoritativeRecord: existing.record,
          reason: "Bản ghi đã bị xóa mềm trên máy chủ (Tombstone Guard).",
        };
      }
    }

    const existingObj = stripLocalOnlyFields(
      existing.record as unknown as Record<string, unknown>,
    );
    const mergedObj: Record<string, unknown> = { ...existingObj };
    const nextFieldTs: Record<string, number> = { ...existing.fieldTimestamps };
    const allowedAdditive = new Set(
      ADDITIVE_NUMERIC_FIELDS_BY_TABLE[op.entityTable],
    );
    const deltaEntries = op.numericDeltas
      ? Object.entries(op.numericDeltas)
      : [];
    const deltaFieldSet = new Set(deltaEntries.map(([field]) => field));

    let appliedAny = false;
    let mergedWithOtherState = false;

    for (const [field, delta] of deltaEntries) {
      if (!allowedAdditive.has(field)) {
        return {
          opId: op.opId,
          outcome: "rejected_validation",
          serverCursor: tenant.serverCursor,
          reason: `Trường "${field}" không hỗ trợ numericDeltas trên bảng "${op.entityTable}".`,
        };
      }

      const prevNumeric =
        typeof existingObj[field] === "number" &&
        Number.isFinite(existingObj[field])
          ? (existingObj[field] as number)
          : 0;
      let nextNumeric = Math.max(0, Math.round(prevNumeric + delta));
      if (op.entityTable === "dailyVitals" && field === "waterMl") {
        nextNumeric = Math.min(10_000, nextNumeric);
      }

      mergedObj[field] = nextNumeric;
      nextFieldTs[field] = Math.min(
        serverNow,
        Math.max(nextFieldTs[field] ?? 0, clampedTs),
      );
      appliedAny = true;

      if (op.payload[field] !== undefined && op.payload[field] !== nextNumeric) {
        mergedWithOtherState = true;
      }
    }

    const candidateFields =
      op.changedFields && op.changedFields.length > 0
        ? op.changedFields
        : Object.keys(op.payload);

    for (const field of candidateFields) {
      if (META_EXCLUDED_FIELDS.has(field)) continue;
      if (deltaFieldSet.has(field)) continue;
      if (!Object.prototype.hasOwnProperty.call(op.payload, field)) continue;

      const existingFieldTs = nextFieldTs[field] ?? 0;
      if (clampedTs >= existingFieldTs) {
        mergedObj[field] = op.payload[field];
        nextFieldTs[field] = Math.min(serverNow, clampedTs);
        appliedAny = true;
      } else {
        mergedWithOtherState = true;
      }
    }

    if (!appliedAny) {
      this.recordProcessedOp(tenant, {
        opId: op.opId,
        serverCursor: tenant.serverCursor,
        outcome: "stale_ignored",
        effectiveUpdatedAt: existing.record.updatedAt,
        entityTable: op.entityTable,
        entityId: op.entityId,
      });
      return {
        opId: op.opId,
        outcome: "stale_ignored",
        serverCursor: tenant.serverCursor,
        effectiveUpdatedAt: existing.record.updatedAt,
        authoritativeRecord: existing.record,
        reason:
          "Mọi trường cập nhật đều cũ hơn trạng thái hiện tại trên máy chủ.",
      };
    }

    const effectiveUpdatedAt = Math.max(clampedTs, existing.record.updatedAt + 1);
    mergedObj.updatedAt = effectiveUpdatedAt;
    mergedObj.syncStatus = "synced";

    const validated = schema.safeParse(mergedObj);
    if (!validated.success) {
      return {
        opId: op.opId,
        outcome: "rejected_validation",
        serverCursor: tenant.serverCursor,
        reason:
          validated.error.issues[0]?.message ??
          "Bản ghi sau hợp nhất trường không đạt kiểm duyệt lược đồ.",
      };
    }

    const authoritative = validated.data as ValidatedEntityRecord;
    if (
      !mergedWithOtherState &&
      payloadDiffersFromMerged(
        op.payload,
        authoritative as unknown as Record<string, unknown>,
      )
    ) {
      mergedWithOtherState = true;
    }

    const nextCursor = tenant.serverCursor + 1;
    tenant.serverCursor = nextCursor;
    tenant.entities.set(key, {
      entityTable: op.entityTable,
      entityId: op.entityId,
      cursor: nextCursor,
      record: authoritative,
      fieldTimestamps: nextFieldTs,
    });
    this.recordProcessedOp(tenant, {
      opId: op.opId,
      serverCursor: nextCursor,
      outcome: "applied",
      effectiveUpdatedAt,
      entityTable: op.entityTable,
      entityId: op.entityId,
    });

    return {
      opId: op.opId,
      outcome: "applied",
      serverCursor: nextCursor,
      effectiveUpdatedAt,
      ...(mergedWithOtherState ? { authoritativeRecord: authoritative } : {}),
    };
  }

  private applyDelete(
    tenant: TenantJournalState,
    op: OutboxPushOperation,
    existing: StoredEntityEnvelope | undefined,
    clampedTs: number,
    serverNow: number,
  ): SyncPushItemResult {
    const schema = ENTITY_RECORD_SCHEMAS[op.entityTable];
    const key = entityKey(op.entityTable, op.entityId);
    const rawDeletedAt = op.payload.deletedAt;
    const clampedDeletedAt =
      typeof rawDeletedAt === "number" &&
      Number.isFinite(rawDeletedAt) &&
      rawDeletedAt > 0
        ? Math.min(Math.floor(rawDeletedAt), serverNow)
        : Math.max(1, clampedTs);

    if (!existing) {
      const fullParsed = schema.safeParse({
        ...op.payload,
        deletedAt: clampedDeletedAt,
        updatedAt: clampedTs,
        syncStatus: "synced",
      });
      if (fullParsed.success) {
        const nextCursor = tenant.serverCursor + 1;
        tenant.serverCursor = nextCursor;
        const authoritative = fullParsed.data as ValidatedEntityRecord;
        tenant.entities.set(key, {
          entityTable: op.entityTable,
          entityId: op.entityId,
          cursor: nextCursor,
          record: authoritative,
          fieldTimestamps: buildInitialFieldTimestamps(
            authoritative as unknown as Record<string, unknown>,
            clampedTs,
          ),
        });
        this.recordProcessedOp(tenant, {
          opId: op.opId,
          serverCursor: nextCursor,
          outcome: "applied",
          effectiveUpdatedAt: clampedTs,
          entityTable: op.entityTable,
          entityId: op.entityId,
        });
        return {
          opId: op.opId,
          outcome: "applied",
          serverCursor: nextCursor,
          effectiveUpdatedAt: clampedTs,
        };
      }

      const nextCursor = tenant.serverCursor + 1;
      tenant.serverCursor = nextCursor;
      this.recordProcessedOp(tenant, {
        opId: op.opId,
        serverCursor: nextCursor,
        outcome: "applied",
        effectiveUpdatedAt: clampedTs,
        entityTable: op.entityTable,
        entityId: op.entityId,
      });
      return {
        opId: op.opId,
        outcome: "applied",
        serverCursor: nextCursor,
        effectiveUpdatedAt: clampedTs,
      };
    }

    if (existing.record.deletedAt !== null) {
      this.recordProcessedOp(tenant, {
        opId: op.opId,
        serverCursor: tenant.serverCursor,
        outcome: "stale_ignored",
        effectiveUpdatedAt: existing.record.updatedAt,
        entityTable: op.entityTable,
        entityId: op.entityId,
      });
      return {
        opId: op.opId,
        outcome: "stale_ignored",
        serverCursor: tenant.serverCursor,
        effectiveUpdatedAt: existing.record.updatedAt,
        authoritativeRecord: existing.record,
      };
    }

    const prevDeletedTs = existing.fieldTimestamps.deletedAt ?? 0;
    if (clampedTs < prevDeletedTs) {
      this.recordProcessedOp(tenant, {
        opId: op.opId,
        serverCursor: tenant.serverCursor,
        outcome: "stale_ignored",
        effectiveUpdatedAt: existing.record.updatedAt,
        entityTable: op.entityTable,
        entityId: op.entityId,
      });
      return {
        opId: op.opId,
        outcome: "stale_ignored",
        serverCursor: tenant.serverCursor,
        effectiveUpdatedAt: existing.record.updatedAt,
        authoritativeRecord: existing.record,
        reason: "Thao tác xóa cũ hơn lần khôi phục gần nhất trên máy chủ.",
      };
    }

    const effectiveUpdatedAt = Math.max(clampedTs, existing.record.updatedAt + 1);
    const softDeletedObj = {
      ...stripLocalOnlyFields(
        existing.record as unknown as Record<string, unknown>,
      ),
      deletedAt: Math.max(1, clampedDeletedAt),
      updatedAt: effectiveUpdatedAt,
      syncStatus: "synced" as const,
    };
    const validated = schema.safeParse(softDeletedObj);
    if (!validated.success) {
      return {
        opId: op.opId,
        outcome: "rejected_validation",
        serverCursor: tenant.serverCursor,
        reason:
          validated.error.issues[0]?.message ??
          "Không thể tạo tombstone xóa mềm hợp lệ.",
      };
    }

    const nextFieldTs: Record<string, number> = {
      ...existing.fieldTimestamps,
      deletedAt: Math.min(serverNow, clampedTs),
    };
    const nextCursor = tenant.serverCursor + 1;
    tenant.serverCursor = nextCursor;
    tenant.entities.set(key, {
      entityTable: op.entityTable,
      entityId: op.entityId,
      cursor: nextCursor,
      record: validated.data as ValidatedEntityRecord,
      fieldTimestamps: nextFieldTs,
    });
    this.recordProcessedOp(tenant, {
      opId: op.opId,
      serverCursor: nextCursor,
      outcome: "applied",
      effectiveUpdatedAt,
      entityTable: op.entityTable,
      entityId: op.entityId,
    });

    return {
      opId: op.opId,
      outcome: "applied",
      serverCursor: nextCursor,
      effectiveUpdatedAt,
    };
  }

  async pullChangesSince(
    userId: string,
    sinceCursor: number,
    limit: number,
    actorRole?: AccountRole,
  ): Promise<SyncPullResponse> {
    await this.init();
    await this.reloadIfDiskChanged();
    assertValidTenantUserId(userId);

    if (
      !this.readOnly &&
      actorRole === "owner" &&
      this.tenants.has(LEGACY_UNCLAIMED_TENANT_KEY) &&
      !this.tenants.has(userId)
    ) {
      await this.claimLegacyForOwner(userId);
    }

    const tenant = this.tenants.get(userId) ?? {
      serverCursor: 0,
      minRetainedCursor: 0,
      entities: new Map<string, StoredEntityEnvelope>(),
      processedOpsList: [],
      processedOpsMap: new Map<string, ProcessedOpEntry>(),
    };
    const serverTime = Date.now();

    const resetRequired =
      sinceCursor > tenant.serverCursor ||
      (sinceCursor > 0 && sinceCursor < tenant.minRetainedCursor);

    if (resetRequired) {
      return {
        ok: true,
        serverTime,
        serverCursor: tenant.serverCursor,
        nextCursor: tenant.serverCursor,
        hasMore: false,
        resetRequired: true,
        changes: [],
      };
    }

    const matching: StoredEntityEnvelope[] = [];
    for (const env of tenant.entities.values()) {
      if (env.cursor > sinceCursor) {
        matching.push(env);
      }
    }

    matching.sort((a, b) => a.cursor - b.cursor);

    const hasMore = matching.length > limit;
    const page = hasMore ? matching.slice(0, limit) : matching;
    const changes = page.map(toSyncChangeEntry);

    const nextCursor = hasMore
      ? page[page.length - 1]!.cursor
      : Math.max(
          sinceCursor,
          page.length > 0 ? page[page.length - 1]!.cursor : 0,
          tenant.serverCursor,
        );

    return {
      ok: true,
      serverTime,
      serverCursor: tenant.serverCursor,
      nextCursor,
      hasMore,
      resetRequired: false,
      changes,
    };
  }
}
