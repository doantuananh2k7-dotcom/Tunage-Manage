import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import {
  AllowlistSeatSchema,
  MAX_ALLOWED_SEATS,
  NormalizedEmailSchema,
} from "../../shared/contracts";
import type {
  AllowlistSeat,
  CreateAllowlistInviteRequest,
} from "../../shared/contracts";
import { allowlistSeats } from "../db/schema";
import type { TanagePgDatabase } from "../db/schema";
import type {
  AddAllowlistSeatResult,
  AllowlistMemberVerification,
  AllowlistPrecheckResult,
  AllowlistStorePort,
  RevokeAllowlistSeatResult,
} from "../ports";

const DEFAULT_OWNER_EMAIL = "tuananh@tanage.local";
const DEFAULT_OWNER_NAME = "Tuấn Anh";
const INVITE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface PgAllowlistStoreOptions {
  readonly db: TanagePgDatabase;
  readonly ownerEmail?: string;
  readonly ownerName?: string;
  readonly seedAllowlistEmails?: readonly string[];
  readonly maxSeats?: number;
  readonly readOnly?: boolean;
}

function normalizeEmailValue(email: string): string {
  return email.trim().toLowerCase();
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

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

type AllowlistDbRow = typeof allowlistSeats.$inferSelect;

function dbRowToSeat(row: AllowlistDbRow): AllowlistSeat {
  return AllowlistSeatSchema.parse({
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    inviteCode: row.inviteCode,
    requireInviteCodeOnFirstClaim: row.requireInviteCodeOnFirstClaim,
    status: row.status,
    claimedByUserId: row.claimedByUserId,
    addedAt: Number(row.addedAt),
    claimedAt: row.claimedAt === null ? null : Number(row.claimedAt),
  });
}

/**
 * Layer 7 PostgreSQL-backed 10-Seat Personal Allowlist Store (`AllowlistStorePort`):
 * - Persists authoritatively in `allowlist_seats` via Drizzle Query Builder
 * - Maintains an O(1) RAM mirror `Map<normalizedEmail, AllowlistSeat>` for 0ms
 *   request-level verification & instant revocation across Better Auth cookie caches
 * - `reloadIfDiskChanged()` refreshes the RAM mirror from PostgreSQL for split
 *   `api` / `worker` deployments
 */
export class PgAllowlistStore implements AllowlistStorePort {
  private readonly db: TanagePgDatabase;
  private readonly ownerEmail: string;
  private readonly ownerName: string;
  private readonly seedAllowlistEmails: readonly string[];
  private readonly maxSeats: number;
  private readonly readOnly: boolean;

  private readonly seats = new Map<string, AllowlistSeat>();
  private initialized = false;

  constructor(options: PgAllowlistStoreOptions) {
    this.db = options.db;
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
        `[tanage-pg-allowlist] Quy trình ở chế độ chỉ đọc (worker) không được phép ghi danh sách ghế (${operation}).`,
      );
    }
  }

  private replaceRamSeats(rows: readonly AllowlistDbRow[]): void {
    this.seats.clear();
    for (const row of rows) {
      try {
        const seat = dbRowToSeat(row);
        this.seats.set(seat.email, seat);
      } catch {
        // Ignore malformed legacy row if any
      }
    }
  }

  async reloadIfDiskChanged(): Promise<boolean> {
    const rows = await this.db.select().from(allowlistSeats);
    this.replaceRamSeats(rows);
    return true;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    if (!this.readOnly) {
      await this.db.transaction(async (tx) => {
        const nowMs = Date.now();
        const existingRows = await tx.select().from(allowlistSeats);
        const byEmail = new Map<string, AllowlistSeat>();
        for (const row of existingRows) {
          try {
            const seat = dbRowToSeat(row);
            byEmail.set(seat.email, seat);
          } catch {
            // Skip invalid row
          }
        }

        const countActive = (): number => {
          let n = 0;
          for (const s of byEmail.values()) {
            if (s.status !== "revoked") n += 1;
          }
          return n;
        };

        // Ensure Owner Seat #1 always exists and is active
        const existingOwner = byEmail.get(this.ownerEmail);
        if (!existingOwner) {
          const ownerSeat: AllowlistSeat = {
            email: this.ownerEmail,
            displayName: this.ownerName,
            role: "owner",
            inviteCode: null,
            requireInviteCodeOnFirstClaim: false,
            status: "invited",
            claimedByUserId: null,
            addedAt: nowMs,
            claimedAt: null,
          };
          await tx
            .insert(allowlistSeats)
            .values(ownerSeat)
            .onConflictDoNothing();
          byEmail.set(ownerSeat.email, ownerSeat);
        } else if (
          existingOwner.role !== "owner" ||
          existingOwner.status === "revoked"
        ) {
          const nextStatus = existingOwner.claimedByUserId
            ? "claimed"
            : "invited";
          await tx
            .update(allowlistSeats)
            .set({ role: "owner", status: nextStatus })
            .where(eq(allowlistSeats.email, this.ownerEmail));
          byEmail.set(this.ownerEmail, {
            ...existingOwner,
            role: "owner",
            status: nextStatus,
          });
        }

        // Seed additional env allowlist emails up to maxSeats
        const skippedOverflow: string[] = [];
        for (const rawEmail of this.seedAllowlistEmails) {
          const parsed = NormalizedEmailSchema.safeParse(rawEmail);
          if (!parsed.success) continue;
          const normalized = parsed.data;
          if (byEmail.has(normalized)) continue;
          if (countActive() >= this.maxSeats) {
            skippedOverflow.push(normalized);
            continue;
          }
          const seat: AllowlistSeat = {
            email: normalized,
            displayName: deriveDefaultDisplayName(normalized),
            role: "member",
            inviteCode: null,
            requireInviteCodeOnFirstClaim: false,
            status: "invited",
            claimedByUserId: null,
            addedAt: nowMs,
            claimedAt: null,
          };
          await tx.insert(allowlistSeats).values(seat).onConflictDoNothing();
          byEmail.set(normalized, seat);
        }

        if (skippedOverflow.length > 0) {
          console.warn(
            `[tanage-pg-allowlist] TANAGE_ALLOWLIST_EMAILS vượt trần ${this.maxSeats} ghế. Bỏ qua: ${skippedOverflow.join(", ")}`,
          );
        }
      });
    }

    await this.reloadIfDiskChanged();
  }

  async close(): Promise<void> {
    // Lifecycle managed centrally by `closeDatabase()`
  }

  private countActiveSeatsLocked(): number {
    let active = 0;
    for (const seat of this.seats.values()) {
      if (seat.status !== "revoked") active += 1;
    }
    return active;
  }

  private listSeatsSorted(): readonly AllowlistSeat[] {
    return [...this.seats.values()]
      .map((s) => ({ ...s }))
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
    const seat = this.seats.get(normalizeEmailValue(email));
    return seat ? { ...seat } : null;
  }

  getSeatByUserId(userId: string): AllowlistSeat | null {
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
    const seat = this.seats.get(normalizeEmailValue(email));
    return seat !== undefined && seat.status !== "revoked";
  }

  isUserActive(userId: string): boolean {
    const seat = this.getSeatByUserId(userId);
    return seat !== null && seat.status !== "revoked";
  }

  countActiveSeats(): number {
    return this.countActiveSeatsLocked();
  }

  listSeats(): readonly AllowlistSeat[] {
    return this.listSeatsSorted();
  }

  verifyActiveMember(
    email: string,
    userId?: string,
  ): AllowlistMemberVerification {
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
        message: "Ghế tài khoản của email này đã bị thu hồi quyền truy cập.",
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

    const normalized = normalizeEmailValue(email);
    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(allowlistSeats)
        .where(eq(allowlistSeats.email, normalized))
        .for("update");

      if (!row) return null;
      const seat = dbRowToSeat(row);
      if (seat.status === "revoked") return null;

      const trimmedName = displayName?.trim().slice(0, 60);
      const nextName =
        trimmedName && trimmedName.length > 0 ? trimmedName : seat.displayName;
      const nextClaimedAt = seat.claimedAt ?? Date.now();

      await tx
        .update(allowlistSeats)
        .set({
          displayName: nextName,
          status: "claimed",
          claimedByUserId: userId,
          claimedAt: nextClaimedAt,
          inviteCode: null,
        })
        .where(eq(allowlistSeats.email, normalized));

      return {
        ...seat,
        displayName: nextName,
        status: "claimed" as const,
        claimedByUserId: userId,
        claimedAt: nextClaimedAt,
        inviteCode: null,
      };
    });

    if (updated) {
      this.seats.set(normalized, updated);
    }
    return updated ? { ...updated } : null;
  }

  async addOrReinviteSeat(
    input: CreateAllowlistInviteRequest,
  ): Promise<AddAllowlistSeatResult> {
    this.assertWritable("addOrReinviteSeat");
    await this.init();

    const normalized = normalizeEmailValue(input.email);
    const cleanName = input.displayName.trim().slice(0, 60);
    const nowMs = Date.now();

    const result = await this.db.transaction(async (tx) => {
      const allRows = await tx.select().from(allowlistSeats).for("update");
      const allSeats = allRows.map(dbRowToSeat);
      const existing = allSeats.find((s) => s.email === normalized);
      const activeCount = allSeats.filter((s) => s.status !== "revoked").length;

      if (existing) {
        if (existing.status === "claimed") {
          return {
            ok: false as const,
            code: "BAD_REQUEST" as const,
            message:
              "Email này đã kích hoạt ghế hoạt động trên máy chủ Tanage.",
          };
        }

        if (existing.status === "invited") {
          const inviteCode = input.requireInviteCodeOnFirstClaim
            ? existing.inviteCode ?? generateInviteCode()
            : null;
          await tx
            .update(allowlistSeats)
            .set({
              displayName: cleanName,
              requireInviteCodeOnFirstClaim:
                input.requireInviteCodeOnFirstClaim,
              inviteCode,
            })
            .where(eq(allowlistSeats.email, normalized));

          const updated: AllowlistSeat = {
            ...existing,
            displayName: cleanName,
            requireInviteCodeOnFirstClaim: input.requireInviteCodeOnFirstClaim,
            inviteCode,
          };
          return {
            ok: true as const,
            seat: updated,
            seatsUsed: activeCount,
            maxSeats: this.maxSeats,
            reactivated: false,
          };
        }

        if (activeCount >= this.maxSeats) {
          return {
            ok: false as const,
            code: "FORBIDDEN_SEATS_FULL" as const,
            message: `Máy chủ đã đạt trần tối đa ${this.maxSeats}/${this.maxSeats} tài khoản hoạt động. Hãy thu hồi 1 ghế trước khi cấp mời lại.`,
          };
        }

        const reactivated: AllowlistSeat = {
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

        await tx
          .update(allowlistSeats)
          .set(reactivated)
          .where(eq(allowlistSeats.email, normalized));

        return {
          ok: true as const,
          seat: reactivated,
          seatsUsed: activeCount + 1,
          maxSeats: this.maxSeats,
          reactivated: true,
        };
      }

      if (activeCount >= this.maxSeats) {
        return {
          ok: false as const,
          code: "FORBIDDEN_SEATS_FULL" as const,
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

      await tx.insert(allowlistSeats).values(newSeat);
      return {
        ok: true as const,
        seat: newSeat,
        seatsUsed: activeCount + 1,
        maxSeats: this.maxSeats,
        reactivated: false,
      };
    });

    if (result.ok) {
      await this.reloadIfDiskChanged();
    }
    return result;
  }

  async revokeSeat(
    email: string,
    actorEmail: string,
  ): Promise<RevokeAllowlistSeatResult> {
    this.assertWritable("revokeSeat");
    await this.init();

    const targetEmail = normalizeEmailValue(email);
    const normalizedActor = normalizeEmailValue(actorEmail);

    const result = await this.db.transaction(async (tx) => {
      const allRows = await tx.select().from(allowlistSeats).for("update");
      const allSeats = allRows.map(dbRowToSeat);
      const seat = allSeats.find((s) => s.email === targetEmail);

      if (!seat) {
        return {
          ok: false as const,
          code: "BAD_REQUEST" as const,
          message: "Không tìm thấy ghế email này trong danh sách cấp quyền.",
        };
      }

      if (seat.role === "owner" || targetEmail === normalizedActor) {
        return {
          ok: false as const,
          code: "FORBIDDEN_SELF_REVOKE" as const,
          message:
            "Không được phép tự thu hồi quyền truy cập của Chủ sở hữu (Owner).",
        };
      }

      const wasActive = seat.status !== "revoked";
      const previousClaimedUserId = seat.claimedByUserId;
      const revokedSeat: AllowlistSeat = {
        ...seat,
        status: "revoked",
        inviteCode: null,
      };

      await tx
        .update(allowlistSeats)
        .set({ status: "revoked", inviteCode: null })
        .where(eq(allowlistSeats.email, targetEmail));

      const activeCount =
        allSeats.filter((s) => s.status !== "revoked").length -
        (wasActive ? 1 : 0);

      return {
        ok: true as const,
        seat: revokedSeat,
        previousClaimedUserId,
        seatsUsed: Math.max(0, activeCount),
        maxSeats: this.maxSeats,
      };
    });

    if (result.ok) {
      await this.reloadIfDiskChanged();
    }
    return result;
  }
}
