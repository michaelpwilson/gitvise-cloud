-- Hand-written. Reactions on pull request review comments and on discussion replies, mirroring issue comment reactions. Additive.
CREATE TABLE `pull_request_comment_reactions` (
	`comment_id` text NOT NULL,
	`user_id` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`comment_id`, `user_id`, `content`),
	FOREIGN KEY (`comment_id`) REFERENCES `pull_request_comments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pull_request_comment_reactions_comment_id_idx` ON `pull_request_comment_reactions` (`comment_id`);
--> statement-breakpoint
CREATE TABLE `discussion_reply_reactions` (
	`reply_id` text NOT NULL,
	`user_id` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`reply_id`, `user_id`, `content`),
	FOREIGN KEY (`reply_id`) REFERENCES `discussion_replies`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `discussion_reply_reactions_reply_id_idx` ON `discussion_reply_reactions` (`reply_id`);
