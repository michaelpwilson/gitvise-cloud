-- Hand-written. Adds single-use, hashed, expiring account recovery tokens.
CREATE TABLE `account_recovery_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_recovery_tokens_hash_unique` ON `account_recovery_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `account_recovery_tokens_user_idx` ON `account_recovery_tokens` (`user_id`,`created_at`);
