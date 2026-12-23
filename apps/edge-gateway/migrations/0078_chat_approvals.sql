-- A chat action waiting for its person, and what became of it. It outlives the process that asked, for seven days.
CREATE TABLE `chat_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`chat_id` text,
	`call` text,
	`card` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`next_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`expires_at` integer NOT NULL,
	`decided_at` integer,
	`started_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chat_approvals_status_check" CHECK("status" IN ('pending', 'approved', 'declined'))
);
--> statement-breakpoint
CREATE INDEX `chat_approvals_user_idx` ON `chat_approvals` (`user_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `chat_approvals_chat_idx` ON `chat_approvals` (`chat_id`);
--> statement-breakpoint
CREATE INDEX `chat_approvals_expiry_idx` ON `chat_approvals` (`expires_at`);
