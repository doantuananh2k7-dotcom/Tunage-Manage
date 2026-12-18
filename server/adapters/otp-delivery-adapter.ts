import type {
  OtpDeliveryHook,
  OtpDeliveryPayload,
  OtpDeliveryPort,
} from "../ports";

const RESEND_API_ENDPOINT = "https://api.resend.com/emails";

export interface OtpDeliveryAdapterOptions {
  readonly resendApiKey?: string;
  readonly emailFrom?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function printDevEmeraldOtpBanner(payload: OtpDeliveryPayload): void {
  const green = "\x1b[32m";
  const lime = "\x1b[92m";
  const bold = "\x1b[1m";
  const dim = "\x1b[2m";
  const reset = "\x1b[0m";

  const lines = [
    `${green}╔══════════════════════════════════════════════════════════╗${reset}`,
    `${green}║${reset}  ${bold}${lime}TANAGE PERSONAL OS — MÃ OTP XÁC THỰC ĐĂNG NHẬP${reset}         ${green}║${reset}`,
    `${green}╠══════════════════════════════════════════════════════════╣${reset}`,
    `${green}║${reset}  Tài khoản : ${bold}${payload.displayName}${reset} (${payload.role})`,
    `${green}║${reset}  Email     : ${payload.email}`,
    `${green}║${reset}  Mục đích  : ${payload.type}`,
    `${green}║${reset}  Mã OTP    : ${bold}${lime}${payload.otp}${reset}  ${dim}(hết hạn sau 5 phút)${reset}`,
    `${green}╚══════════════════════════════════════════════════════════╝${reset}`,
  ];
  console.log(`\n${lines.join("\n")}\n`);
}

function buildOtpEmailHtml(payload: OtpDeliveryPayload): string {
  const safeName = escapeHtml(payload.displayName);
  const safeOtp = escapeHtml(payload.otp);
  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#071510;color:#ECFDF5;padding:28px 20px;border-radius:16px;max-width:440px;margin:0 auto;">
      <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#C6F432;font-weight:700;">Tanage Personal OS</p>
      <h2 style="margin:0 0 12px;font-size:20px;color:#FFFFFF;">Mã xác thực đăng nhập của ${safeName}</h2>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.5;color:#A7F3D0;">Nhập mã OTP 6 chữ số bên dưới để mở khóa kho dữ liệu cá nhân Tanage của bạn (có hiệu lực trong 5 phút):</p>
      <div style="background:#0F2E22;border:1px solid #C6F432;border-radius:12px;padding:16px;text-align:center;font-family:'JetBrains Mono',monospace;font-size:32px;font-weight:800;letter-spacing:0.28em;color:#C6F432;">${safeOtp}</div>
      <p style="margin:18px 0 0;font-size:12px;color:#6EE7B7;">Nếu bạn không yêu cầu mã này, hãy bỏ qua email này. Tuyệt đối không chia sẻ mã OTP cho người khác.</p>
    </div>
  `.trim();
}

/**
 * Stateless Email OTP Delivery Adapter (`OtpDeliveryPort`):
 * - Production/Configured: Sends real 6-digit OTP emails via Resend HTTP API (`RESEND_API_KEY` + `TANAGE_EMAIL_FROM`).
 * - Dev fallback: Prints the Emerald-bordered OTP banner cleanly to the server terminal.
 */
export class ResendOrConsoleOtpDeliveryAdapter implements OtpDeliveryPort {
  private readonly resendApiKey: string | null;
  private readonly emailFrom: string | null;

  constructor(options: OtpDeliveryAdapterOptions = {}) {
    const env = options.env ?? process.env;
    const rawKey = (options.resendApiKey ?? env.RESEND_API_KEY)?.trim() ?? "";
    const rawFrom = (options.emailFrom ?? env.TANAGE_EMAIL_FROM)?.trim() ?? "";
    this.resendApiKey = rawKey.length > 0 ? rawKey : null;
    this.emailFrom = rawFrom.length > 0 ? rawFrom : null;
  }

  isEmailProviderConfigured(): boolean {
    return this.resendApiKey !== null && this.emailFrom !== null;
  }

  async sendOtp(payload: OtpDeliveryPayload): Promise<void> {
    if (!this.resendApiKey || !this.emailFrom) {
      printDevEmeraldOtpBanner(payload);
      return;
    }

    const response = await fetch(RESEND_API_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.emailFrom,
        to: [payload.email],
        subject: `[Tanage] Mã OTP đăng nhập: ${payload.otp}`,
        html: buildOtpEmailHtml(payload),
        text: `Tanage Personal OS — Xin chào ${payload.displayName}, mã OTP xác thực của bạn là: ${payload.otp} (hết hạn sau 5 phút).`,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(
        `[tanage-otp] Gửi email OTP qua Resend thất bại (HTTP ${response.status}): ${errorBody.slice(0, 240)}`,
      );
    }
  }
}

export function createOtpDeliveryAdapter(
  options: OtpDeliveryAdapterOptions = {},
): ResendOrConsoleOtpDeliveryAdapter {
  return new ResendOrConsoleOtpDeliveryAdapter(options);
}

export function toOtpDeliveryHook(adapter: OtpDeliveryPort): OtpDeliveryHook {
  return (payload) => adapter.sendOtp(payload);
}
