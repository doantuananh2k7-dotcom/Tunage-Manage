import { AwsClient } from "aws4fetch";
import {
  PRESIGNED_GET_TTL_SEC,
  PRESIGNED_PUT_TTL_SEC,
} from "../../shared/contracts";
import type {
  MediaMimeType,
  MediaStorageBackend,
} from "../../shared/contracts";

/* ============================================================================
 * Shared Object Storage Backend Contract (Internal to `server/adapters/*`)
 * ========================================================================== */

export interface CreatePresignedPutParams {
  readonly attachmentId: string;
  readonly userId: string;
  readonly objectKey: string;
  readonly mimeType: MediaMimeType;
  readonly expiresSec?: number;
  readonly publicBaseOrigin: string;
}

export interface PresignedPutTicket {
  readonly uploadUrl: string;
  readonly requiredHeaders: Readonly<Record<string, string>>;
  readonly expiresAt: number;
}

export interface CreatePresignedGetParams {
  readonly attachmentId: string;
  readonly userId: string;
  readonly objectKey: string;
  readonly mimeType: MediaMimeType;
  readonly originalFileName: string;
  readonly download: boolean;
  readonly expiresSec?: number;
  readonly publicBaseOrigin: string;
}

export interface PresignedGetTicket {
  readonly downloadUrl: string;
  readonly expiresAt: number;
}

export interface HeadObjectResult {
  readonly exists: boolean;
  readonly contentLength: number | null;
  readonly contentType: string | null;
  readonly etag: string | null;
}

export interface ObjectStorageAdapter {
  readonly storageBackend: MediaStorageBackend;
  createPresignedPut(
    params: CreatePresignedPutParams,
  ): Promise<PresignedPutTicket>;
  createPresignedGet(
    params: CreatePresignedGetParams,
  ): Promise<PresignedGetTicket>;
  headObject(objectKey: string): Promise<HeadObjectResult>;
  deleteObject(objectKey: string): Promise<void>;
}

/**
 * RFC 5987 UTF-8 `Content-Disposition` formatter preserving Vietnamese filenames
 * safely alongside an ASCII fallback (`filename="..."`).
 */
export function buildRfc5987ContentDisposition(
  originalFileName: string,
  download: boolean,
): string {
  const dispositionType = download ? "attachment" : "inline";
  const cleaned = originalFileName
    .replace(/[\r\n\0/\\]+/g, "_")
    .trim()
    .slice(0, 180);
  const safeName = cleaned.length > 0 ? cleaned : "attachment";

  const asciiFallback =
    safeName
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\x20-\x7E]/g, "_")
      .replace(/["\\;]/g, "_")
      .trim() || "attachment";

  const encodedUtf8 = encodeURIComponent(safeName).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );

  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

export function encodeObjectKeySegments(objectKey: string): string {
  return objectKey
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export interface S3PresignedStorageConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly forcePathStyle: boolean;
}

export function resolveS3ConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): S3PresignedStorageConfig | null {
  const endpoint = env.S3_ENDPOINT?.trim() ?? "";
  const bucket = env.S3_BUCKET?.trim() ?? "";
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim() ?? "";
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim() ?? "";

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }

  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    throw new Error(
      `[tanage-s3] S3_ENDPOINT không phải URL hợp lệ: "${endpoint}"`,
    );
  }

  const isCloudflareR2 = parsedEndpoint.hostname
    .toLowerCase()
    .endsWith(".r2.cloudflarestorage.com");
  const explicitPathStyle =
    env.S3_FORCE_PATH_STYLE?.trim().toLowerCase() === "true";

  return {
    endpoint: parsedEndpoint.origin,
    region: env.S3_REGION?.trim() || "auto",
    bucket,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: explicitPathStyle || isCloudflareR2,
  };
}

/**
 * Layer 7 Private S3 / Cloudflare R2 Presigned Object Storage Adapter (`aws4fetch`):
 * - Automatically enables Path-Style URLs for `.r2.cloudflarestorage.com` or `S3_FORCE_PATH_STYLE=true`
 * - Defaults `region` to `"auto"` (Cloudflare R2 standard)
 * - Encodes `objectKey` strictly per segment (`key.split("/").map(encodeURIComponent).join("/")`)
 * - Explicitly sets `?X-Amz-Expires=60` (PUT, `allHeaders: true`, `Content-Type` only, zero `Content-Length`)
 *   and `?X-Amz-Expires=900` (GET, `signQuery: true` WITHOUT `allHeaders: true`, RFC 5987 `response-content-disposition`)
 */
export class S3PresignedStorageAdapter implements ObjectStorageAdapter {
  readonly storageBackend = "s3-presigned" as const;

  private readonly config: S3PresignedStorageConfig;
  private readonly aws: AwsClient;
  private readonly endpointUrl: URL;

  constructor(config: S3PresignedStorageConfig) {
    this.config = config;
    this.endpointUrl = new URL(config.endpoint);
    this.aws = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region || "auto",
      service: "s3",
    });
  }

  buildObjectUrl(objectKey: string): URL {
    const encodedKey = encodeObjectKeySegments(objectKey);
    if (this.config.forcePathStyle) {
      return new URL(
        `${this.endpointUrl.origin}/${encodeURIComponent(this.config.bucket)}/${encodedKey}`,
      );
    }
    return new URL(
      `${this.endpointUrl.protocol}//${this.config.bucket}.${this.endpointUrl.host}/${encodedKey}`,
    );
  }

  async createPresignedPut(
    params: CreatePresignedPutParams,
  ): Promise<PresignedPutTicket> {
    const expiresSec = Math.max(
      10,
      Math.min(300, Math.floor(params.expiresSec ?? PRESIGNED_PUT_TTL_SEC)),
    );
    const putUrl = this.buildObjectUrl(params.objectKey);
    // Mandatory explicit X-Amz-Expires query param BEFORE aws.sign() (overrides aws4fetch 86400s default)
    putUrl.searchParams.set("X-Amz-Expires", String(expiresSec));

    const request = new Request(putUrl.toString(), {
      method: "PUT",
      headers: {
        "Content-Type": params.mimeType,
      },
    });

    const signed = await this.aws.sign(request, {
      aws: {
        signQuery: true,
        allHeaders: true,
      },
    });

    return {
      uploadUrl: signed.url,
      requiredHeaders: {
        "Content-Type": params.mimeType,
      },
      expiresAt: Date.now() + expiresSec * 1000,
    };
  }

  async createPresignedGet(
    params: CreatePresignedGetParams,
  ): Promise<PresignedGetTicket> {
    const expiresSec = Math.max(
      60,
      Math.min(3600, Math.floor(params.expiresSec ?? PRESIGNED_GET_TTL_SEC)),
    );
    const getUrl = this.buildObjectUrl(params.objectKey);
    getUrl.searchParams.set("X-Amz-Expires", String(expiresSec));
    getUrl.searchParams.set("response-content-type", params.mimeType);
    getUrl.searchParams.set(
      "response-content-disposition",
      buildRfc5987ContentDisposition(params.originalFileName, params.download),
    );

    const request = new Request(getUrl.toString(), {
      method: "GET",
    });

    const signed = await this.aws.sign(request, {
      aws: {
        signQuery: true,
      },
    });

    return {
      downloadUrl: signed.url,
      expiresAt: Date.now() + expiresSec * 1000,
    };
  }

  async headObject(objectKey: string): Promise<HeadObjectResult> {
    const url = this.buildObjectUrl(objectKey);
    const response = await this.aws.fetch(url.toString(), {
      method: "HEAD",
    });

    if (response.status === 404 || response.status === 403) {
      return {
        exists: false,
        contentLength: null,
        contentType: null,
        etag: null,
      };
    }

    if (!response.ok) {
      throw new Error(
        `[tanage-s3] HEAD object thất bại (HTTP ${response.status}) cho "${objectKey}".`,
      );
    }

    const rawLength = response.headers.get("content-length");
    const parsedLength =
      rawLength !== null ? Number.parseInt(rawLength, 10) : Number.NaN;
    const rawContentType = response.headers.get("content-type");
    const normalizedType = rawContentType
      ? rawContentType.split(";")[0]?.trim().toLowerCase() || null
      : null;

    return {
      exists: true,
      contentLength: Number.isFinite(parsedLength) ? parsedLength : null,
      contentType: normalizedType,
      etag: response.headers.get("etag"),
    };
  }

  async deleteObject(objectKey: string): Promise<void> {
    const url = this.buildObjectUrl(objectKey);
    const response = await this.aws.fetch(url.toString(), {
      method: "DELETE",
    });
    if (
      !response.ok &&
      response.status !== 404 &&
      response.status !== 204
    ) {
      throw new Error(
        `[tanage-s3] DELETE object thất bại (HTTP ${response.status}) cho "${objectKey}".`,
      );
    }
  }
}
