CREATE TABLE `credit_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`wallet_id` text NOT NULL,
	`org_id` text NOT NULL,
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`amount_micro` integer NOT NULL,
	`currency` text DEFAULT 'usd' NOT NULL,
	`provider_session_id` text,
	`payment_intent_id` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`refunded_micro` integer DEFAULT 0 NOT NULL,
	`dispute_status` text,
	`created_at` integer NOT NULL,
	`credited_at` integer,
	FOREIGN KEY (`wallet_id`) REFERENCES `wallets`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT `credit_orders_status_check` CHECK (`status` in ('pending', 'credited', 'mismatch')),
	CONSTRAINT `credit_orders_amount_positive` CHECK (`amount_micro` > 0 AND `refunded_micro` >= 0),
	CONSTRAINT `credit_orders_dispute_check` CHECK (`dispute_status` IS NULL OR `dispute_status` in ('open', 'won', 'lost'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `credit_orders_session_uidx` ON `credit_orders` (`provider_session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `credit_orders_payment_uidx` ON `credit_orders` (`payment_intent_id`);--> statement-breakpoint
CREATE INDEX `credit_orders_wallet_idx` ON `credit_orders` (`wallet_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `team_subscriptions` (
	`org_id` text PRIMARY KEY NOT NULL,
	`stripe_customer_id` text,
	`stripe_subscription_id` text NOT NULL,
	`status` text NOT NULL,
	`seats` integer NOT NULL,
	`current_period_end` integer,
	`cancel_at_period_end` integer DEFAULT 0 NOT NULL,
	`past_due_since` integer,
	`event_created` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `team_subscriptions_seats_positive` CHECK (`seats` >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_subscriptions_subscription_uidx` ON `team_subscriptions` (`stripe_subscription_id`);--> statement-breakpoint
CREATE TABLE `ci_usage` (
	`idempotency_key` text PRIMARY KEY NOT NULL,
	`wallet_id` text NOT NULL,
	`repo_id` text,
	`period_key` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`free_ms` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`wallet_id`) REFERENCES `wallets`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT `ci_usage_ms_check` CHECK (`duration_ms` >= 0 AND `free_ms` >= 0 AND `free_ms` <= `duration_ms`)
);
--> statement-breakpoint
CREATE INDEX `ci_usage_wallet_period_idx` ON `ci_usage` (`wallet_id`,`period_key`);--> statement-breakpoint
CREATE TABLE `storage_samples` (
	`wallet_id` text NOT NULL,
	`day` text NOT NULL,
	`bytes` integer NOT NULL,
	PRIMARY KEY(`wallet_id`, `day`),
	FOREIGN KEY (`wallet_id`) REFERENCES `wallets`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT `storage_samples_bytes_nonnegative` CHECK (`bytes` >= 0)
);
--> statement-breakpoint
CREATE TABLE `usage_notices` (
	`wallet_id` text NOT NULL,
	`kind` text NOT NULL,
	`scope_key` text DEFAULT '' NOT NULL,
	`period_key` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`wallet_id`, `kind`, `scope_key`, `period_key`),
	FOREIGN KEY (`wallet_id`) REFERENCES `wallets`(`id`) ON UPDATE no action ON DELETE cascade
);
