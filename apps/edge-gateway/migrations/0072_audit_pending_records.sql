-- Audit records written with the change they record and swept into the signed trail, and who added an issue to an open run.
CREATE TABLE `audit_pending_records` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`kind` text NOT NULL,
	`source_id` text NOT NULL,
	`data` text NOT NULL,
	`waiting` integer DEFAULT false NOT NULL,
	`occurred_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`attempted_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `audit_pending_records_kind_source_unique` ON `audit_pending_records` (`kind`,`source_id`);--> statement-breakpoint
CREATE INDEX `audit_pending_records_waiting_attempted_idx` ON `audit_pending_records` (`waiting`,`attempted_at`);--> statement-breakpoint
ALTER TABLE `project_autopilot_items` ADD `added_by_user_id` text REFERENCES users(id) ON DELETE set null;
