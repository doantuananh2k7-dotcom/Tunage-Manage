CREATE TABLE IF NOT EXISTS "chat_ratelimit" (
	"bucket_key" text PRIMARY KEY NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	"window_started_at_ms" bigint NOT NULL,
	"reset_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_ratelimit_reset_at_idx" ON "chat_ratelimit" USING btree ("reset_at_ms");
