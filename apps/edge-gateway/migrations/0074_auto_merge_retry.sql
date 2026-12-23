ALTER TABLE `pull_request_auto_merges` ADD `retry_since` integer;--> statement-breakpoint
ALTER TABLE `pull_request_auto_merges` ADD `retried_at` integer;--> statement-breakpoint
ALTER TABLE `pull_request_auto_merges` ADD `retry_at` integer;--> statement-breakpoint
ALTER TABLE `pull_request_auto_merges` ADD `retry_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `pull_request_auto_merges_retry_at` ON `pull_request_auto_merges` (`retry_at`);
