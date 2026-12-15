-- Mirrors apps/api/drizzle-d1/0019_agent_squad_messages.sql. Applied on the next gateway deploy.
CREATE TABLE `agent_squad_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`issue_id` text,
	`from_member_id` text NOT NULL CHECK (`from_member_id` IN ('marcus', 'priya', 'devon', 'elena', 'kenji', 'user')),
	`to_member_id` text CHECK (`to_member_id` IS NULL OR `to_member_id` IN ('marcus', 'priya', 'devon', 'elena', 'kenji')),
	`sender_type` text NOT NULL CHECK (`sender_type` IN ('bot', 'user')),
	`ceremony_type` text NOT NULL CHECK (`ceremony_type` IN ('standup', 'kickoff', 'handoff', 'qa_rejection', 'review', 'approval', 'directive')),
	`body` text NOT NULL,
	`artifact_json` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `agent_squad_messages_workspace_created_idx` ON `agent_squad_messages` (`workspace_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `agent_squad_messages_run_idx` ON `agent_squad_messages` (`run_id`);
