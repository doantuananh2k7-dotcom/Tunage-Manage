CREATE TABLE IF NOT EXISTS "auth_ratelimit" (
	"bucket_key" text PRIMARY KEY NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"window_started_at_ms" bigint NOT NULL,
	"locked_until_ms" bigint DEFAULT 0 NOT NULL,
	"updated_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "auth_ratelimit_locked_until_idx" ON "auth_ratelimit" USING btree ("locked_until_ms");
