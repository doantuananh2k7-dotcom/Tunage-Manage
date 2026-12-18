import fs from "node:fs";
import path from "node:path";
import { closeDatabase } from "./client";
import { runMigrations } from "./migrate";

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
      } catch (error) {
        console.warn(`[tanage-migrate] Could not parse ${filename}:`, error);
      }
    }
  }
}

async function main(): Promise<void> {
  loadOptionalEnvFiles();

  try {
    const { backend, migrationsFolder } = await runMigrations();
    console.log(
      `[tanage-migrate] Migrations applied successfully (backend=${backend}, folder=${migrationsFolder}).`,
    );
  } finally {
    await closeDatabase();
  }
}

void main().catch((error: unknown) => {
  console.error(
    "[tanage-migrate] Migration failed:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
