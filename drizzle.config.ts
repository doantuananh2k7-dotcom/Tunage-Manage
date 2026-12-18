import { defineConfig } from "drizzle-kit";

const fallbackLocalPgUrl =
  "postgresql://postgres:postgres@127.0.0.1:5432/tanage";

export default defineConfig({
  dialect: "postgresql",
  schema: "./server/db/schema/index.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
  dbCredentials: {
    url:
      process.env.DIRECT_DATABASE_URL?.trim() ||
      process.env.DATABASE_URL?.trim() ||
      fallbackLocalPgUrl,
  },
});
