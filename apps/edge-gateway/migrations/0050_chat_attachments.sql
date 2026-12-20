-- Hand-written. Creates only chat_attachments, with its indexes.
CREATE TABLE `chat_attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`uploader_user_id` text NOT NULL,
	`message_id` text,
	`object_key` text NOT NULL,
	`name` text NOT NULL,
	`content_type` text NOT NULL,
	`byte_size` integer NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`chat_id`) REFERENCES `chat_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`uploader_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `chat_attachments_chat_message_idx` ON `chat_attachments` (`chat_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `chat_attachments_uploader_idx` ON `chat_attachments` (`uploader_user_id`,`chat_id`);
