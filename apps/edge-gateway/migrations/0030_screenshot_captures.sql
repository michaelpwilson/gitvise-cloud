CREATE TABLE `screenshot_captures` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`workspace_id` text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
	`repo_id` text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
	`pr_id` text,
	`issue_id` text,
	`chat_id` text,
	`branch` text NOT NULL,
	`route_path` text NOT NULL,
	`viewport` text NOT NULL,
	`theme` text NOT NULL,
	`r2_key` text NOT NULL,
	`baseline_r2_key` text,
	`diff_r2_key` text,
	`diff_percent` real,
	`size_mismatch` integer DEFAULT false NOT NULL,
	`console_errors_json` text NOT NULL,
	`telemetry_json` text,
	`vision_audit_json` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	CONSTRAINT "screenshot_captures_viewport_check" CHECK(viewport in ('desktop', 'tablet', 'mobile')),
	CONSTRAINT "screenshot_captures_theme_check" CHECK(theme in ('dark', 'light')),
	CONSTRAINT "screenshot_captures_diff_percent_check" CHECK(diff_percent is null or (diff_percent >= 0 and diff_percent <= 100))
);
--> statement-breakpoint
CREATE INDEX `screenshot_captures_request_idx` ON `screenshot_captures` (`request_id`);
--> statement-breakpoint
CREATE INDEX `screenshot_captures_workspace_created_idx` ON `screenshot_captures` (`workspace_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `screenshot_captures_baseline_idx` ON `screenshot_captures` (`repo_id`,`route_path`,`viewport`,`theme`,`branch`);
