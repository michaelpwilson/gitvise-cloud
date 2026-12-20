-- Hand-written. Adds staged rollouts of a release: the rollout, its stages, and the audit events of each change. Additive.
CREATE TABLE `release_rollouts` (
	`id` text PRIMARY KEY NOT NULL,
	`release_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`current_stage` integer,
	`pause_reason` text,
	`created_by` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`release_id`) REFERENCES `releases`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT `release_rollouts_status_check` CHECK (`status` in ('pending', 'running', 'paused', 'rolled_back', 'complete'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `release_rollouts_release_unique` ON `release_rollouts` (`release_id`);
--> statement-breakpoint
CREATE INDEX `release_rollouts_repo_idx` ON `release_rollouts` (`repo_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `release_rollout_stages` (
	`id` text PRIMARY KEY NOT NULL,
	`rollout_id` text NOT NULL,
	`position` integer NOT NULL,
	`percent` integer NOT NULL,
	`hold_minutes` integer DEFAULT 0 NOT NULL,
	`started_at` integer,
	`completed_at` integer,
	FOREIGN KEY (`rollout_id`) REFERENCES `release_rollouts`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT `release_rollout_stages_position_unique` UNIQUE (`rollout_id`,`position`),
	CONSTRAINT `release_rollout_stages_percent_check` CHECK (`percent` between 1 and 100),
	CONSTRAINT `release_rollout_stages_hold_check` CHECK (`hold_minutes` between 0 and 10080)
);
--> statement-breakpoint
CREATE TABLE `release_rollout_events` (
	`id` text PRIMARY KEY NOT NULL,
	`rollout_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`action` text NOT NULL,
	`from_status` text,
	`to_status` text NOT NULL,
	`stage_position` integer,
	`reason` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`rollout_id`) REFERENCES `release_rollouts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `release_rollout_events_rollout_idx` ON `release_rollout_events` (`rollout_id`,`created_at`);
