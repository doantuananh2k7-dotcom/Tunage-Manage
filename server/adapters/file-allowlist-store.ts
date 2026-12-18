import crypto from "node:crypto";
import fs from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  AllowlistSeatSchema,
  MAX_ALLOWED_SEATS,
  NormalizedEmailSchema,
} from "../../shared/contracts";
import type {
  AllowlistSeat,
  CreateAllowlistInviteRequest,
} from "../../shared/contracts";
import type {
  AddAllowlistSeatResult,
  AllowlistMemberVerification,
  AllowlistPrecheckResult,
  AllowlistStorePort,
  RevokeAllowlistSeatResult,
} from "../ports";
import { AsyncPersistMutex } from "./async-persist-mutex";

const ALLOWLIST_SCHEMA_VERSION = 1 as const;
const DEFAULT_OWNER_EMAIL = "tuananh@tanage.local";
const DEFAULT_OWNER_NAME = "Tuấn Anh";
const INVITE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

interface PersistedAllowlistFile {
  readonly schemaVersion: typeof ALLOWLIST_SCHEMA_VERSION;
  readonly updatedAt: number;
  readonly seats: AllowlistSeat[];
}

export interface FileAllowlistStoreOptions {
  readonly filePath?: string;
  readonly ownerEmail?: string;
  readonly ownerName?: string;
  readonly seedAllowlistEmails?: readonly string[];
  readonly maxSeats?: number;
  /**
   * When `true` (automatically enforced when `TANAGE_SERVER_ROLE=worker`), this store
   * operates strictly read-only and NEVER writes to `tanage-allowlist.json`, preventing
   * cross-process disk races outside `AsyncPersistMutex`.
   */
  readonly readOnly?: boolean;
}

function normalizeEmailValue(email: string): string {
  return email.trim().toLowerCase();
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time comparison via fixed 32-byte SHA-256 digests so
 * `crypto.timingSafeEqual` never throws RangeError on mismatched input lengths.
 */
function constantTimeInviteCodeEqual(expected: string, actual: string): boolean {
  const expectedNorm = expected.trim().toUpperCase();
  const actualNorm = actual.trim().toUpperCase();
  if (expectedNorm.length === 0 || actualNorm.length === 0) {
    return false;
  }
  const expectedHash = sha256Digest(expectedNorm);
  const actualHash = sha256Digest(actualNorm);
  return crypto.timingSafeEqual(expectedHash, actualHash);
}

function generateInviteCode(): string {
  const bytes = crypto.randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i += 1) {
    const idx = bytes[i]! % INVITE_CODE_ALPHABET.length;
    raw += INVITE_CODE_ALPHABET[idx]!;
  }
  return `TNG-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function deriveDefaultDisplayName(email: string): string {
  const localPart = email.split("@")[0] ?? "Thành viên";
  const cleaned = localPart
    .replace(/[._-]+/g, " ")
    .trim()
    .slice(0, 60);
  if (!cleaned) return "Thành viên Tanage";
  return cleaned
    .split(/\s+/)
    .map((word) =>
      word.length > 0 ? word[0]!.toUpperCase() + word.slice(1) : "",
    )
    .join(" ")
    .slice(0, 60);
}

function parseEnvEmailList(rawValue: string | undefined): string[] {
  if (!rawValue) return [];
  return rawValue
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * File-backed 10-Seat Personal Allowlist Store (`AllowlistStorePort`):
 * - O(1) RAM `Map<normalizedEmail, AllowlistSeat>` verification on every request
 * - Hard cap of 10 active seats (`status !== "revoked"`), including Owner seat #1
 * - Constant-time SHA-256 `inviteCode` verification on first claim
 * - Strict protection against revoking the Owner seat (`FORBIDDEN_SELF_REVOKE`)
 * - Atomic disk persistence via `AsyncPersistMutex` at `.data/tanage-allowlist.json`
 * - Layer 6 `reloadIfDiskChanged()` checks `fs.stat` (`mtimeMs` & `size`) so a split
 *   `TANAGE_SERVER_ROLE=worker` process immediately sees seat revocations/claims from
 *   `TANAGE_SERVER_ROLE=api` (multi-host horizontal scaling across separate physical
 *   servers completes when migrating to PostgreSQL + Redis in Layers 7–8).
 */
export class FileAllowlistStore implements AllowlistStorePort {
  private readonly filePath: string;
  private readonly ownerEmail: string;
  private readonly ownerName: string;
  private readonly seedAllowlistEmails: readonly string[];
  private readonly maxSeats: number;
  private readonly readOnly: boolean;

  private readonly seats = new Map<string, AllowlistSeat>();
  private readonly persistMutex: AsyncPersistMutex;
  private writeLock: Promise<void> = Promise.resolve();
  private initialized = false;
  private lastLoadedMtimeMs: number | null = null;
  private lastLoadedSize: number | null = null;

  constructor(options: FileAllowlistStoreOptions = {}) {
    this.filePath =
      options.filePath ??
      process.env.TANAGE_ALLOWLIST_PATH ??
      path.resolve(process.cwd(), ".data", "tanage-allowlist.json");
    this.readOnly =
      options.readOnly ??
      process.env.TANAGE_SERVER_ROLE?.trim().toLowerCase() === "worker";

    const envOwnerRaw =
      options.ownerEmail ??
      process.env.TANAGE_OWNER_EMAIL ??
      DEFAULT_OWNER_EMAIL;
    const ownerParsed = NormalizedEmailSchema.safeParse(envOwnerRaw);
    this.ownerEmail = ownerParsed.success
      ? ownerParsed.data
      : DEFAULT_OWNER_EMAIL;

    const rawOwnerName = (
      options.ownerName ??
      process.env.TANAGE_OWNER_NAME ??
      DEFAULT_OWNER_NAME
    )
      .trim()
      .slice(0, 60);
    this.ownerName = rawOwnerName.length > 0 ? rawOwnerName : DEFAULT_OWNER_NAME;

    this.seedAllowlistEmails =
      options.seedAllowlistEmails ??
      parseEnvEmailList(process.env.TANAGE_ALLOWLIST_EMAILS);

    const requestedMax = options.maxSeats ?? MAX_ALLOWED_SEATS;
    this.maxSeats = Math.max(
      1,
      Math.min(MAX_ALLOWED_SEATS, Math.floor(requestedMax)),
    );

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

  getOwnerEmail(): string {
    return this.ownerEmail;
  }

  getMaxSeats(): number {
    return this.maxSeats;
  }

  normalizeEmail(email: string): string {
    return normalizeEmailValue(email);
  }

  private assertWritable(operation: string): void {
    if (this.readOnly) {
      throw new Error(
        `[tanage-allowlist] Quy trình ở chế độ chỉ đọc (TANAGE_SERVER_ROLE=worker) không được phép ghi danh sách ghế (${operation}).`,
      );
    }
  }

  private parseSeatsRawToMap(raw: string): Map<string, AllowlistSeat> | null {
    const parsed = JSON.parse(raw) as Partial<PersistedAllowlistFile>;
    if (
      !parsed ||
      parsed.schemaVersion !== ALLOWLIST_SCHEMA_VERSION ||
      !Array.isArray(parsed.seats)
    ) {
      return null;
    }
    const nextSeats = new Map<string, AllowlistSeat>();
    for (const candidate of parsed.seats) {
      const checked = AllowlistSeatSchema.safeParse(candidate);
      if (!checked.success) continue;
      nextSeats.set(checked.data.email, checked.data);
    }
    return nextSeats;
  }

  private replaceSeatsFromMap(nextMap: Map<string, AllowlistSeat>): void {
    this.seats.clear();
    for (const [email, seat] of nextMap.entries()) {
      this.seats.set(email, seat);
    }
  }

  private async refreshDiskFingerprint(): Promise<void> {
    try {
      const info = await stat(this.filePath);
      this.lastLoadedMtimeMs = info.mtimeMs;
      this.lastLoadedSize = info.size;
    } catch {
      // Preserve prior fingerprint on transient stat failure
    }
  }

  /**
   * Checks `fs.stat` (`mtimeMs` & `size`) before reading from disk.
   * Builds a staging Map inside try/catch so transient `fs.rename` overlaps
   * never wipe the last valid RAM snapshot.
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
      const nextSeats = this.parseSeatsRawToMap(raw);
      if (!nextSeats) return false;
      this.replaceSeatsFromMap(nextSeats);
      this.lastLoadedMtimeMs = info.mtimeMs;
      this.lastLoadedSize = info.size;
      return true;
    } catch {
      return false;
    }
  }

  private reloadIfDiskChangedSync(): boolean {
    if (!this.initialized) return false;
    try {
      const info = fs.statSync(this.filePath);
      if (
        this.lastLoadedMtimeMs !== null &&
        this.lastLoadedSize !== null &&
        info.mtimeMs === this.lastLoadedMtimeMs &&
        info.size === this.lastLoadedSize
      ) {
        return false;
      }

      const raw = fs.readFileSync(this.filePath, "utf8");
      const nextSeats = this.parseSeatsRawToMap(raw);
      if (!nextSeats) return false;
      this.replaceSeatsFromMap(nextSeats);
      this.lastLoadedMtimeMs = info.mtimeMs;
      this.lastLoadedSize = info.size;
      return true;
    } catch {
      return false;
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    let dirty = false;

    try {
      const info = await stat(this.filePath);
      const raw = await readFile(this.filePath, "utf8");
      const nextSeats = this.parseSeatsRawToMap(raw);
      if (nextSeats) {
        this.replaceSeatsFromMap(nextSeats);
        this.lastLoadedMtimeMs = info.mtimeMs;
        this.lastLoadedSize = info.size;
      }
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ENOENT") {
        dirty = true;
      } else {
        console.warn(
          "[tanage-allowlist] Could not read existing allowlist file, rebuilding from environment:",
          error,
        );
        this.seats.clear();
        dirty = true;
      }
    }

    const nowMs = Date.now();

    // Ensure Owner seat #1 always exists and is active
    const existingOwner = this.seats.get(this.ownerEmail);
    if (!existingOwner) {
      this.seats.set(this.ownerEmail, {
        email: this.ownerEmail,
        displayName: this.ownerName,
        role: "owner",
        inviteCode: null,
        requireInviteCodeOnFirstClaim: false,
        status: "invited",
        claimedByUserId: null,
        addedAt: nowMs,
        claimedAt: null,
      });
      dirty = true;
    } else if (
      existingOwner.role !== "owner" ||
      existingOwner.status === "revoked"
    ) {
      this.seats.set(this.ownerEmail, {
        ...existingOwner,
        role: "owner",
        status: existingOwner.claimedByUserId ? "claimed" : "invited",
      });
      dirty = true;
    }

    // Seed additional allowlist emails from environment while strictly enforcing MAX_ALLOWED_SEATS
    const skippedOverflowEmails: string[] = [];
    for (const rawEmail of this.seedAllowlistEmails) {
      const parsedEmail = NormalizedEmailSchema.safeParse(rawEmail);
      if (!parsedEmail.success) {
        console.warn(
          `[tanage-allowlist] Bỏ qua email không hợp lệ trong TANAGE_ALLOWLIST_EMAILS: "${rawEmail}"`,
        );
        continue;
      }
      const normalized = parsedEmail.data;
      if (this.seats.has(normalized)) continue;

      if (this.countActiveSeatsLocked() >= this.maxSeats) {
        skippedOverflowEmails.push(normalized);
        continue;
      }

      this.seats.set(normalized, {
        email: normalized,
        displayName: deriveDefaultDisplayName(normalized),
        role: "member",
        inviteCode: null,
        requireInviteCodeOnFirstClaim: false,
        status: "invited",
        claimedByUserId: null,
        addedAt: nowMs,
        claimedAt: null,
      });
      dirty = true;
    }

    if (skippedOverflowEmails.length > 0) {
      console.warn(
        `[tanage-allowlist] TANAGE_ALLOWLIST_EMAILS vượt trần ${this.maxSeats} ghế hoạt động. Chỉ nạp đủ ${this.maxSeats} ghế đầu; bỏ qua ${skippedOverflowEmails.length} email dư: ${skippedOverflowEmails.join(", ")}`,
      );
    }

    if (dirty && !this.readOnly) {
      await this.persistMutex.flush();
      await this.refreshDiskFingerprint();
    }
  }

  async close(): Promise<void> {
    await this.writeLock;
    await this.persistMutex.drain();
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
    const payload: PersistedAllowlistFile = {
      schemaVersion: ALLOWLIST_SCHEMA_VERSION,
      updatedAt: Date.now(),
      seats: [...this.listSeatsLocked()],
    };
    return JSON.stringify(payload, null, 2);
  }

  private countActiveSeatsLocked(): number {
    let active = 0;
    for (const seat of this.seats.values()) {
      if (seat.status !== "revoked") {
        active += 1;
      }
    }
    return active;
  }

  private listSeatsLocked(): readonly AllowlistSeat[] {
    return [...this.seats.values()]
      .map((seat) => ({ ...seat }))
      .sort((a, b) => {
        if (a.role !== b.role) return a.role === "owner" ? -1 : 1;
        if (a.status !== b.status) {
          const order = { claimed: 0, invited: 1, revoked: 2 } as const;
          return order[a.status] - order[b.status];
        }
        return a.addedAt - b.addedAt;
      });
  }

  getSeatByEmail(email: string): AllowlistSeat | null {
    this.reloadIfDiskChangedSync();
    const normalized = normalizeEmailValue(email);
    const seat = this.seats.get(normalized);
    return seat ? { ...seat } : null;
  }

  getSeatByUserId(userId: string): AllowlistSeat | null {
    this.reloadIfDiskChangedSync();
    const trimmed = userId.trim();
    if (!trimmed) return null;
    for (const seat of this.seats.values()) {
      if (seat.claimedByUserId === trimmed) {
        return { ...seat };
      }
    }
    return null;
  }

  isEmailActive(email: string): boolean {
    this.reloadIfDiskChangedSync();
    const seat = this.seats.get(normalizeEmailValue(email));
    return seat !== undefined && seat.status !== "revoked";
  }

  isUserActive(userId: string): boolean {
    const seat = this.getSeatByUserId(userId);
    return seat !== null && seat.status !== "revoked";
  }

  countActiveSeats(): number {
    this.reloadIfDiskChangedSync();
    return this.countActiveSeatsLocked();
  }

  listSeats(): readonly AllowlistSeat[] {
    this.reloadIfDiskChangedSync();
    return this.listSeatsLocked();
  }

  verifyActiveMember(
    email: string,
    userId?: string,
  ): AllowlistMemberVerification {
    this.reloadIfDiskChangedSync();
    const normalized = normalizeEmailValue(email);
    const seat = this.seats.get(normalized);

    if (!seat) {
      return {
        ok: false,
        code: "FORBIDDEN_NOT_INVITED",
        message:
          "Email này chưa nằm trong danh sách 10 tài khoản được cấp quyền của máy chủ Tanage.",
      };
    }

    if (seat.status === "revoked") {
      return {
        ok: false,
        code: "FORBIDDEN_SEAT_REVOKED",
        message:
          "Ghế tài khoản của bạn đã bị Chủ máy chủ thu hồi quyền truy cập.",
      };
    }

    if (
      userId &&
      seat.claimedByUserId !== null &&
      seat.claimedByUserId !== userId
    ) {
      return {
        ok: false,
        code: "FORBIDDEN_SEAT_REVOKED",
        message:
          "Phiên định danh không khớp với tài khoản đã gắn cho ghế này.",
      };
    }

    return { ok: true, seat: { ...seat } };
  }

  verifyInvitePrecheck(
    email: string,
    inviteCode?: string,
  ): AllowlistPrecheckResult {
    this.reloadIfDiskChangedSync();
    const normalized = normalizeEmailValue(email);
    const seat = this.seats.get(normalized);

    if (!seat) {
      return {
        ok: false,
        code: "FORBIDDEN_NOT_INVITED",
        message:
          "Email này chưa được cấp ghế trong danh sách 10 tài khoản cá nhân của máy chủ.",
      };
    }

    if (seat.status === "revoked") {
      return {
        ok: false,
        code: "FORBIDDEN_SEAT_REVOKED",
        message:
          "Ghế tài khoản của email này đã bị thu hồi quyền truy cập.",
      };
    }

    const requiresInviteCode =
      seat.status === "invited" && seat.requireInviteCodeOnFirstClaim;

    if (requiresInviteCode) {
      if (!seat.inviteCode || !inviteCode) {
        return {
          ok: false,
          code: "FORBIDDEN_INVALID_INVITE_CODE",
          message:
            "Ghế này yêu cầu nhập Mã mời hợp lệ cho lần kích hoạt đầu tiên.",
        };
      }

      if (!constantTimeInviteCodeEqual(seat.inviteCode, inviteCode)) {
        return {
          ok: false,
          code: "FORBIDDEN_INVALID_INVITE_CODE",
          message:
            "Mã mời không chính xác. Vui lòng kiểm tra lại lời mời từ Chủ máy chủ.",
        };
      }
    }

    return {
      ok: true,
      seat: { ...seat },
      status: seat.status,
      requiresInviteCode,
    };
  }

  async markSeatClaimed(
    email: string,
    userId: string,
    displayName?: string,
  ): Promise<AllowlistSeat | null> {
    this.assertWritable("markSeatClaimed");
    await this.init();

    return this.withWriteLock(async () => {
      const normalized = normalizeEmailValue(email);
      const seat = this.seats.get(normalized);
      if (!seat || seat.status === "revoked") {
        return null;
      }

      const trimmedName = displayName?.trim().slice(0, 60);
      const alreadyClaimedSameUser =
        seat.status === "claimed" &&
        seat.claimedByUserId === userId &&
        (!trimmedName || trimmedName === seat.displayName);

      if (alreadyClaimedSameUser) {
        return { ...seat };
      }

      const updated: AllowlistSeat = {
        ...seat,
        displayName:
          trimmedName && trimmedName.length > 0
            ? trimmedName
            : seat.displayName,
        status: "claimed",
        claimedByUserId: userId,
        claimedAt: seat.claimedAt ?? Date.now(),
        inviteCode: null,
      };

      this.seats.set(normalized, updated);
      await this.persistMutex.flush();
      await this.refreshDiskFingerprint();
      return { ...updated };
    });
  }

  async addOrReinviteSeat(
    input: CreateAllowlistInviteRequest,
  ): Promise<AddAllowlistSeatResult> {
    this.assertWritable("addOrReinviteSeat");
    await this.init();

    return this.withWriteLock(async () => {
      const normalized = normalizeEmailValue(input.email);
      const cleanName = input.displayName.trim().slice(0, 60);
      const existing = this.seats.get(normalized);
      const nowMs = Date.now();

      if (existing) {
        if (existing.status === "claimed") {
          return {
            ok: false,
            code: "BAD_REQUEST",
            message:
              "Email này đã kích hoạt ghế hoạt động trên máy chủ Tanage.",
          };
        }

        if (existing.status === "invited") {
          const inviteCode = input.requireInviteCodeOnFirstClaim
            ? existing.inviteCode ?? generateInviteCode()
            : null;
          const updated: AllowlistSeat = {
            ...existing,
            displayName: cleanName,
            requireInviteCodeOnFirstClaim: input.requireInviteCodeOnFirstClaim,
            inviteCode,
          };
          this.seats.set(normalized, updated);
          await this.persistMutex.flush();
          await this.refreshDiskFingerprint();
          return {
            ok: true,
            seat: { ...updated },
            seatsUsed: this.countActiveSeatsLocked(),
            maxSeats: this.maxSeats,
            reactivated: false,
          };
        }

        // Re-inviting a previously revoked seat requires available capacity (< maxSeats)
        if (this.countActiveSeatsLocked() >= this.maxSeats) {
          return {
            ok: false,
            code: "FORBIDDEN_SEATS_FULL",
            message: `Máy chủ đã đạt trần tối đa ${this.maxSeats}/${this.maxSeats} tài khoản hoạt động. Hãy thu hồi 1 ghế trước khi cấp mời lại.`,
          };
        }

        const reactivatedSeat: AllowlistSeat = {
          email: normalized,
          displayName: cleanName,
          role: "member",
          inviteCode: input.requireInviteCodeOnFirstClaim
            ? generateInviteCode()
            : null,
          requireInviteCodeOnFirstClaim: input.requireInviteCodeOnFirstClaim,
          status: "invited",
          claimedByUserId: null,
          addedAt: nowMs,
          claimedAt: null,
        };

        this.seats.set(normalized, reactivatedSeat);
        await this.persistMutex.flush();
        await this.refreshDiskFingerprint();
        return {
          ok: true,
          seat: { ...reactivatedSeat },
          seatsUsed: this.countActiveSeatsLocked(),
          maxSeats: this.maxSeats,
          reactivated: true,
        };
      }

      // Brand-new seat: strictly enforce MAX_ALLOWED_SEATS
      if (this.countActiveSeatsLocked() >= this.maxSeats) {
        return {
          ok: false,
          code: "FORBIDDEN_SEATS_FULL",
          message: `Máy chủ đã đầy trần ${this.maxSeats}/${this.maxSeats} tài khoản cá nhân độc lập.`,
        };
      }

      const newSeat: AllowlistSeat = {
        email: normalized,
        displayName: cleanName,
        role: "member",
        inviteCode: input.requireInviteCodeOnFirstClaim
          ? generateInviteCode()
          : null,
        requireInviteCodeOnFirstClaim: input.requireInviteCodeOnFirstClaim,
        status: "invited",
        claimedByUserId: null,
        addedAt: nowMs,
        claimedAt: null,
      };

      this.seats.set(normalized, newSeat);
      await this.persistMutex.flush();
      await this.refreshDiskFingerprint();
      return {
        ok: true,
        seat: { ...newSeat },
        seatsUsed: this.countActiveSeatsLocked(),
        maxSeats: this.maxSeats,
        reactivated: false,
      };
    });
  }

  async revokeSeat(
    email: string,
    actorEmail: string,
  ): Promise<RevokeAllowlistSeatResult> {
    this.assertWritable("revokeSeat");
    await this.init();

    return this.withWriteLock(async () => {
      const targetEmail = normalizeEmailValue(email);
      const normalizedActor = normalizeEmailValue(actorEmail);

      const seat = this.seats.get(targetEmail);
      if (!seat) {
        return {
          ok: false,
          code: "BAD_REQUEST",
          message: "Không tìm thấy ghế email này trong danh sách cấp quyền.",
        };
      }

      if (seat.role === "owner" || targetEmail === normalizedActor) {
        return {
          ok: false,
          code: "FORBIDDEN_SELF_REVOKE",
          message:
            "Không được phép tự thu hồi quyền truy cập của Chủ sở hữu (Owner).",
        };
      }

      const previousClaimedUserId = seat.claimedByUserId;
      const revokedSeat: AllowlistSeat = {
        ...seat,
        status: "revoked",
        inviteCode: null,
      };

      this.seats.set(targetEmail, revokedSeat);
      await this.persistMutex.flush();
      await this.refreshDiskFingerprint();

      return {
        ok: true,
        seat: { ...revokedSeat },
        previousClaimedUserId,
        seatsUsed: this.countActiveSeatsLocked(),
        maxSeats: this.maxSeats,
      };
    });
  }
}
