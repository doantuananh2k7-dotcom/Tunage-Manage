import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  pruneExpiredBackupsInR2,
  resolveBackupS3Config,
  uploadEncryptedBackupToR2,
} from "./lib/r2-backup-client";
import {
  assertValidBackupEncryptionKey,
  encryptFileToTngb,
} from "./lib/tngb-crypto";

/* ============================================================================
 * Tanage Layer 8 — Symmetric Encrypted PostgreSQL (+ Local Object Storage) Backup
 * Compiled to `dist-server/backup-postgres.mjs` and scheduled at 03:15 VN time.
 * - Dumps PostgreSQL via `pg_dump -Fc` to a temp file
 * - Streams through `TNGB` v1 (`AES-256-GCM`, 16-byte Salt, 12-byte IV, 16-byte AuthTag)
 * - Strictly requires `BACKUP_ENCRYPTION_KEY >= 32` chars (NEVER uploads plaintext)
 * - Also tars & encrypts `/app/.data/object-storage` when local-signed files exist
 * - Rotates 7 local backups + 14-day retention on Cloudflare R2 (`_system_backups/`)
 * ========================================================================== */

const DEFAULT_LOCAL_RETENTION = 7;
const DEFAULT_REMOTE_RETENTION_DAYS = 14;
const R2_PG_PREFIX = "_system_backups/postgres/";
const R2_MEDIA_PREFIX = "_system_backups/object-storage/";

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

function formatUtcTimestampSlug(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    "-",
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    "Z",
  ].join("");
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw?.trim() ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function runSubprocess(
  command: string,
  args: readonly string[],
  envOverrides?: Record<string, string>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stderrChunks: string[] = [];
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    child.once("error", (err) => {
      reject(
        new Error(
          `[tanage-backup] Không thể chạy lệnh "${command}": ${err.message}`,
        ),
      );
    });

    child.once("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const stderrText = stderrChunks.join("").trim().slice(0, 500);
      reject(
        new Error(
          `[tanage-backup] Lệnh "${command}" thoát với mã ${code ?? "null"}: ${stderrText}`,
        ),
      );
    });
  });
}

function directoryHasFiles(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isFile()) return true;
    if (entry.isDirectory() && directoryHasFiles(full)) return true;
  }
  return false;
}

function rotateLocalFiles(
  backupDir: string,
  prefix: string,
  suffix: string,
  keepCount: number,
): number {
  if (!fs.existsSync(backupDir)) return 0;
  const matching = fs
    .readdirSync(backupDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
    .map((name) => {
      const fullPath = path.join(backupDir, name);
      const stat = fs.statSync(fullPath);
      return { name, fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  let removed = 0;
  for (const stale of matching.slice(keepCount)) {
    fs.rmSync(stale.fullPath, { force: true });
    fs.rmSync(`${stale.fullPath}.sha256`, { force: true });
    removed += 1;
  }
  return removed;
}

function resolveBackupsDir(): string {
  const raw = process.env.TANAGE_BACKUPS_DIR?.trim();
  if (raw && raw.length > 0) {
    return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  }
  return path.resolve(process.cwd(), ".data", "backups");
}

function resolveObjectStorageDir(): string {
  const raw = process.env.TANAGE_OBJECT_STORAGE_DIR?.trim();
  if (raw && raw.length > 0) {
    return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
  }
  return path.resolve(process.cwd(), ".data", "object-storage");
}

interface CliOptions {
  readonly inputFile: string | null;
  readonly outputFile: string | null;
  readonly skipR2: boolean;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let inputFile: string | null = null;
  let outputFile: string | null = null;
  let skipR2 = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--input-file" && argv[i + 1]) {
      inputFile = path.resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--output-file" && argv[i + 1]) {
      outputFile = path.resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--skip-r2") {
      skipR2 = true;
    }
  }

  return { inputFile, outputFile, skipR2 };
}

async function main(): Promise<void> {
  loadOptionalEnvFiles();
  const cli = parseCliArgs(process.argv.slice(2));

  // Enforce strong >= 32-char symmetric encryption key ALWAYS (especially prod & R2)
  const encryptionKey = assertValidBackupEncryptionKey(
    process.env.BACKUP_ENCRYPTION_KEY,
  );

  // Direct file encryption mode (useful for deterministic CI round-trip verification)
  if (cli.inputFile && cli.outputFile) {
    const result = await encryptFileToTngb(
      cli.inputFile,
      cli.outputFile,
      encryptionKey,
    );
    fs.writeFileSync(
      `${result.outputPath}.sha256`,
      `${result.sha256Hex}  ${path.basename(result.outputPath)}\n`,
      "utf8",
    );
    console.log(
      JSON.stringify({
        ok: true,
        mode: "encrypt-file",
        outputPath: result.outputPath,
        plaintextBytes: result.plaintextBytes,
        encryptedBytes: result.encryptedBytes,
        sha256Hex: result.sha256Hex,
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
      "[tanage-backup] Thiếu DATABASE_URL / DIRECT_DATABASE_URL để chạy pg_dump.",
    );
  }

  const backupsDir = resolveBackupsDir();
  fs.mkdirSync(backupsDir, { recursive: true });

  const localRetention = parsePositiveInt(
    process.env.BACKUP_LOCAL_RETENTION,
    DEFAULT_LOCAL_RETENTION,
  );
  const remoteRetentionDays = parsePositiveInt(
    process.env.BACKUP_REMOTE_RETENTION_DAYS,
    DEFAULT_REMOTE_RETENTION_DAYS,
  );
  const s3Config = cli.skipR2 ? null : resolveBackupS3Config(process.env);
  const stamp = formatUtcTimestampSlug();
  const nonce = crypto.randomBytes(3).toString("hex");

  // 1. Dump PostgreSQL custom format (-Fc) to temp file & encrypt via TNGB AES-256-GCM stream
  const tmpPgDump = path.join(backupsDir, `.tmp-pg-${stamp}-${nonce}.dump`);
  const encPgFileName = `tanage-pg-${stamp}.dump.enc`;
  const encPgPath = path.join(backupsDir, encPgFileName);

  let pgResult: Awaited<ReturnType<typeof encryptFileToTngb>>;
  try {
    await runSubprocess("pg_dump", [
      "--format=custom",
      "--no-owner",
      "--no-privileges",
      "--file",
      tmpPgDump,
      dbUrl,
    ]);
    pgResult = await encryptFileToTngb(tmpPgDump, encPgPath, encryptionKey);
    fs.writeFileSync(
      `${encPgPath}.sha256`,
      `${pgResult.sha256Hex}  ${encPgFileName}\n`,
      "utf8",
    );
  } finally {
    fs.rmSync(tmpPgDump, { force: true });
  }

  const prunedLocalPg = rotateLocalFiles(
    backupsDir,
    "tanage-pg-",
    ".dump.enc",
    localRetention,
  );

  // 2. If local-signed object storage has files, tar+gzip & encrypt symmetrically with TNGB
  const objectStorageDir = resolveObjectStorageDir();
  let mediaSummary: {
    readonly fileName: string;
    readonly encryptedBytes: number;
    readonly sha256Hex: string;
    readonly uploadedToR2: boolean;
  } | null = null;

  if (directoryHasFiles(objectStorageDir)) {
    const tmpMediaTar = path.join(
      backupsDir,
      `.tmp-media-${stamp}-${nonce}.tar.gz`,
    );
    const encMediaFileName = `tanage-media-${stamp}.tar.gz.enc`;
    const encMediaPath = path.join(backupsDir, encMediaFileName);

    try {
      await runSubprocess("tar", [
        "-czf",
        tmpMediaTar,
        "-C",
        objectStorageDir,
        ".",
      ]);
      const mediaResult = await encryptFileToTngb(
        tmpMediaTar,
        encMediaPath,
        encryptionKey,
      );
      fs.writeFileSync(
        `${encMediaPath}.sha256`,
        `${mediaResult.sha256Hex}  ${encMediaFileName}\n`,
        "utf8",
      );

      let uploadedMedia = false;
      if (s3Config) {
        await uploadEncryptedBackupToR2(
          s3Config,
          `${R2_MEDIA_PREFIX}${encMediaFileName}`,
          encMediaPath,
        );
        await pruneExpiredBackupsInR2(
          s3Config,
          R2_MEDIA_PREFIX,
          remoteRetentionDays,
        );
        uploadedMedia = true;
      }

      rotateLocalFiles(
        backupsDir,
        "tanage-media-",
        ".tar.gz.enc",
        localRetention,
      );

      mediaSummary = {
        fileName: encMediaFileName,
        encryptedBytes: mediaResult.encryptedBytes,
        sha256Hex: mediaResult.sha256Hex,
        uploadedToR2: uploadedMedia,
      };
    } finally {
      fs.rmSync(tmpMediaTar, { force: true });
    }
  }

  // 3. Stream encrypted PG archive to Cloudflare R2 (explicit Content-Length) + 14-day prune
  let uploadedPgKey: string | null = null;
  let prunedRemotePg = 0;

  if (s3Config) {
    const remoteKey = `${R2_PG_PREFIX}${encPgFileName}`;
    await uploadEncryptedBackupToR2(s3Config, remoteKey, encPgPath);
    uploadedPgKey = remoteKey;
    prunedRemotePg = await pruneExpiredBackupsInR2(
      s3Config,
      R2_PG_PREFIX,
      remoteRetentionDays,
    );
  }

  console.log(
    JSON.stringify({
      ok: true,
      timestamp: new Date().toISOString(),
      postgres: {
        fileName: encPgFileName,
        plaintextBytes: pgResult.plaintextBytes,
        encryptedBytes: pgResult.encryptedBytes,
        sha256Hex: pgResult.sha256Hex,
        prunedLocalCount: prunedLocalPg,
        r2Key: uploadedPgKey,
        prunedRemoteCount: prunedRemotePg,
      },
      localObjectStorageBackup: mediaSummary,
    }),
  );
}

void main().catch((error: unknown) => {
  console.error(
    "[tanage-backup] FAILED:",
    error instanceof Error ? error.message : String(error),
  );
  process.exit(1);
});
