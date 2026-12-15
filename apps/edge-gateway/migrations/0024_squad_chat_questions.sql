ALTER TABLE `chat_sessions` ADD `project_id` text REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE set null;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `issue_id` text REFERENCES `issues`(`id`) ON UPDATE no action ON DELETE set null;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `swarm_run_id` text;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `pending_question_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `chat_sessions_swarm_run_idx` ON `chat_sessions` (`swarm_run_id`);--> statement-breakpoint
ALTER TABLE `agent_squad_messages` ADD `message_type` text DEFAULT 'text' NOT NULL CHECK (message_type in ('text', 'question', 'status', 'decision'));--> statement-breakpoint
ALTER TABLE `agent_squad_messages` ADD `question_meta_json` text;
