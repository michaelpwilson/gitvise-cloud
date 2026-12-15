-- Roadmap timetable (D1). Written by hand. The generated diff rebuilds project_items (DROP TABLE, then rename), and with
-- foreign keys enforced, dropping a parent table cascades into its children. So the columns are added in place, with
-- their checks inline (SQLite allows CHECK on ADD COLUMN). D1 records each applied file, so it runs once.
ALTER TABLE `project_items` ADD COLUMN `assigned_agent_role` text CHECK (assigned_agent_role is null or assigned_agent_role in ('marcus', 'priya', 'devon', 'elena', 'kenji'));--> statement-breakpoint
ALTER TABLE `project_items` ADD COLUMN `scheduled_start_at` integer;--> statement-breakpoint
ALTER TABLE `project_items` ADD COLUMN `estimated_duration_mins` integer CHECK (estimated_duration_mins is null or estimated_duration_mins between 1 and 10080);--> statement-breakpoint
ALTER TABLE `project_items` ADD COLUMN `connectability_mode` text DEFAULT 'auto_chain' NOT NULL CHECK (connectability_mode in ('auto_chain', 'human_gate', 'scheduled_window'));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `agent_schedules` (
	`workspace_id` text NOT NULL,
	`agent_role` text NOT NULL,
	`availability_status` text DEFAULT 'active' NOT NULL,
	`active_issue_id` text,
	`active_project_id` text,
	`connected_capabilities_json` text DEFAULT '[]' NOT NULL,
	`schedule_window` text DEFAULT 'continuous' NOT NULL,
	`max_concurrent_tasks` integer DEFAULT 1 NOT NULL,
	`next_available_at` integer,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`workspace_id`, `agent_role`),
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`active_issue_id`) REFERENCES `project_items`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`active_project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "agent_schedules_agent_role_check" CHECK(agent_role in ('marcus', 'priya', 'devon', 'elena', 'kenji')),
	CONSTRAINT "agent_schedules_availability_check" CHECK(availability_status in ('active', 'queued', 'awaiting_human', 'paused')),
	CONSTRAINT "agent_schedules_window_check" CHECK(schedule_window in ('continuous', 'scheduled', 'manual')),
	CONSTRAINT "agent_schedules_max_concurrent_check" CHECK(max_concurrent_tasks between 1 and 8)
);
