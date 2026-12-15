-- Forge chats for a workspace. The same statement as apps/api/drizzle-d1/0017_chat_sessions.sql.
-- `visibility` is private to the creator or shared with the workspace. `status` is the latest Swarm state.
CREATE TABLE `chat_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`created_by_user_id` text NOT NULL,
	`repo_id` text,
	`visibility` text DEFAULT 'private' NOT NULL CHECK (`visibility` IN ('private', 'workspace')),
	`title` text NOT NULL,
	`status` text DEFAULT 'idle' NOT NULL CHECK (`status` IN ('idle', 'running', 'awaiting_approval', 'canceled', 'failed')),
	`message_count` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repositories`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `chat_sessions_workspace_updated_idx` ON `chat_sessions` (`workspace_id`,`updated_at`);
--> statement-breakpoint
CREATE INDEX `chat_sessions_workspace_creator_idx` ON `chat_sessions` (`workspace_id`,`created_by_user_id`);
