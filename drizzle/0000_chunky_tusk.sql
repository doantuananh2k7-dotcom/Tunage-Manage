CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "passkey" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"aaguid" text,
	CONSTRAINT "passkey_credential_id_unique" UNIQUE("credential_id")
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "allowlist_seats" (
	"email" text PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"invite_code" text,
	"require_invite_code_on_first_claim" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'invited' NOT NULL,
	"claimed_by_user_id" text,
	"added_at" bigint NOT NULL,
	"claimed_at" bigint
);
--> statement-breakpoint
CREATE TABLE "app_system_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "background_jobs" (
	"safe_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"job_name" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"status" text NOT NULL,
	"run_at_ms" bigint NOT NULL,
	"locked_until_ms" bigint,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"last_error" text,
	"updated_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"endpoint" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"device_id" text NOT NULL,
	"device_label" text NOT NULL,
	"app_origin" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"vapid_public_key" text NOT NULL,
	"preferences_json" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"last_success_at" bigint,
	"failure_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limit_windows" (
	"bucket_key" text PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"reset_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "courses" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"day_of_week" integer NOT NULL,
	"start_time_hm" text NOT NULL,
	"end_time_hm" text NOT NULL,
	"period_label" text NOT NULL,
	"room" text NOT NULL,
	"lecturer" text NOT NULL,
	"bring_note" text NOT NULL,
	"credits" integer NOT NULL,
	"syllabus_note" text NOT NULL,
	"attended_count" integer DEFAULT 0 NOT NULL,
	"last_check_in_date_key" text,
	"absent_count" integer DEFAULT 0 NOT NULL,
	"max_allowed_absences" integer NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "courses_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "daily_vitals" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"date_key" text NOT NULL,
	"water_ml" integer NOT NULL,
	"sleep_hours" double precision NOT NULL,
	"workout_done" boolean DEFAULT false NOT NULL,
	"focus_minutes" integer NOT NULL,
	"streak_days" integer NOT NULL,
	"daily_budget" bigint NOT NULL,
	"monthly_budget" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "daily_vitals_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "deadlines" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"kind" text NOT NULL,
	"course_id" text NOT NULL,
	"course_name" text NOT NULL,
	"title" text NOT NULL,
	"due_date" text NOT NULL,
	"priority" text NOT NULL,
	"status" text NOT NULL,
	"subtasks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "deadlines_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "expenses" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"date_key" text NOT NULL,
	"month_key" text NOT NULL,
	"amount" bigint NOT NULL,
	"category" text NOT NULL,
	"note" text NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "expenses_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "flashcards" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"category" text NOT NULL,
	"front_question" text NOT NULL,
	"back_answer" text NOT NULL,
	"code_snippet" text NOT NULL,
	"status" text NOT NULL,
	"review_box" integer NOT NULL,
	"next_review_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "flashcards_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "grade_sim_presets" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"course_id" text NOT NULL,
	"course_name" text NOT NULL,
	"credits" integer NOT NULL,
	"weight_attendance" integer NOT NULL,
	"weight_midterm" integer NOT NULL,
	"weight_final" integer NOT NULL,
	"score_attendance" double precision NOT NULL,
	"score_midterm" double precision NOT NULL,
	"score_final_mock" double precision NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "grade_sim_presets_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "media_attachments" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"parent_module" text NOT NULL,
	"parent_entity_id" text NOT NULL,
	"object_key" text NOT NULL,
	"storage_backend" text NOT NULL,
	"original_file_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"width" integer,
	"height" integer,
	"sha256_hex" text,
	"micro_thumb_data_url" text,
	"status" text NOT NULL,
	"caption" text,
	"created_at" bigint NOT NULL,
	"verified_at" bigint,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "media_attachments_user_id_id_pk" PRIMARY KEY("user_id","id"),
	CONSTRAINT "media_attachments_object_key_unique" UNIQUE("object_key")
);
--> statement-breakpoint
CREATE TABLE "reading_links" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"title" text NOT NULL,
	"source" text NOT NULL,
	"url" text NOT NULL,
	"is_read" boolean DEFAULT false NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "reading_links_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "skill_tracks" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"title" text NOT NULL,
	"category" text NOT NULL,
	"done_units" integer DEFAULT 0 NOT NULL,
	"total_units" integer NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "skill_tracks_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "snippets" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"tech_tag" text NOT NULL,
	"title" text NOT NULL,
	"resolution" text NOT NULL,
	"code" text NOT NULL,
	"starred" boolean DEFAULT false NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "snippets_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "sync_change_ledger" (
	"user_id" text NOT NULL,
	"entity_table" text NOT NULL,
	"entity_id" text NOT NULL,
	"cursor" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"field_timestamps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "sync_change_ledger_user_id_entity_table_entity_id_pk" PRIMARY KEY("user_id","entity_table","entity_id")
);
--> statement-breakpoint
CREATE TABLE "sync_processed_ops" (
	"user_id" text NOT NULL,
	"op_id" text NOT NULL,
	"entity_table" text NOT NULL,
	"entity_id" text NOT NULL,
	"outcome" text NOT NULL,
	"server_cursor" bigint NOT NULL,
	"effective_updated_at" bigint,
	"processed_at" bigint NOT NULL,
	CONSTRAINT "sync_processed_ops_user_id_op_id_pk" PRIMARY KEY("user_id","op_id")
);
--> statement-breakpoint
CREATE TABLE "tenant_sync_heads" (
	"user_id" text PRIMARY KEY NOT NULL,
	"current_cursor" bigint DEFAULT 0 NOT NULL,
	"min_retained_cursor" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "time_blocks" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"date_key" text NOT NULL,
	"sort_order" integer NOT NULL,
	"start_time_hm" text NOT NULL,
	"duration_min" integer NOT NULL,
	"title" text NOT NULL,
	"category" text NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"note" text,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "time_blocks_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "tutoring_classes" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"student_name" text NOT NULL,
	"subject" text NOT NULL,
	"phone" text NOT NULL,
	"fee_per_session" bigint NOT NULL,
	"cycle_length" integer NOT NULL,
	"taught_in_cycle" integer DEFAULT 0 NOT NULL,
	"unpaid_amount" bigint DEFAULT 0 NOT NULL,
	"collected_by_month" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cycle_epoch" integer DEFAULT 0 NOT NULL,
	"payment_history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lesson_logs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"understanding" integer NOT NULL,
	"next_homework" text NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "tutoring_classes_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "tutoring_sessions" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"class_id" text NOT NULL,
	"date_key" text NOT NULL,
	"start_time_hm" text NOT NULL,
	"duration_min" integer NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"makeup_date_time_label" text,
	"rescheduled_from_date_key" text,
	"topic" text NOT NULL,
	"session_note" text NOT NULL,
	"updated_at" bigint NOT NULL,
	"deleted_at" bigint,
	CONSTRAINT "tutoring_sessions_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_vitals" ADD CONSTRAINT "daily_vitals_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deadlines" ADD CONSTRAINT "deadlines_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flashcards" ADD CONSTRAINT "flashcards_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "grade_sim_presets" ADD CONSTRAINT "grade_sim_presets_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_attachments" ADD CONSTRAINT "media_attachments_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reading_links" ADD CONSTRAINT "reading_links_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_tracks" ADD CONSTRAINT "skill_tracks_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snippets" ADD CONSTRAINT "snippets_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_change_ledger" ADD CONSTRAINT "sync_change_ledger_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_processed_ops" ADD CONSTRAINT "sync_processed_ops_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_sync_heads" ADD CONSTRAINT "tenant_sync_heads_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_blocks" ADD CONSTRAINT "time_blocks_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tutoring_classes" ADD CONSTRAINT "tutoring_classes_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tutoring_sessions" ADD CONSTRAINT "tutoring_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "passkey_user_id_idx" ON "passkey" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "session_expires_at_idx" ON "session" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "allowlist_seats_status_idx" ON "allowlist_seats" USING btree ("status");--> statement-breakpoint
CREATE INDEX "allowlist_seats_claimed_user_idx" ON "allowlist_seats" USING btree ("claimed_by_user_id");--> statement-breakpoint
CREATE INDEX "background_jobs_user_id_idx" ON "background_jobs" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "background_jobs_status_run_at_idx" ON "background_jobs" USING btree ("status","run_at_ms");--> statement-breakpoint
CREATE INDEX "background_jobs_status_locked_idx" ON "background_jobs" USING btree ("status","locked_until_ms");--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_id_idx" ON "push_subscriptions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_device_idx" ON "push_subscriptions" USING btree ("user_id","device_id");--> statement-breakpoint
CREATE INDEX "push_subscriptions_device_id_idx" ON "push_subscriptions" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "rate_limit_windows_reset_idx" ON "rate_limit_windows" USING btree ("reset_at_ms");--> statement-breakpoint
CREATE INDEX "courses_user_day_idx" ON "courses" USING btree ("user_id","day_of_week");--> statement-breakpoint
CREATE INDEX "courses_user_updated_idx" ON "courses" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_vitals_user_date_uidx" ON "daily_vitals" USING btree ("user_id","date_key");--> statement-breakpoint
CREATE INDEX "daily_vitals_user_updated_idx" ON "daily_vitals" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "deadlines_user_course_idx" ON "deadlines" USING btree ("user_id","course_id");--> statement-breakpoint
CREATE INDEX "deadlines_user_status_due_idx" ON "deadlines" USING btree ("user_id","status","due_date");--> statement-breakpoint
CREATE INDEX "deadlines_user_updated_idx" ON "deadlines" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "expenses_user_date_created_idx" ON "expenses" USING btree ("user_id","date_key","created_at");--> statement-breakpoint
CREATE INDEX "expenses_user_month_idx" ON "expenses" USING btree ("user_id","month_key");--> statement-breakpoint
CREATE INDEX "expenses_user_updated_idx" ON "expenses" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "flashcards_user_category_review_idx" ON "flashcards" USING btree ("user_id","category","next_review_at");--> statement-breakpoint
CREATE INDEX "flashcards_user_box_idx" ON "flashcards" USING btree ("user_id","review_box");--> statement-breakpoint
CREATE INDEX "flashcards_user_updated_idx" ON "flashcards" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "grade_sim_presets_user_course_idx" ON "grade_sim_presets" USING btree ("user_id","course_id");--> statement-breakpoint
CREATE INDEX "grade_sim_presets_user_updated_idx" ON "grade_sim_presets" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "media_attachments_user_parent_idx" ON "media_attachments" USING btree ("user_id","parent_module","parent_entity_id");--> statement-breakpoint
CREATE INDEX "media_attachments_user_status_idx" ON "media_attachments" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "media_attachments_user_updated_idx" ON "media_attachments" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "reading_links_user_updated_idx" ON "reading_links" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "skill_tracks_user_category_idx" ON "skill_tracks" USING btree ("user_id","category");--> statement-breakpoint
CREATE INDEX "skill_tracks_user_updated_idx" ON "skill_tracks" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "snippets_user_tag_updated_idx" ON "snippets" USING btree ("user_id","tech_tag","updated_at");--> statement-breakpoint
CREATE INDEX "snippets_user_updated_idx" ON "snippets" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sync_change_ledger_user_cursor_uidx" ON "sync_change_ledger" USING btree ("user_id","cursor");--> statement-breakpoint
CREATE INDEX "sync_processed_ops_user_processed_idx" ON "sync_processed_ops" USING btree ("user_id","processed_at");--> statement-breakpoint
CREATE INDEX "time_blocks_user_date_order_idx" ON "time_blocks" USING btree ("user_id","date_key","sort_order");--> statement-breakpoint
CREATE INDEX "time_blocks_user_updated_idx" ON "time_blocks" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "tutoring_classes_user_updated_idx" ON "tutoring_classes" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "tutoring_sessions_user_class_date_idx" ON "tutoring_sessions" USING btree ("user_id","class_id","date_key");--> statement-breakpoint
CREATE INDEX "tutoring_sessions_user_date_status_idx" ON "tutoring_sessions" USING btree ("user_id","date_key","status");--> statement-breakpoint
CREATE INDEX "tutoring_sessions_user_updated_idx" ON "tutoring_sessions" USING btree ("user_id","updated_at");