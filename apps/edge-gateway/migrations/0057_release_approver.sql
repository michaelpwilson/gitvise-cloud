-- Hand-written. Who published a release another person drafted, and when. Both columns are nullable.
ALTER TABLE `releases` ADD `approved_by` text REFERENCES `users`(`id`) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `releases` ADD `approved_at` integer;
