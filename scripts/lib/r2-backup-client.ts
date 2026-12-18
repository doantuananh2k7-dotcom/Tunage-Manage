import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AwsClient } from "aws4fetch";

/* ============================================================================
 * Tanage Layer 8 — Streaming Cloudflare R2 / S3 Backup Client (`aws4fetch`)
 * - Computes exact `Content-Length` from `fs.statSync` before streaming `PUT`
 * - Supports `ListObjectsV2`, signed `GET` streaming download, and 14-day pruning
 * ========================================================================== */

export interface BackupS3Config {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly forcePathStyle: boolean;
}

export interface RemoteBackupObject {
  readonly key: string;
  readonly lastModifiedMs: number;
  readonly sizeBytes: number;
}

export function resolveBackupS3Config(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BackupS3Config | null {
  const endpoint = env.S3_ENDPOINT?.trim() || "";
  const bucket = env.S3_BUCKET?.trim() || "";
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim() || "";
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim() || "";

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }

  const region = env.S3_REGION?.trim() || "auto";
  const isR2 = endpoint.toLowerCase().includes(".r2.cloudflarestorage.com");
  const forcePathStyle =
    isR2 || env.S3_FORCE_PATH_STYLE?.trim().toLowerCase() === "true";

  return {
    endpoint: endpoint.replace(/\/+$/, ""),
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    forcePathStyle,
  };
}

function buildObjectUrl(config: BackupS3Config, key?: string): URL {
  const base = new URL(config.endpoint);
  const encodedKey = key
    ? key
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/")
    : "";

  if (config.forcePathStyle) {
    const prefix = base.pathname.replace(/\/+$/, "");
    base.pathname = encodedKey
      ? `${prefix}/${encodeURIComponent(config.bucket)}/${encodedKey}`
      : `${prefix}/${encodeURIComponent(config.bucket)}`;
  } else {
    base.hostname = `${config.bucket}.${base.hostname}`;
    base.pathname = encodedKey ? `/${encodedKey}` : "/";
  }

  return base;
}

function createAwsClient(config: BackupS3Config): AwsClient {
  return new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    service: "s3",
    region: config.region,
  });
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseListObjectsV2Xml(xml: string): {
  readonly objects: RemoteBackupObject[];
  readonly nextContinuationToken: string | null;
} {
  const objects: RemoteBackupObject[] = [];
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;

  for (const match of xml.matchAll(contentsRegex)) {
    const block = match[1] ?? "";
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    const modMatch = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block);
    const sizeMatch = /<Size>(\d+)<\/Size>/.exec(block);

    const key = keyMatch?.[1] ? decodeXmlEntities(keyMatch[1].trim()) : "";
    const lastModifiedMs = modMatch?.[1] ? Date.parse(modMatch[1].trim()) : NaN;
    const sizeBytes = sizeMatch?.[1] ? Number.parseInt(sizeMatch[1], 10) : 0;

    if (key.length > 0 && Number.isFinite(lastModifiedMs)) {
      objects.push({
        key,
        lastModifiedMs,
        sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
      });
    }
  }

  const truncatedMatch = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml);
  const tokenMatch =
    /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
  const nextContinuationToken =
    truncatedMatch?.[1]?.toLowerCase() === "true" && tokenMatch?.[1]
      ? decodeXmlEntities(tokenMatch[1].trim())
      : null;

  return { objects, nextContinuationToken };
}

/**
 * Streams an encrypted backup file from disk to S3 / Cloudflare R2 with explicit
 * `Content-Length` (`fs.statSync`) and `x-amz-content-sha256: UNSIGNED-PAYLOAD`.
 */
export async function uploadEncryptedBackupToR2(
  config: BackupS3Config,
  objectKey: string,
  localFilePath: string,
): Promise<{ readonly objectKey: string; readonly byteSize: number }> {
  const stat = fs.statSync(localFilePath);
  if (!stat.isFile()) {
    throw new Error(`[r2-backup] Local file not found: ${localFilePath}`);
  }

  const aws = createAwsClient(config);
  const url = buildObjectUrl(config, objectKey);
  const nodeStream = fs.createReadStream(localFilePath);
  const webBody = Readable.toWeb(nodeStream) as unknown as NonNullable<
    RequestInit["body"]
  >;

  const init: RequestInit & { duplex: "half" } = {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(stat.size),
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
    },
    body: webBody,
    duplex: "half",
  };

  const res = await aws.fetch(url.toString(), init);
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `[r2-backup] PUT ${objectKey} failed (HTTP ${res.status}): ${errBody.slice(0, 300)}`,
    );
  }

  return { objectKey, byteSize: stat.size };
}

export async function listBackupsInR2(
  config: BackupS3Config,
  prefix: string,
): Promise<RemoteBackupObject[]> {
  const aws = createAwsClient(config);
  const collected: RemoteBackupObject[] = [];
  let continuationToken: string | null = null;

  do {
    const url = buildObjectUrl(config);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("prefix", prefix);
    if (continuationToken) {
      url.searchParams.set("continuation-token", continuationToken);
    }

    const res = await aws.fetch(url.toString(), { method: "GET" });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `[r2-backup] ListObjectsV2 prefix="${prefix}" failed (HTTP ${res.status}): ${errBody.slice(0, 300)}`,
      );
    }

    const xml = await res.text();
    const parsed = parseListObjectsV2Xml(xml);
    collected.push(...parsed.objects);
    continuationToken = parsed.nextContinuationToken;
  } while (continuationToken);

  return collected.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
}

export async function deleteBackupObjectInR2(
  config: BackupS3Config,
  objectKey: string,
): Promise<void> {
  const aws = createAwsClient(config);
  const url = buildObjectUrl(config, objectKey);
  const res = await aws.fetch(url.toString(), { method: "DELETE" });
  if (!res.ok && res.status !== 404) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `[r2-backup] DELETE ${objectKey} failed (HTTP ${res.status}): ${errBody.slice(0, 300)}`,
    );
  }
}

export async function pruneExpiredBackupsInR2(
  config: BackupS3Config,
  prefix: string,
  retentionDays: number,
  nowMs = Date.now(),
): Promise<number> {
  const cutoffMs = nowMs - Math.max(1, retentionDays) * 86_400_000;
  const objects = await listBackupsInR2(config, prefix);
  let deletedCount = 0;

  for (const obj of objects) {
    if (obj.lastModifiedMs < cutoffMs) {
      await deleteBackupObjectInR2(config, obj.key);
      deletedCount += 1;
    }
  }

  return deletedCount;
}

export async function downloadBackupFromR2(
  config: BackupS3Config,
  objectKey: string,
  destinationPath: string,
): Promise<number> {
  const aws = createAwsClient(config);
  const url = buildObjectUrl(config, objectKey);
  const res = await aws.fetch(url.toString(), { method: "GET" });

  if (!res.ok || !res.body) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `[r2-backup] GET ${objectKey} failed (HTTP ${res.status}): ${errBody.slice(0, 300)}`,
    );
  }

  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  const tmpDest = `${destinationPath}.dl-${crypto.randomBytes(6).toString("hex")}`;
  const writer = fs.createWriteStream(tmpDest, { mode: 0o600 });

  try {
    const nodeReadable = Readable.fromWeb(
      res.body as unknown as import("node:stream/web").ReadableStream,
    );
    await pipeline(nodeReadable, writer);
    fs.renameSync(tmpDest, destinationPath);
    return fs.statSync(destinationPath).size;
  } catch (error) {
    writer.destroy();
    fs.rmSync(tmpDest, { force: true });
    throw error;
  }
}
