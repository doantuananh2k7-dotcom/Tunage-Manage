import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import {
  AlertTriangle,
  Copy,
  Fingerprint,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserPlus,
  UserX,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { useShellPortal } from "@/app/shell/shell-portal-context";
import {
  authClient,
  classifyWebAuthnClientEnvironment,
  detectMobilePasskeyLabel,
  translateWebAuthnError,
} from "@/auth/auth-client";
import {
  sessionCoordinator,
  useAuthSession,
} from "@/auth/session-coordinator";
import { cn } from "@/lib/cn";
import { haptics } from "@/lib/haptics";
import { copyTextSafe } from "@/lib/safe-clipboard";
import { useDeviceSettingsStore } from "@/stores/device-settings-store";
import { foregroundSyncEngine } from "@/sync/foreground-sync";
import { createTanageRpcClient } from "@/sync/hono-rpc-adapter";
import { networkController } from "@/sync/network-controller";
import type { AllowlistSeat } from "../../../shared/contracts";

interface PasskeyItem {
  readonly id: string;
  readonly name?: string | null;
  readonly deviceType?: string | null;
  readonly createdAt?: Date | string | null;
}

export interface AccountSecuritySectionProps {
  readonly drawerOpen: boolean;
  readonly onCloseDrawer: () => void;
}

function formatDateShortVN(raw: Date | string | number | null | undefined): string {
  if (!raw) return "—";
  const date = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

function buildZaloInviteMessage(seat: AllowlistSeat): string {
  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "http://localhost:5173";
  const lines = [
    `Chào ${seat.displayName}, mình đã cấp 1 ghế tài khoản cá nhân độc lập cho bạn trên Tanage Personal OS!`,
    `• Truy cập: ${origin}`,
    `• Email đăng nhập: ${seat.email}`,
  ];
  if (seat.requireInviteCodeOnFirstClaim && seat.inviteCode) {
    lines.push(`• Mã mời kích hoạt lần đầu: ${seat.inviteCode}`);
  }
  lines.push(
    "Chọn 'Đăng nhập lần đầu bằng Mã OTP Email', sau đó gắn Face ID / Vân tay để mở 1 chạm. Dữ liệu của bạn được cô lập hoàn toàn 100% riêng tư.",
  );
  return lines.join("\n");
}

export function AccountSecuritySection({
  drawerOpen,
  onCloseDrawer,
}: AccountSecuritySectionProps) {
  const session = useAuthSession();
  const { openManualCopyFallback } = useShellPortal();
  const syncTransportMode = useDeviceSettingsStore((s) => s.syncTransportMode);
  const rpcClient = useMemo(() => createTanageRpcClient(""), []);
  const clientWebAuthn = useMemo(() => classifyWebAuthnClientEnvironment(), []);

  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [isLoadingPasskeys, setIsLoadingPasskeys] = useState(false);
  const [isAddingPasskey, setIsAddingPasskey] = useState(false);
  const [deletingPasskeyId, setDeletingPasskeyId] = useState<string | null>(
    null,
  );

  // Safe Logout confirmation state
  const [logoutConfirmState, setLogoutConfirmState] = useState<{
    readonly open: boolean;
    readonly pendingCount: number;
  }>({ open: false, pendingCount: 0 });
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  // Owner-only 10-Seat Allowlist Admin state
  const [seats, setSeats] = useState<AllowlistSeat[]>([]);
  const [seatsUsed, setSeatsUsed] = useState<number>(session.seatsUsed ?? 1);
  const [maxSeats, setMaxSeats] = useState<number>(session.maxSeats ?? 10);
  const [isLoadingSeats, setIsLoadingSeats] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [requireInviteCode, setRequireInviteCode] = useState(false);
  const [isInviting, setIsInviting] = useState(false);
  const [confirmRevokeEmail, setConfirmRevokeEmail] = useState<string | null>(
    null,
  );
  const [revokingEmail, setRevokingEmail] = useState<string | null>(null);

  const user = session.user;
  const isOwner = user?.role === "owner";
  const isLiveMode = syncTransportMode === "hono_rpc";

  const loadPasskeys = useCallback(async () => {
    if (!isLiveMode || !user || !networkController.isEffectiveOnline()) return;
    setIsLoadingPasskeys(true);
    try {
      const res = await authClient.passkey.listUserPasskeys();
      if (Array.isArray(res?.data)) {
        setPasskeys(res.data);
      }
    } catch {
      // Ignore transient offline error
    } finally {
      setIsLoadingPasskeys(false);
    }
  }, [isLiveMode, user]);

  const loadAllowlistSeats = useCallback(async () => {
    if (
      !isLiveMode ||
      !isOwner ||
      session.reauthRequired ||
      !networkController.isEffectiveOnline()
    ) {
      return;
    }
    setIsLoadingSeats(true);
    try {
      const res = await rpcClient.api.v1.admin.allowlist.$get();
      if (res.status === 200) {
        const data = await res.json();
        setSeats(data.seats);
        setSeatsUsed(data.seatsUsed);
        setMaxSeats(data.maxSeats);
      }
    } catch {
      // Ignore transient offline error
    } finally {
      setIsLoadingSeats(false);
    }
  }, [isLiveMode, isOwner, rpcClient, session.reauthRequired]);

  useEffect(() => {
    if (!drawerOpen) {
      setLogoutConfirmState({ open: false, pendingCount: 0 });
      setConfirmRevokeEmail(null);
      return;
    }
    void loadPasskeys();
    if (isOwner) {
      void loadAllowlistSeats();
    }
  }, [drawerOpen, isOwner, loadAllowlistSeats, loadPasskeys]);

  if (!isLiveMode || !user) {
    return null;
  }

  const handleAddPasskey = async () => {
    if (isAddingPasskey) return;
    if (clientWebAuthn.status !== "ready") {
      haptics.warning();
      toast.error(
        clientWebAuthn.hintMessage ??
          "Cần mở qua localhost / adb reverse hoặc tên miền HTTPS để đăng ký Passkey.",
      );
      return;
    }

    setIsAddingPasskey(true);
    haptics.threshold();
    try {
      const label = detectMobilePasskeyLabel();
      const res = await authClient.passkey.addPasskey({
        name: label,
        authenticatorAttachment: "platform",
      });
      if (res?.error) {
        haptics.warning();
        toast.error(translateWebAuthnError(res.error));
        return;
      }
      await sessionCoordinator.recordPasskeyEnrolled(user.id);
      haptics.success();
      toast.success(`Đã gắn Passkey "${label}" thành công!`);
      await loadPasskeys();
    } catch (error) {
      haptics.warning();
      toast.error(translateWebAuthnError(error));
    } finally {
      setIsAddingPasskey(false);
    }
  };

  const handleDeletePasskey = async (passkeyId: string) => {
    if (deletingPasskeyId) return;
    setDeletingPasskeyId(passkeyId);
    haptics.warning();
    try {
      const res = await authClient.passkey.deletePasskey({ id: passkeyId });
      if (res?.error) {
        toast.error(res.error.message || "Không thể xóa Passkey này.");
        return;
      }
      const nextList = passkeys.filter((p) => p.id !== passkeyId);
      setPasskeys(nextList);
      await sessionCoordinator.recordPasskeyRemovedOnDevice(
        user.id,
        nextList.length,
      );
      haptics.success();
      toast.success("Đã gỡ Passkey khỏi tài khoản.");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Không thể xóa Passkey.",
      );
    } finally {
      setDeletingPasskeyId(null);
    }
  };

  const handleRequestLogout = async () => {
    haptics.tick();
    const pendingCount = await sessionCoordinator.getPendingOutboxCount();
    setLogoutConfirmState({ open: true, pendingCount });
  };

  const handleSyncThenLogout = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    haptics.tick();
    try {
      const ok = await foregroundSyncEngine.syncNow();
      const remaining = await sessionCoordinator.getPendingOutboxCount();
      if (!ok || remaining > 0) {
        haptics.warning();
        setLogoutConfirmState({ open: true, pendingCount: remaining });
        toast.error(
          `Vẫn còn ${remaining} mục chưa đồng bộ được. Bạn có thể thử lại hoặc sao lưu JSON trước khi thoát.`,
        );
        return;
      }
      await sessionCoordinator.signOutAndPurge();
      haptics.success();
      onCloseDrawer();
    } finally {
      setIsLoggingOut(false);
    }
  };

  const handleForceLogoutAndPurge = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    haptics.warning();
    try {
      await sessionCoordinator.signOutAndPurge();
      onCloseDrawer();
    } finally {
      setIsLoggingOut(false);
    }
  };

  const handleInviteFriend = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isInviting) return;
    const cleanEmail = inviteEmail.trim().toLowerCase();
    const cleanName = inviteName.trim();
    if (!cleanEmail || !cleanName) return;

    setIsInviting(true);
    haptics.tick();
    try {
      const res = await rpcClient.api.v1.admin.allowlist.$post({
        json: {
          email: cleanEmail,
          displayName: cleanName,
          requireInviteCodeOnFirstClaim: requireInviteCode,
        },
      });

      if (res.status !== 200) {
        const errBody = await res.json().catch(() => null);
        haptics.warning();
        toast.error(
          errBody?.error?.message ?? "Không thể cấp ghế cho email này.",
        );
        return;
      }

      const data = await res.json();
      setInviteEmail("");
      setInviteName("");
      setRequireInviteCode(false);
      setSeatsUsed(data.seatsUsed);
      setMaxSeats(data.maxSeats);
      haptics.success();
      toast.success(
        `Đã cấp ghế cho ${data.seat.displayName} (${data.seatsUsed}/${data.maxSeats} ghế)`,
      );
      await loadAllowlistSeats();
    } catch (error) {
      haptics.warning();
      toast.error(
        error instanceof Error ? error.message : "Lỗi kết nối cổng quản trị.",
      );
    } finally {
      setIsInviting(false);
    }
  };

  const handleCopyZaloInvite = async (seat: AllowlistSeat) => {
    const inviteText = buildZaloInviteMessage(seat);
    haptics.tick();
    const copied = await copyTextSafe(inviteText);
    if (copied) {
      haptics.success();
      toast.success(`Đã sao chép lời mời Zalo cho ${seat.displayName}!`);
    } else {
      openManualCopyFallback(
        inviteText,
        `Lời mời Zalo — ${seat.displayName}`,
      );
    }
  };

  const handleConfirmRevokeSeat = async (targetEmail: string) => {
    if (revokingEmail) return;
    setRevokingEmail(targetEmail);
    haptics.warning();
    try {
      const res = await rpcClient.api.v1.admin.allowlist[":email"].$delete({
        param: { email: targetEmail },
      });

      if (res.status !== 200) {
        const errBody = await res.json().catch(() => null);
        toast.error(
          errBody?.error?.message ?? "Không thể thu hồi ghế này.",
        );
        return;
      }

      const data = await res.json();
      setSeatsUsed(data.seatsUsed);
      setMaxSeats(data.maxSeats);
      setConfirmRevokeEmail(null);
      haptics.success();
      toast.success(
        `Đã thu hồi quyền của ${targetEmail} (ngắt ${data.revokedSessionsCount} phiên & ${data.disconnectedRealtimeCount} luồng SSE tức thì).`,
      );
      await loadAllowlistSeats();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Không thể thu hồi ghế.",
      );
    } finally {
      setRevokingEmail(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Card 1: Personal Identity & Passkeys */}
      <section className="tanage-glass-card space-y-3 rounded-2xl border-emerald-500/35 p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-primary text-accent-lime shadow-sm">
              <UserCheck className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <p className="truncate text-sm font-bold text-text-main">
                  {user.name}
                </p>
                <span
                  className={cn(
                    "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold",
                    isOwner
                      ? "bg-accent-lime text-accent-lime-foreground"
                      : "bg-surface-subtle text-text-muted",
                  )}
                >
                  {isOwner ? "Owner" : "Member"}
                </span>
              </div>
              <p className="truncate font-mono text-[11px] text-text-muted">
                {user.email}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isLoadingPasskeys}
            onClick={() => void loadPasskeys()}
            aria-label="Làm mới danh sách Passkeys"
            className="tanage-chrome flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", isLoadingPasskeys && "animate-spin")}
            />
          </button>
        </div>

        {/* Strict Private Vault Badge */}
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>Ốc đảo dữ liệu riêng tư độc lập · Bảo vệ bằng HttpOnly Cookie</span>
        </div>

        {/* Passkeys List */}
        <div className="space-y-2 rounded-2xl border border-border-glass bg-canvas/70 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-text-main">
              <Fingerprint className="h-3.5 w-3.5 text-primary dark:text-accent-lime" />
              <span>Passkeys đã gắn ({passkeys.length})</span>
            </span>
            <button
              type="button"
              disabled={isAddingPasskey}
              onClick={() => void handleAddPasskey()}
              className="tanage-chrome inline-flex min-h-[34px] items-center gap-1 rounded-xl bg-accent-lime px-2.5 text-[11px] font-bold text-accent-lime-foreground active:scale-95 disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>
                {isAddingPasskey
                  ? "Đang gắn..."
                  : "+ Thêm Face ID / Vân tay máy này"}
              </span>
            </button>
          </div>

          {passkeys.length === 0 ? (
            <p className="text-[11px] text-text-muted">
              Chưa có Passkey nào được ghi nhận (hoặc đang ngoại tuyến). Gắn
              Passkey để mở Tanage trong 1 chạm.
            </p>
          ) : (
            <div className="space-y-1.5">
              {passkeys.map((pk) => (
                <div
                  key={pk.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border-glass bg-surface-solid/80 px-2.5 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-bold text-text-main">
                      {pk.name || "Passkey thiết bị"}
                    </p>
                    <p className="truncate text-[10px] text-text-muted">
                      Gắn ngày {formatDateShortVN(pk.createdAt)}
                      {pk.deviceType ? ` · ${pk.deviceType}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={deletingPasskeyId === pk.id}
                    onClick={() => void handleDeletePasskey(pk.id)}
                    aria-label={`Xóa Passkey ${pk.name || pk.id}`}
                    className="tanage-chrome flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-alert-coral/40 bg-alert-coral/10 text-alert-coral disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Safe Logout with Outbox Guard */}
        {!logoutConfirmState.open ? (
          <button
            type="button"
            onClick={() => void handleRequestLogout()}
            className="tanage-chrome flex min-h-[44px] w-full items-center justify-center gap-2 rounded-2xl border border-alert-coral/45 bg-alert-coral/10 px-3.5 text-xs font-bold text-alert-coral active:scale-98"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            <span>Đăng xuất khỏi thiết bị này</span>
          </button>
        ) : (
          <div className="space-y-2.5 rounded-2xl border border-alert-coral/55 bg-alert-coral/12 p-3">
            <div className="flex items-start gap-2 text-alert-coral">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <p className="text-xs font-semibold leading-snug">
                {logoutConfirmState.pendingCount > 0
                  ? `Còn ${logoutConfirmState.pendingCount} thay đổi chưa đồng bộ lên máy chủ! Nếu đăng xuất ngay, dữ liệu cục bộ chưa đẩy sẽ bị xóa khỏi thiết bị này.`
                  : "Đăng xuất sẽ xóa sạch toàn bộ 12 bảng dữ liệu cục bộ, bộ đệm RAM & PIN trên thiết bị này để bảo mật tuyệt đối."}
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              {logoutConfirmState.pendingCount > 0 && (
                <button
                  type="button"
                  disabled={isLoggingOut}
                  onClick={() => void handleSyncThenLogout()}
                  className="tanage-chrome flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-xl bg-accent-lime px-3 text-xs font-extrabold text-accent-lime-foreground disabled:opacity-50"
                >
                  <RefreshCw
                    className={cn("h-3.5 w-3.5", isLoggingOut && "animate-spin")}
                  />
                  <span>Đồng bộ ngay trước khi thoát</span>
                </button>
              )}

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isLoggingOut}
                  onClick={() =>
                    setLogoutConfirmState({ open: false, pendingCount: 0 })
                  }
                  className="tanage-chrome min-h-[40px] rounded-xl border border-border-glass bg-surface-solid text-xs font-bold text-text-main"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={isLoggingOut}
                  onClick={() => void handleForceLogoutAndPurge()}
                  className="tanage-chrome min-h-[40px] rounded-xl bg-alert-coral px-2.5 text-xs font-bold text-white disabled:opacity-50"
                >
                  {isLoggingOut
                    ? "Đang dọn sạch..."
                    : logoutConfirmState.pendingCount > 0
                      ? "Vẫn đăng xuất & xóa"
                      : "Xác nhận đăng xuất"}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Card 2: Owner-Only 10-Seat Allowlist Gate (STRICTLY hidden from members) */}
      {isOwner && (
        <section className="tanage-glass-card space-y-3 rounded-2xl border-accent-lime/35 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Users
                className="h-4 w-4 text-primary dark:text-accent-lime"
                aria-hidden="true"
              />
              <div>
                <h3 className="text-xs font-bold text-text-main">
                  Cổng Cấp Quyền Máy Chủ ({seatsUsed} / {maxSeats} Ghế)
                </h3>
                <p className="text-[10px] text-text-muted">
                  Quản lý danh sách email được mời · Dữ liệu mỗi tài khoản riêng tư độc lập
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={isLoadingSeats}
              onClick={() => void loadAllowlistSeats()}
              aria-label="Tải lại danh sách ghế"
              className="tanage-chrome flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-border-glass bg-surface-subtle text-text-muted"
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", isLoadingSeats && "animate-spin")}
              />
            </button>
          </div>

          {/* Capacity Bar */}
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
            <div
              className={cn(
                "h-full rounded-full transition-all duration-300",
                seatsUsed >= maxSeats ? "bg-alert-coral" : "bg-accent-lime",
              )}
              style={{
                width: `${Math.min(100, Math.round((seatsUsed / Math.max(1, maxSeats)) * 100))}%`,
              }}
            />
          </div>

          {/* Add / Re-invite Friend Form */}
          <form
            onSubmit={(e) => void handleInviteFriend(e)}
            className="space-y-2 rounded-2xl border border-border-glass bg-canvas/75 p-2.5"
          >
            <div className="grid grid-cols-1 gap-2">
              <input
                type="text"
                maxLength={60}
                required
                value={inviteName}
                onChange={(e) => setInviteName(e.target.value)}
                placeholder="Tên bạn thân (vd: Minh Khôi)"
                className="min-h-[42px] w-full rounded-xl border border-border-glass bg-surface-solid px-3 text-base text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
              />
              <input
                type="email"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                required
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="banthan@tanage.local"
                className="min-h-[42px] w-full rounded-xl border border-border-glass bg-surface-solid px-3 text-base text-text-main placeholder:text-text-muted/60 focus:border-accent-lime focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-semibold text-text-muted">
                <input
                  type="checkbox"
                  checked={requireInviteCode}
                  onChange={(e) => setRequireInviteCode(e.target.checked)}
                  className="h-4 w-4 rounded accent-accent-lime"
                />
                <span>Kèm Mã mời lần đầu</span>
              </label>

              <button
                type="submit"
                disabled={
                  isInviting ||
                  seatsUsed >= maxSeats ||
                  !inviteEmail.trim() ||
                  !inviteName.trim()
                }
                className="tanage-chrome inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-accent-lime px-3 text-xs font-bold text-accent-lime-foreground active:scale-95 disabled:opacity-45"
              >
                <UserPlus className="h-3.5 w-3.5" />
                <span>
                  {seatsUsed >= maxSeats
                    ? "Đã đầy 10/10"
                    : isInviting
                      ? "Đang cấp..."
                      : "Cấp ghế mới"}
                </span>
              </button>
            </div>
          </form>

          {/* 10-Seat List */}
          <div className="space-y-2">
            {seats.map((seat) => {
              const isSeatOwner = seat.role === "owner";
              const isConfirmingRevoke = confirmRevokeEmail === seat.email;
              const isRevoking = revokingEmail === seat.email;

              return (
                <div
                  key={seat.email}
                  className="space-y-2 rounded-2xl border border-border-glass bg-canvas/70 p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-bold text-text-main">
                          {seat.displayName}
                        </span>
                        <span
                          className={cn(
                            "shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold",
                            seat.status === "claimed" &&
                              "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                            seat.status === "invited" &&
                              "bg-highlight-gold/20 text-text-main",
                            seat.status === "revoked" &&
                              "bg-alert-coral/15 text-alert-coral",
                          )}
                        >
                          {seat.status === "claimed"
                            ? "Đã kích hoạt"
                            : seat.status === "invited"
                              ? "Đang chờ"
                              : "Đã thu hồi"}
                        </span>
                      </div>
                      <p className="truncate font-mono text-[11px] text-text-muted">
                        {seat.email}
                      </p>
                      {seat.status === "invited" &&
                        seat.requireInviteCodeOnFirstClaim &&
                        seat.inviteCode && (
                          <p className="mt-0.5 inline-flex items-center gap-1 font-mono text-[10px] font-bold text-highlight-gold">
                            <KeyRound className="h-3 w-3" />
                            <span>Mã mời: {seat.inviteCode}</span>
                          </p>
                        )}
                    </div>
                  </div>

                  {!isSeatOwner && seat.status !== "revoked" && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {seat.status === "invited" && (
                        <button
                          type="button"
                          onClick={() => void handleCopyZaloInvite(seat)}
                          className="tanage-chrome inline-flex min-h-[34px] flex-1 items-center justify-center gap-1 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-2.5 text-[11px] font-bold text-emerald-700 dark:text-emerald-300"
                        >
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy lời mời Zalo</span>
                        </button>
                      )}

                      {!isConfirmingRevoke ? (
                        <button
                          type="button"
                          onClick={() => {
                            haptics.warning();
                            setConfirmRevokeEmail(seat.email);
                          }}
                          className="tanage-chrome inline-flex min-h-[34px] items-center justify-center gap-1 rounded-xl border border-alert-coral/40 bg-alert-coral/10 px-2.5 text-[11px] font-bold text-alert-coral"
                        >
                          <UserX className="h-3.5 w-3.5" />
                          <span>Thu hồi quyền</span>
                        </button>
                      ) : (
                        <div className="flex w-full items-center gap-1.5 pt-1">
                          <button
                            type="button"
                            disabled={isRevoking}
                            onClick={() => setConfirmRevokeEmail(null)}
                            className="tanage-chrome min-h-[34px] flex-1 rounded-xl border border-border-glass bg-surface-solid text-[11px] font-bold text-text-main"
                          >
                            Hủy
                          </button>
                          <button
                            type="button"
                            disabled={isRevoking}
                            onClick={() =>
                              void handleConfirmRevokeSeat(seat.email)
                            }
                            className="tanage-chrome min-h-[34px] flex-1 rounded-xl bg-alert-coral text-[11px] font-bold text-white disabled:opacity-50"
                          >
                            {isRevoking
                              ? "Đang thu hồi..."
                              : "Xác nhận thu hồi quyền"}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
