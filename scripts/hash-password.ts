import crypto from "node:crypto";
import readline from "node:readline";
import { hashOwnerPasswordScrypt } from "../server/adapters/owner-auth-adapter";

/* ============================================================================
 * Tanage CLI — `npm run hash-password` / `pnpm run hash-password`
 * Generates:
 *   - `OWNER_PASSWORD_HASH=scrypt$16384$8$1$<saltHex>$<hashHex>`
 *   - `SESSION_SECRET=<64 hex chars>`
 *   - `SESSION_VERSION=1`
 *
 * Usage:
 *   pnpm run hash-password -- "YourStrongPassword"
 *   pnpm run hash-password                 (interactive prompt)
 *
 * SECURITY: NEVER calls `.trim()` on the password!
 * ========================================================================== */

function readPasswordFromArgs(): string | null {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      return args[i + 1] ?? null;
    }
    if (arg === "--password" || arg === "-p") {
      return args[i + 1] ?? null;
    }
    if (arg.startsWith("--password=")) {
      return arg.slice("--password=".length);
    }
    if (!arg.startsWith("-")) {
      return arg;
    }
  }
  return null;
}

function promptPasswordInteractive(): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question("Nhập mật khẩu Cloud Owner (không tự cắt khoảng trắng): ", (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main(): Promise<void> {
  const rawPassword = readPasswordFromArgs() ?? (await promptPasswordInteractive());
  if (!rawPassword || rawPassword.length < 6) {
    console.error(
      "[hash-password] Lỗi: Mật khẩu phải có tối thiểu 6 ký tự (không gọi .trim()).",
    );
    process.exit(1);
  }

  const ownerPasswordHash = hashOwnerPasswordScrypt(rawPassword);
  const sessionSecret = crypto.randomBytes(32).toString("hex"); // 64 hex chars

  console.log("\n# Dán vào tệp .env (hoặc Secret Environment trên production):");
  console.log(`OWNER_PASSWORD_HASH=${ownerPasswordHash}`);
  console.log(`SESSION_SECRET=${sessionSecret}`);
  console.log("SESSION_VERSION=1\n");
}

void main();
