-- Hand-written. Creates only onboarding_journeys. The generated diff rebuilt unrelated tables, so it is not used.
CREATE TABLE `onboarding_journeys` (
	`user_id` text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	`workspace_id` text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
	`status` text DEFAULT 'in_progress' NOT NULL,
	`repository_id` text,
	`project_id` text,
	`sprint_id` text,
	`run_id` text,
	`workspace_confirmed` integer DEFAULT false NOT NULL,
	`squad_confirmed` integer DEFAULT false NOT NULL,
	`goal` text DEFAULT '' NOT NULL,
	`backlog_draft` text,
	`tour` text DEFAULT '[]' NOT NULL,
	`tour_dismissed` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`completed_at` integer,
	PRIMARY KEY(`user_id`, `workspace_id`)
);
