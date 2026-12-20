-- Hand-written. Branch protection rules per repository, and reactions on releases. Additive.
CREATE TABLE `branch_protection_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL REFERENCES `repositories`(`id`) ON DELETE cascade,
	`pattern` text NOT NULL,
	`require_pull_request` integer DEFAULT true NOT NULL,
	`required_approvals` integer DEFAULT 0 NOT NULL,
	`block_force_push` integer DEFAULT true NOT NULL,
	`block_deletion` integer DEFAULT true NOT NULL,
	`required_checks` text DEFAULT '[]' NOT NULL,
	`created_by` text REFERENCES `users`(`id`) ON DELETE set null,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX `branch_protection_rules_repo_pattern_uidx` ON `branch_protection_rules` (`repository_id`,`pattern`);--> statement-breakpoint
CREATE INDEX `branch_protection_rules_repo_idx` ON `branch_protection_rules` (`repository_id`);--> statement-breakpoint
CREATE TABLE `release_reactions` (
	`release_id` text NOT NULL REFERENCES `releases`(`id`) ON DELETE cascade,
	`user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE cascade,
	`content` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`release_id`, `user_id`, `content`)
);--> statement-breakpoint
CREATE INDEX `release_reactions_release_id_idx` ON `release_reactions` (`release_id`);
