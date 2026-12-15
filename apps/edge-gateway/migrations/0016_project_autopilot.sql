-- Autonomous project backlog runs. The same statement as apps/api/drizzle-d1/0018_project_autopilot.sql.
CREATE TABLE `project_autopilot_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`triggered_by_user_id` text NOT NULL,
	`status` text DEFAULT 'running' NOT NULL CHECK (`status` IN ('running', 'paused', 'completed', 'stopped')),
	`stop_on_failure` integer DEFAULT false NOT NULL,
	`total_issues` integer DEFAULT 0 NOT NULL,
	`completed_issues` integer DEFAULT 0 NOT NULL,
	`failed_issues` integer DEFAULT 0 NOT NULL,
	`tokens_used` integer DEFAULT 0 NOT NULL,
	`active_issue_id` text,
	`active_step_label` text,
	`recent_log` text DEFAULT '' NOT NULL,
	`started_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`triggered_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`active_issue_id`) REFERENCES `project_items`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `project_autopilot_runs_project_started_idx` ON `project_autopilot_runs` (`project_id`,`started_at`);
--> statement-breakpoint
CREATE TABLE `project_autopilot_items` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`project_item_id` text NOT NULL,
	`issue_id` text,
	`position` integer NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL CHECK (`status` IN ('queued', 'in_progress', 'done', 'needs_human_review')),
	`title` text NOT NULL,
	`priority` text,
	`failure_summary` text,
	`pull_request_url` text,
	`tokens_used` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `project_autopilot_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_item_id`) REFERENCES `project_items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `project_autopilot_items_run_position_idx` ON `project_autopilot_items` (`run_id`,`position`);
