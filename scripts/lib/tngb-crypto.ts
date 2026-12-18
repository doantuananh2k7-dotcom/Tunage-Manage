import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/* ============================================================================
 * Tanage Layer 8 — Symmetric `TNGB` v1 Binary Frame (`AES-256-GCM` Stream)
 * Layout (minimum 49 bytes):
 *   [0..3]              4 bytes  ASCII magic "TNGB"
 *   [4]                 1 byte   format version = 1
 *   [5..20]            16 bytes  random scrypt Salt
 *   [21..32]           12 bytes  random AES-256-GCM IV
 *   [33..size-17]       N bytes  AES-256-GCM ciphertext stream
 *   [size-16..size-1]  16 bytes  AES-256-GCM AuthTag
 *
 * Streams exclusively via `fs.createReadStream` / `fs.createWriteStream` (<20MB RAM)
 * and uses identical `scryptSync(key, salt, 32)` + 16-byte AuthTag framing on both sides.
 * ========================================================================== */

export const TNGB_MAGIC = Buffer.from("TNGB", "ascii");
export const TNGB_VERSION = 1 as const;
export const TNGB_SALT_BYTES = 16;
export const TNGB_IV_BYTES = 12;
export const TNGB_HEADER_BYTES =
  TNGB_MAGIC.length + 1 + TNGB_SALT_BYTES + TNGB_IV_BYTES; // 33 bytes
export const TNGB_AUTH_TAG_BYTES = 16;
export const TNGB_MIN_FILE_BYTES = TNGB_HEADER_BYTES + TNGB_AUTH_TAG_BYTES; // 49 bytes
export const MIN_BACKUP_KEY_LENGTH = 32;

export interface TngbEncryptResult {
  readonly outputPath: string;
  readonly plaintextBytes: number;
  readonly encryptedBytes: number;
  readonly sha256Hex: string;
}

export interface TngbDecryptResult {
  readonly outputPath: string | null;
  readonly encryptedBytes: number;
  readonly plaintextBytes: number;
  readonly plaintextSha256Hex: string;
}

export function assertValidBackupEncryptionKey(
  rawKey: string | undefined,
): string {
  const key = rawKey?.trim() ?? "";
  if (key.length < MIN_BACKUP_KEY_LENGTH) {
    throw new Error(
      `[tanage-backup] BACKUP_ENCRYPTION_KEY phải có tối thiểu ${MIN_BACKUP_KEY_LENGTH} ký tự ngẫu nhiên (hiện có ${key.length} ký tự). Cấm mã hóa yếu hoặc tải bản sao lưu trần lên đám mây.`,
    );
  }
  return key;
}

function deriveAes256Key(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32);
}

export async function sha256FileHex(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  const reader = fs.createReadStream(filePath);
  for await (const chunk of reader) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function writeChunkWithBackpressure(
  stream: fs.WriteStream,
  data: Buffer,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    stream.once("error", onError);
    const ok = stream.write(data);
    if (ok) {
      stream.removeListener("error", onError);
      resolve();
    } else {
      stream.once("drain", () => {
        stream.removeListener("error", onError);
        resolve();
      });
    }
  });
}

function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.once("error", reject);
    stream.once("finish", resolve);
    stream.end();
  });
}

/**
 * Encrypts `inputPath` into the symmetric `TNGB` v1 `AES-256-GCM` stream format at `outputPath`.
 */
export async function encryptFileToTngb(
  inputPath: string,
  outputPath: string,
  passphrase: string,
): Promise<TngbEncryptResult> {
  const validatedKey = assertValidBackupEncryptionKey(passphrase);
  const inputStat = fs.statSync(inputPath);
  if (!inputStat.isFile()) {
    throw new Error(`[tngb] Input path is not a regular file: ${inputPath}`);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpOutPath = `${outputPath}.tmp-${crypto.randomBytes(6).toString("hex")}`;

  const salt = crypto.randomBytes(TNGB_SALT_BYTES);
  const iv = crypto.randomBytes(TNGB_IV_BYTES);
  const derivedKey = deriveAes256Key(validatedKey, salt);
  const cipher = crypto.createCipheriv("aes-256-gcm", derivedKey, iv);

  const header = Buffer.allocUnsafe(TNGB_HEADER_BYTES);
  TNGB_MAGIC.copy(header, 0);
  header[4] = TNGB_VERSION;
  salt.copy(header, 5);
  iv.copy(header, 21);

  const outputHash = crypto.createHash("sha256");
  const outStream = fs.createWriteStream(tmpOutPath, { mode: 0o600 });

  try {
    outputHash.update(header);
    await writeChunkWithBackpressure(outStream, header);

    const hashTap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        outputHash.update(chunk);
        callback(null, chunk);
      },
    });

    await pipeline(fs.createReadStream(inputPath), cipher, hashTap, outStream, {
      end: false,
    });

    const authTag = cipher.getAuthTag();
    if (authTag.length !== TNGB_AUTH_TAG_BYTES) {
      throw new Error(
        `[tngb] Unexpected GCM auth tag length: ${authTag.length}`,
      );
    }

    outputHash.update(authTag);
    await writeChunkWithBackpressure(outStream, authTag);
    await closeWriteStream(outStream);

    fs.renameSync(tmpOutPath, outputPath);
    const encStat = fs.statSync(outputPath);

    return {
      outputPath,
      plaintextBytes: inputStat.size,
      encryptedBytes: encStat.size,
      sha256Hex: outputHash.digest("hex"),
    };
  } catch (error) {
    outStream.destroy();
    fs.rmSync(tmpOutPath, { force: true });
    throw error;
  }
}

/**
 * Verifies & decrypts a `TNGB` v1 `AES-256-GCM` archive.
 * - Enforces `fileSize >= 49`
 * - Reads magic `"TNGB"`, version `1`, 16-byte `salt`, 12-byte `iv` from bytes `0..32`
 * - Reads 16-byte `AuthTag` at exact offset `fileSize - 16`
 * - Streams ciphertext strictly in byte range `start: 33, end: fileSize - 17`
 * - When `outputPath === null`, operates in `--verify-only` mode without writing plaintext to disk
 */
export async function decryptTngbFile(
  inputPath: string,
  outputPath: string | null,
  passphrase: string,
): Promise<TngbDecryptResult> {
  const validatedKey = assertValidBackupEncryptionKey(passphrase);
  const stat = fs.statSync(inputPath);
  if (!stat.isFile()) {
    throw new Error(`[tngb] Encrypted backup is not a file: ${inputPath}`);
  }
  if (stat.size < TNGB_MIN_FILE_BYTES) {
    throw new Error(
      `[tngb] Tệp sao lưu quá nhỏ (${stat.size} bytes < ${TNGB_MIN_FILE_BYTES} bytes) — tệp bị hỏng hoặc không đúng chuẩn TNGB.`,
    );
  }

  const header = Buffer.allocUnsafe(TNGB_HEADER_BYTES);
  const authTag = Buffer.allocUnsafe(TNGB_AUTH_TAG_BYTES);

  const fd = fs.openSync(inputPath, "r");
  try {
    const headerRead = fs.readSync(fd, header, 0, TNGB_HEADER_BYTES, 0);
    if (headerRead !== TNGB_HEADER_BYTES) {
      throw new Error("[tngb] Không đọc đủ 33 byte phần đầu khung TNGB.");
    }
    const tagRead = fs.readSync(
      fd,
      authTag,
      0,
      TNGB_AUTH_TAG_BYTES,
      stat.size - TNGB_AUTH_TAG_BYTES,
    );
    if (tagRead !== TNGB_AUTH_TAG_BYTES) {
      throw new Error("[tngb] Không đọc đủ 16 byte AuthTag cuối tệp TNGB.");
    }
  } finally {
    fs.closeSync(fd);
  }

  if (!header.subarray(0, 4).equals(TNGB_MAGIC)) {
    throw new Error(
      '[tngb] Sai định dạng tệp sao lưu: thiếu chữ ký đầu tệp "TNGB".',
    );
  }
  const version = header[4];
  if (version !== TNGB_VERSION) {
    throw new Error(
      `[tngb] Phiên bản khung TNGB không được hỗ trợ: v${version} (chỉ hỗ trợ v${TNGB_VERSION}).`,
    );
  }

  const salt = header.subarray(5, 21);
  const iv = header.subarray(21, 33);
  const derivedKey = deriveAes256Key(validatedKey, salt);
  const decipher = crypto.createDecipheriv("aes-256-gcm", derivedKey, iv);
  decipher.setAuthTag(authTag);

  const plaintextHash = crypto.createHash("sha256");
  let plaintextBytes = 0;

  let tmpOutPath: string | null = null;
  let outStream: fs.WriteStream | null = null;

  if (outputPath !== null) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    tmpOutPath = `${outputPath}.tmp-${crypto.randomBytes(6).toString("hex")}`;
    outStream = fs.createWriteStream(tmpOutPath, { mode: 0o600 });
  }

  try {
    const ciphertextEndInclusive = stat.size - TNGB_AUTH_TAG_BYTES - 1; // fileSize - 17

    if (ciphertextEndInclusive < TNGB_HEADER_BYTES) {
      // Zero-byte plaintext payload: finalize decipher directly to authenticate tag
      const finalChunk = decipher.final();
      if (finalChunk.length > 0) {
        plaintextBytes += finalChunk.length;
        plaintextHash.update(finalChunk);
        if (outStream) {
          await writeChunkWithBackpressure(outStream, finalChunk);
        }
      }
      if (outStream) {
        await closeWriteStream(outStream);
      }
    } else {
      const cipherReader = fs.createReadStream(inputPath, {
        start: TNGB_HEADER_BYTES,
        end: ciphertextEndInclusive,
      });

      const sinkCounter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          plaintextBytes += chunk.length;
          plaintextHash.update(chunk);
          callback(null, outStream ? chunk : undefined);
        },
      });

      if (outStream) {
        await pipeline(cipherReader, decipher, sinkCounter, outStream);
      } else {
        await pipeline(cipherReader, decipher, sinkCounter);
      }
    }

    if (tmpOutPath && outputPath) {
      fs.renameSync(tmpOutPath, outputPath);
    }

    return {
      outputPath,
      encryptedBytes: stat.size,
      plaintextBytes,
      plaintextSha256Hex: plaintextHash.digest("hex"),
    };
  } catch (error) {
    if (outStream) {
      outStream.destroy();
    }
    if (tmpOutPath) {
      fs.rmSync(tmpOutPath, { force: true });
    }
    throw new Error(
      `[tngb] Giải mã/Xác thực AES-256-GCM thất bại (sai BACKUP_ENCRYPTION_KEY hoặc tệp bị sửa đổi): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
