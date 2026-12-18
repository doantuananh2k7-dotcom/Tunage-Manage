import fs from "node:fs";
import path from "node:path";

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:5173",
  "https://localhost:5173",
  "http://127.0.0.1:5173",
] as const;

function loadOptionalEnvFiles(): void {
  const loadEnv = (
    process as NodeJS.Process & { loadEnvFile?: (filePath?: string) => void }
  ).loadEnvFile;
  if (typeof loadEnv !== "function") return;

  for (const filename of [".env.local", ".env"]) {
    const fullPath = path.resolve(process.cwd(), filename);
    if (fs.existsSync(fullPath)) {
      try {
        loadEnv(fullPath);
      } catch {
        // Ignore non-fatal parse issues in helper CLI
      }
    }
  }
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolveAllowedOrigins(): string[] {
  const origins = new Set<string>(DEFAULT_CORS_ORIGINS);

  const candidates = [
    process.env.BETTER_AUTH_URL,
    process.env.APP_ORIGIN,
    ...(process.env.TANAGE_TRUSTED_ORIGINS ?? "").split(/[\s,;]+/),
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    const normalized = normalizeOrigin(raw);
    if (normalized) {
      origins.add(normalized);
    }
  }

  return [...origins];
}

function main(): void {
  loadOptionalEnvFiles();

  const origins = resolveAllowedOrigins();
  const allowedMethods = ["GET", "PUT", "HEAD"] as const;
  const allowedHeaders = ["Content-Type", "Range"] as const;
  const exposeHeaders = [
    "ETag",
    "Content-Length",
    "Content-Range",
    "Accept-Ranges",
  ] as const;
  const maxAgeSeconds = 3600;

  const cloudflareR2Cors = [
    {
      Allowed: {
        Origins: origins,
        Methods: [...allowedMethods],
        Headers: [...allowedHeaders],
      },
      ExposeHeaders: [...exposeHeaders],
      MaxAgeSeconds: maxAgeSeconds,
    },
  ];

  const awsS3CliCors = {
    CORSRules: [
      {
        AllowedOrigins: origins,
        AllowedMethods: [...allowedMethods],
        AllowedHeaders: [...allowedHeaders],
        ExposeHeaders: [...exposeHeaders],
        MaxAgeSeconds: maxAgeSeconds,
      },
    ],
  };

  console.log(
    "============================================================================",
  );
  console.log(
    "1) Cloudflare R2 Dashboard CORS JSON (Bucket -> Settings -> CORS Policy):",
  );
  console.log(
    "============================================================================",
  );
  console.log(JSON.stringify(cloudflareR2Cors, null, 2));

  console.log("");
  console.log(
    "============================================================================",
  );
  console.log(
    "2) AWS S3 CLI / SeaweedFS / MinIO CORS JSON (`aws s3api put-bucket-cors`):",
  );
  console.log(
    "============================================================================",
  );
  console.log(JSON.stringify(awsS3CliCors, null, 2));
}

main();
