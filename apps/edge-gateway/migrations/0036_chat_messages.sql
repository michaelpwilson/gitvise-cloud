-- One room log. SQLite cannot widen a CHECK in place, so the rows move to `chat_messages`.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `chat_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`issue_id` text,
	`from_member_id` text NOT NULL CHECK (length(`from_member_id`) between 1 and 80),
	`to_member_id` text CHECK (`to_member_id` IS NULL OR `to_member_id` IN ('marcus', 'priya', 'devon', 'elena', 'kenji')),
	`sender_type` text NOT NULL CHECK (`sender_type` IN ('user', 'assistant', 'bot', 'system')),
	`ceremony_type` text NOT NULL CHECK (`ceremony_type` IN ('standup', 'kickoff', 'handoff', 'qa_rejection', 'review', 'approval', 'directive')),
	`body` text NOT NULL,
	`artifact_json` text,
	`message_type` text DEFAULT 'text' NOT NULL CHECK (`message_type` in ('text', 'question', 'status', 'decision')),
	`question_meta_json` text,
	`chat_id` text REFERENCES `chat_sessions`(`id`) ON DELETE cascade,
	`block_type` text CHECK (`block_type` is null or `block_type` in ('user_message', 'thinking_paragraph', 'tool_action', 'agent_message', 'human_review')),
	`agent_role` text,
	`reply_to_agent_role` text,
	`duration_ms` integer,
	`metadata_json` text,
	`author_id` text,
	`author_name` text,
	`author_avatar` text,
	`author_role` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON DELETE cascade,
	FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE set null
);--> statement-breakpoint
INSERT INTO `chat_messages` (
	`id`, `workspace_id`, `run_id`, `issue_id`, `from_member_id`, `to_member_id`, `sender_type`, `ceremony_type`, `body`, `artifact_json`,
	`message_type`, `question_meta_json`, `chat_id`, `block_type`, `agent_role`, `reply_to_agent_role`, `duration_ms`, `metadata_json`, `created_at`
)
SELECT
	`id`, `workspace_id`, `run_id`, `issue_id`, `from_member_id`, `to_member_id`, `sender_type`, `ceremony_type`, `body`, `artifact_json`,
	`message_type`, `question_meta_json`, `chat_id`, `block_type`, `agent_role`, `reply_to_agent_role`, `duration_ms`, `metadata_json`, `created_at`
FROM `agent_squad_messages`;--> statement-breakpoint
DROP TABLE `agent_squad_messages`;--> statement-breakpoint
CREATE INDEX `chat_messages_workspace_created_idx` ON `chat_messages` (`workspace_id`, `created_at`);--> statement-breakpoint
CREATE INDEX `chat_messages_run_idx` ON `chat_messages` (`run_id`);--> statement-breakpoint
CREATE INDEX `chat_messages_chat_idx` ON `chat_messages` (`chat_id`);--> statement-breakpoint
PRAGMA foreign_keys=ON;
