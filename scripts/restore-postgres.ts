import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  downloadBackupFromR2,
  listBackupsInR2,
  resolveBackupS3Config,
} from "./lib/r2-backup-client";
import {
  assertValidBackupEncryptionKey,
  decryptTngbFile,
} from "./lib/tngb-crypto";

/* ============================================================================
 * Tanage Layer 8 — Symmetric Encrypted PostgreSQL (+ Local Object Storage) Restore
 * Compiled to `dist-server/restore-postgres.mjs`.
 * - Supports local `--file <path>` OR Cloudflare R2 `--r2-key <key>` / `--latest-r2`
 * - Supports `--verify-only` to validate TNGB v1 AES-256-GCM integrity with ZERO DB writes
 * - Requires explicit `--confirm-overwrite` before invoking `pg_restore --clean --if-exists`
 * ========================================================================== */

const R2_PG_PREFIX = "_system_backups/postgres/";

function loadOptionalEnvFiles(): void {
  const loadEnv = (
    process as NodeJS.Process & { loadEnvFile?: (filePath?: string) => void }
  ).loadEnvFile;
  if (typeof loadEnv !== "function") return;

  for (const filename of [".env.production", ".env.local", ".env"]) {
    const fullPath = path.resolve(process.cwd(), filename);
    if (fs.existsSync(fullPath)) {
      try {
        loadEnv(fullPath);
      } catch {
        // Ignore non-fatal parse issues
      }
    }
  }
}

function runSubprocess(command: string, args: readonly string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stderrChunks: string[] = [];
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    child.once("error", (err) => {
      reject(
        new Error(
          `[tanage-restore] Không thể chạy lệnh "${command}": ${err.message}`,
        ),
      );
    });

    child.once("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const stderrText = stderrChunks.join("").trim().slice(0, 600);
      reject(
        new Error(
          `[tanage-restore] Lệnh "${command}" thoát với mã ${code ?? "null"}: ${stderrText}`,
        ),
      );
    });
  });
}

function resolveObjectStorageDir(): string {
  const raw = process.env.TANAGE_OBJECT_STORAGE_DIR?.trim();
  if (raw && raw.length > 0) {
    return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  }
  return path.resolve(process.cwd(), ".data", "object-storage");
}

interface RestoreCliOptions {
  readonly file: string | null;
  readonly r2Key: string | null;
  readonly latestR2: boolean;
  readonly mediaFile: string | null;
  readonly mediaR2Key: string | null;
  readonly verifyOnly: boolean;
  readonly confirmOverwrite: boolean;
}

function parseCliArgs(argv: readonly string[]): RestoreCliOptions {
  let file: string | null = null;
  let r2Key: string | null = null;
  let latestR2 = false;
  let mediaFile: string | null = null;
  let mediaR2Key: string | null = null;
  let verifyOnly = false;
  let confirmOverwrite = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--file" && argv[i + 1]) {
      file = path.resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--r2-key" && argv[i + 1]) {
      r2Key = argv[i + 1]!.trim();
      i += 1;
    } else if (arg === "--latest-r2") {
      latestR2 = true;
    } else if (arg === "--media-file" && argv[i + 1]) {
      mediaFile = path.resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--media-r2-key" && argv[i + 1]) {
      mediaR2Key = argv[i + 1]!.trim();
      i += 1;
    } else if (arg === "--verify-only") {
      verifyOnly = true;
    } else if (arg === "--confirm-overwrite") {
      confirmOverwrite = true;
    }
  }

  return {
    file,
    r2Key,
    latestR2,
    mediaFile,
    mediaR2Key,
    verifyOnly,
    confirmOverwrite,
  };
}

async function main(): Promise<void> {
  loadOptionalEnvFiles();
  const cli = parseCliArgs(process.argv.slice(2));

  const encryptionKey = assertValidBackupEncryptionKey(
    process.env.BACKUP_ENCRYPTION_KEY,
  );

  if (!cli.file && !cli.r2Key && !cli.latestR2) {
    throw new Error(
      "[tanage-restore] Cần chỉ định --file <path>, --r2-key <key> hoặc --latest-r2 (có thể kèm --verify-only hoặc --confirm-overwrite).",
    );
  }

  if (!cli.verifyOnly && !cli.confirmOverwrite) {
    throw new Error(
      "[tanage-restore] Thao tác khôi phục sẽ GHI ĐÈ toàn bộ cơ sở dữ liệu hiện tại. Hãy thêm cờ tường minh --confirm-overwrite (hoặc chạy --verify-only để kiểm tra giải mã an toàn).",
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tanage-restore-"));

  try {
    let sourceEncPath = cli.file;
    let resolvedR2Key: string | null = cli.r2Key;

    if (!sourceEncPath) {
      const s3Config = resolveBackupS3Config(process.env);
      if (!s3Config) {
        throw new Error(
          "[tanage-restore] Thiếu cấu hình S3_ENDPOINT / S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY để tải bản sao lưu từ Cloudflare R2.",
        );
      }

      if (cli.latestR2) {
        const remoteBackups = await listBackupsInR2(s3Config, R2_PG_PREFIX);
        const latest = remoteBackups.find((o) => o.key.endsWith(".dump.enc"));
        if (!latest) {
          throw new Error(
            `[tanage-restore] Không tìm thấy tệp *.dump.enc nào trong ${R2_PG_PREFIX} trên R2.`,
          );
        }
        resolvedR2Key = latest.key;
      }

      if (!resolvedR2Key) {
        throw new Error("[tanage-restore] Không xác định được khóa R2 cần tải.");
      }

      sourceEncPath = path.join(workDir, "downloaded-backup.dump.enc");
      await downloadBackupFromR2(s3Config, resolvedR2Key, sourceEncPath);
    }

    if (cli.verifyOnly) {
      const verified = await decryptTngbFile(sourceEncPath, null, encryptionKey);
      console.log(
        JSON.stringify({
          ok: true,
          mode: "verify-only",
          source: resolvedR2Key ?? sourceEncPath,
          encryptedBytes: verified.encryptedBytes,
          plaintextBytes: verified.plaintextBytes,
          plaintextSha256Hex: verified.plaintextSha256Hex,
        }),
      );
      return;
    }

    const dbUrl =
      process.env.DIRECT_DATABASE_URL?.trim() ||
      process.env.DATABASE_URL?.trim() ||
      "";
    if (!dbUrl) {
      throw new Error(
        "[tanage-restore] Thiếu DATABASE_URL / DIRECT_DATABASE_URL để chạy pg_restore.",
      );
    }

    const tmpPlainDump = path.join(
      workDir,
      `decrypted-${crypto.randomBytes(4).toString("hex")}.dump`,
    );
    const decrypted = await decryptTngbFile(
      sourceEncPath,
      tmpPlainDump,
      encryptionKey,
    );

    await runSubprocess("pg_restore", [
      "--clean",
      "--if-exists",
      "--no-owner",
      "--no-privileges",
      "--dbname",
      dbUrl,
      tmpPlainDump,
    ]);

    // Optional symmetric restore of local-signed `/app/.data/object-storage`
    let restoredMediaFiles = false;
    let sourceMediaEnc = cli.mediaFile;
    if (!sourceMediaEnc && cli.mediaR2Key) {
      const s3Config = resolveBackupS3Config(process.env);
      if (!s3Config) {
        throw new Error(
          "[tanage-restore] Thiếu cấu hình S3_* để tải bản sao lưu media từ R2.",
        );
      }
      sourceMediaEnc = path.join(workDir, "downloaded-media.tar.gz.enc");
      await downloadBackupFromR2(s3Config, cli.mediaR2Key, sourceMediaEnc);
    }

    if (sourceMediaEnc) {
      const tmpMediaTar = path.join(
        workDir,
        `decrypted-media-${crypto.randomBytes(4).toString("hex")}.tar.gz`,
      );
      await decryptTngbFile(sourceMediaEnc, tmpMediaTar, encryptionKey);
      const objectStorageDir = resolveObjectStorageDir();
      fs.mkdirSync(objectStorageDir, { recursive: true });
      await runSubprocess("tar", [
        "-xzf",
        tmpMediaTar,
        "-C",
        objectStorageDir,
      ]);
      restoredMediaFiles = true;
    }

    console.log(
      JSON.stringify({
        ok: true,
        mode: "restored",
        source: resolvedR2Key ?? sourceEncPath,
        plaintextBytes: decrypted.plaintextBytes,
        plaintextSha256Hex: decrypted.plaintextSha256Hex,
        restoredMediaFiles,
      }),
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  console.error(
    "[tanage-restore] FAILED:",
    error instanceof Error ? error.message : String(error),
  );
  process.exit(1);
});
