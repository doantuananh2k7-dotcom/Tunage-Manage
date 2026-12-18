import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

/**
 * Tanage Layer 8 — Multi-Entry Node 24 ESM Server Bundler (`pnpm build:server`).
 * Compiles:
 *  1. `server/index.ts` -> `dist-server/index.mjs`
 *  2. `scripts/backup-postgres.ts` -> `dist-server/backup-postgres.mjs` (when present)
 *  3. `scripts/restore-postgres.ts` -> `dist-server/restore-postgres.mjs` (when present)
 * Preserves full source maps (`--enable-source-maps`) and keeps heavy native/driver/runtime
 * packages external so `pnpm prune --prod` + `node_modules/` stays lean and deterministic.
 */

const ROOT_DIR = process.cwd();
const OUT_DIR = path.resolve(ROOT_DIR, "dist-server");

const EXTERNAL_PACKAGES = [
  "postgres",
  "@electric-sql/pglite",
  "pino",
  "pino-pretty",
  "@sentry/node",
  "bullmq",
  "web-push",
  "croner",
] as const;

const ESM_CREATE_REQUIRE_BANNER =
  "import { createRequire as __tanageCreateRequire } from 'node:module'; const require = __tanageCreateRequire(import.meta.url);";

interface ServerEntrySpec {
  readonly sourceRel: string;
  readonly outFileName: string;
  readonly required: boolean;
}

const ENTRY_SPECS: readonly ServerEntrySpec[] = [
  {
    sourceRel: "server/index.ts",
    outFileName: "index.mjs",
    required: true,
  },
  {
    sourceRel: "scripts/backup-postgres.ts",
    outFileName: "backup-postgres.mjs",
    required: false,
  },
  {
    sourceRel: "scripts/restore-postgres.ts",
    outFileName: "restore-postgres.mjs",
    required: false,
  },
];

function resolveBuildSha(): string {
  const fromEnv = process.env.TANAGE_BUILD_SHA?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv.slice(0, 64);
  }
  try {
    const gitSha = execSync("git rev-parse --short HEAD", {
      cwd: ROOT_DIR,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (gitSha.length > 0) {
      return gitSha.slice(0, 64);
    }
  } catch {
    // Non-git workspace or git unavailable inside minimal container
  }
  return "local-dev";
}

function resolveBuildTime(): string {
  const fromEnv = process.env.TANAGE_BUILD_TIME?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  return new Date().toISOString();
}

async function main(): Promise<void> {
  const buildSha = resolveBuildSha();
  const buildTime = resolveBuildTime();

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const builtOutputs: string[] = [];

  for (const spec of ENTRY_SPECS) {
    const entryAbs = path.resolve(ROOT_DIR, spec.sourceRel);
    if (!fs.existsSync(entryAbs)) {
      if (spec.required) {
        throw new Error(
          `[build:server] Required server entry missing: ${spec.sourceRel}`,
        );
      }
      continue;
    }

    const outfile = path.join(OUT_DIR, spec.outFileName);
    await build({
      entryPoints: [entryAbs],
      outfile,
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      sourcemap: true,
      sourcesContent: false,
      minify: false,
      keepNames: true,
      logLevel: "info",
      external: [...EXTERNAL_PACKAGES],
      banner: {
        js: ESM_CREATE_REQUIRE_BANNER,
      },
      define: {
        __TANAGE_SERVER_BUILD_SHA__: JSON.stringify(buildSha),
        __TANAGE_SERVER_BUILD_TIME__: JSON.stringify(buildTime),
      },
    });

    const stats = fs.statSync(outfile);
    const sizeKb = (stats.size / 1024).toFixed(1);
    builtOutputs.push(`dist-server/${spec.outFileName} (${sizeKb} KiB)`);
  }

  console.log(
    `[build:server] Built ${builtOutputs.length} ESM entrypoint(s) [sha=${buildSha}, time=${buildTime}]: ${builtOutputs.join(", ")}`,
  );
}

void main().catch((error: unknown) => {
  console.error("[build:server] Build failed:", error);
  process.exit(1);
});
