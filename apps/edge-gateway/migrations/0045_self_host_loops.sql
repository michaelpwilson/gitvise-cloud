-- Hand-written. Creates only self_host_loops.
CREATE TABLE `self_host_loops` (
	`repository_id` text PRIMARY KEY NOT NULL,
	`status` text DEFAULT 'paused' NOT NULL,
	`paused_by` text,
	`stop_reason` text,
	`note` text,
	`sprint_id` text,
	`run_id` text,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`sprints_today` integer DEFAULT 0 NOT NULL,
	`day` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL
);
