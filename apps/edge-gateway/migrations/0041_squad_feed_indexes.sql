-- The Bots screen reads ceremony lines only (no chat), and counts approvals and QA rejections per workspace.
-- Without these it scanned the workspace's chat rows on every poll.
CREATE INDEX IF NOT EXISTS `chat_messages_squad_feed_idx` ON `chat_messages` (`workspace_id`, `created_at`) WHERE chat_id is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `chat_messages_ceremony_idx` ON `chat_messages` (`workspace_id`, `ceremony_type`);
