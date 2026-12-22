-- Hand-written. One row per wiki generation job: how far it got and how it ended. The worker writes it and the wiki
-- status reads it, because the hosted queue keeps no job state the API can read. Additive.
CREATE TABLE `wiki_generation_runs` (
	`job_id` text PRIMARY KEY NOT NULL,
	`repository_id` text NOT NULL,
	`batch_id` text NOT NULL,
	`commit_hash` text NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`file_count` integer DEFAULT 0 NOT NULL,
	`completed` integer DEFAULT 0 NOT NULL,
	`written` integer DEFAULT 0 NOT NULL,
	`current_file` text,
	`reason` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT `wiki_generation_runs_state_check` CHECK (`state` in ('queued', 'active', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `wiki_generation_runs_repository_idx` ON `wiki_generation_runs` (`repository_id`,`updated_at`);
