-- Hand-written. Adds standing approvals and who allowed a terminal command. Additive: nothing existing changes.
CREATE TABLE `standing_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL,
	`tool_kind` text NOT NULL,
	`scope_hash` text NOT NULL,
	`scope_label` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`expires_at` integer,
	`revoked_at` integer,
	`revoked_by` text,
	`last_used_at` integer,
	`used_count` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`revoked_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `standing_approvals_match_idx` ON `standing_approvals` (`repository_id`,`tool_kind`,`scope_hash`);
--> statement-breakpoint
CREATE INDEX `standing_approvals_repo_idx` ON `standing_approvals` (`repository_id`,`created_at`);
--> statement-breakpoint
ALTER TABLE `terminal_executions` ADD `approved_by` text;
