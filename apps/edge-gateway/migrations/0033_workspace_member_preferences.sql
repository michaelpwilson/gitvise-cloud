-- Hand-written. Creates only workspace_member_preferences. The generated diff rebuilt unrelated tables, so it is not used.
CREATE TABLE `workspace_member_preferences` (
	`workspace_id` text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
	`user_id` text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	`dismissed_onboarding_pr_card` integer DEFAULT false NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`workspace_id`, `user_id`)
);
