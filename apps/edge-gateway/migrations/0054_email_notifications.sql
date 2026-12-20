-- Hand-written. Adds per-event email switches and the email delivery log.
CREATE TABLE `email_event_preferences` (
	`user_id` text NOT NULL,
	`event` text NOT NULL,
	`enabled` integer NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`user_id`, `event`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `email_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`event` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`unsubscribe_hash` text NOT NULL,
	`sent_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `email_deliveries_dedupe_unique` ON `email_deliveries` (`user_id`,`dedupe_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `email_deliveries_unsubscribe_unique` ON `email_deliveries` (`unsubscribe_hash`);--> statement-breakpoint
CREATE INDEX `email_deliveries_user_sent_idx` ON `email_deliveries` (`user_id`,`sent_at`);
