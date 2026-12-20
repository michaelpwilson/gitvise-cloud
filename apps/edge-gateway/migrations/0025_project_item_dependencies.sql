-- The roadmap dependency table. 0027 alters it, but no earlier migration created it, so a fresh database failed there.
-- Definition copied from apps/api/drizzle-d1/0008_draft_release_build.sql in the gitvise repo. IF NOT EXISTS keeps this a
-- no-op on any database that already has the table.
CREATE TABLE IF NOT EXISTS `project_item_dependencies` (
	`item_id` text NOT NULL,
	`blocked_by_item_id` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`item_id`, `blocked_by_item_id`),
	FOREIGN KEY (`item_id`) REFERENCES `project_items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`blocked_by_item_id`) REFERENCES `project_items`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "project_item_dependencies_not_self_check" CHECK(item_id <> blocked_by_item_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `project_item_dependencies_blocked_by_idx` ON `project_item_dependencies` (`blocked_by_item_id`);
