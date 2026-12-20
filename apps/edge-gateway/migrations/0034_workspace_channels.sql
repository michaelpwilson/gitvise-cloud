-- Channel hub columns. The journal applies this file once. Indexes use IF NOT EXISTS so a retried statement is a no-op.
-- SQLite cannot add a column with IF NOT EXISTS, so the column adds are the one-shot half of this migration.
ALTER TABLE `chat_sessions` ADD `channel_kind` text;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `slug` text;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `topic` text;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `is_default` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `is_pinned` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `dm_agent_role` text;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `unread_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD `last_message_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `chat_sessions_workspace_slug_idx` ON `chat_sessions` (`workspace_id`, `slug`);--> statement-breakpoint
ALTER TABLE `agent_squad_messages` ADD `chat_id` text REFERENCES `chat_sessions`(`id`) ON DELETE cascade;--> statement-breakpoint
ALTER TABLE `agent_squad_messages` ADD `block_type` text;--> statement-breakpoint
ALTER TABLE `agent_squad_messages` ADD `agent_role` text;--> statement-breakpoint
ALTER TABLE `agent_squad_messages` ADD `reply_to_agent_role` text;--> statement-breakpoint
ALTER TABLE `agent_squad_messages` ADD `duration_ms` integer;--> statement-breakpoint
ALTER TABLE `agent_squad_messages` ADD `metadata_json` text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_squad_messages_chat_idx` ON `agent_squad_messages` (`chat_id`);
