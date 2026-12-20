-- Hand-written. Which merge methods a repository allows, and the default one. Every repository keeps allowing all three.
ALTER TABLE `repositories` ADD `allow_merge_commit` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `repositories` ADD `allow_squash_merge` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `repositories` ADD `allow_rebase_merge` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `repositories` ADD `default_merge_method` text DEFAULT 'merge' NOT NULL;
