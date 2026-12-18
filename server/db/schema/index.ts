import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { authSchema } from "./auth";
import { domainSchema } from "./domain";
import { platformSchema } from "./platform";

export * from "./auth";
export * from "./platform";
export * from "./domain";

export const schema = {
  ...authSchema,
  ...platformSchema,
  ...domainSchema,
} as const;

export type TanageSchema = typeof schema;

/**
 * Driver-agnostic Drizzle PostgreSQL database/transaction type shared across
 * Postgres.js (`postgres`), embedded PGlite (`@electric-sql/pglite`), and
 * `db.transaction` / `SAVEPOINT` handles.
 */
export type TanagePgDatabase = PgDatabase<PgQueryResultHKT, TanageSchema>;
