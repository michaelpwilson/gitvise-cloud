-- Hand-written. Hosted previews: why a preview is not running, the approval a pull request from someone without
-- write access needs, the usage rows a live preview writes while it runs, and the places previews hold so a
-- repository or an account cannot run more than its share. Additive.
ALTER TABLE `pull_requests` ADD `preview_reason` text;
--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `preview_approved_head` text;
--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `preview_approved_by` text;
--> statement-breakpoint
ALTER TABLE `repository_previews` ADD `reason` text;
--> statement-breakpoint
CREATE TABLE `preview_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`target_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`payer_type` text NOT NULL,
	`payer_id` text NOT NULL,
	`container` text NOT NULL,
	`window_start` integer NOT NULL,
	`duration_ms` integer NOT NULL,
	`charge_micro` integer NOT NULL,
	`charged` integer DEFAULT false NOT NULL,
	`idempotency_key` text NOT NULL,
	`end_reason` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `preview_usage_idempotency_key_unique` ON `preview_usage` (`idempotency_key`);
--> statement-breakpoint
CREATE INDEX `preview_usage_payer_idx` ON `preview_usage` (`payer_type`,`payer_id`,`window_start`);
--> statement-breakpoint
CREATE TABLE `preview_slots` (
	`container` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`target_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`payer_key` text NOT NULL,
	`claimed_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `preview_slots_repo_idx` ON `preview_slots` (`repo_id`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `preview_slots_payer_idx` ON `preview_slots` (`payer_key`,`expires_at`);
