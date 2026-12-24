-- Account and organization deletion, and the record of what refers to each stored file. Additive only: an older app
-- and gateway keep working on this schema.
ALTER TABLE `users` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `organizations` ADD `deleted_at` integer;--> statement-breakpoint
CREATE TABLE `deletion_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`subject_type` text NOT NULL,
	`subject_id` text NOT NULL,
	`requested_by` text NOT NULL,
	`step` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`forfeited_micro` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`finished_at` integer,
	CONSTRAINT "deletion_jobs_subject_type_check" CHECK("subject_type" in ('user', 'organization'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deletion_jobs_subject_unique` ON `deletion_jobs` (`subject_type`,`subject_id`);--> statement-breakpoint
CREATE INDEX `deletion_jobs_unfinished_idx` ON `deletion_jobs` (`finished_at`,`updated_at`);--> statement-breakpoint
CREATE TABLE `stored_objects` (
	`ref_key` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`sha256` text NOT NULL,
	`repo_id` text,
	`workspace_id` text,
	`user_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `stored_objects_object_idx` ON `stored_objects` (`sha256`,`kind`);--> statement-breakpoint
CREATE INDEX `stored_objects_repo_idx` ON `stored_objects` (`repo_id`);--> statement-breakpoint
CREATE INDEX `stored_objects_workspace_idx` ON `stored_objects` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `stored_objects_user_idx` ON `stored_objects` (`user_id`);--> statement-breakpoint
CREATE TABLE `blob_deletes` (
	`kind` text NOT NULL,
	`sha256` text NOT NULL,
	`not_before` integer NOT NULL,
	PRIMARY KEY(`kind`, `sha256`)
);
--> statement-breakpoint
CREATE INDEX `blob_deletes_not_before_idx` ON `blob_deletes` (`not_before`);--> statement-breakpoint
CREATE TABLE `storage_backfill` (
	`kind` text PRIMARY KEY NOT NULL,
	`finished_at` integer,
	`gaps` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `blocked_usernames` (
	`username_hash` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
);
