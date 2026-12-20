-- Hand-written. Records who marked a discussion reply as the answer, and when. Both columns are nullable.
ALTER TABLE `discussion_replies` ADD `answer_marked_by` text REFERENCES `users`(`id`) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `discussion_replies` ADD `answer_marked_at` integer;
