-- A sprint is a table of its own, so a typo in a name cannot split one, and the database refuses a second active sprint.
CREATE TABLE `sprints` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`number` integer NOT NULL,
	`goal` text DEFAULT '' NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`capacity_points` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'planned' NOT NULL,
	`committed_points` integer DEFAULT 0 NOT NULL,
	`completed_points` integer DEFAULT 0 NOT NULL,
	`proposed_by` text DEFAULT 'user' NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`started_at` integer,
	`closed_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "sprints_state_check" CHECK(state in ('planned', 'active', 'closed')),
	CONSTRAINT "sprints_proposed_by_check" CHECK(proposed_by in ('marcus', 'user')),
	CONSTRAINT "sprints_dates_check" CHECK(ends_at > starts_at),
	CONSTRAINT "sprints_capacity_check" CHECK(capacity_points >= 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX `sprints_project_number_unique` ON `sprints` (`project_id`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `sprints_one_active_idx` ON `sprints` (`project_id`) WHERE "sprints"."state" = 'active';--> statement-breakpoint
ALTER TABLE `project_items` ADD `points` integer CONSTRAINT "project_items_points_check" CHECK (points is null or points between 0 and 100);--> statement-breakpoint
ALTER TABLE `project_items` ADD `sprint_id` text REFERENCES `sprints`(`id`) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `project_items_sprint_idx` ON `project_items` (`sprint_id`);--> statement-breakpoint
-- Backfill: each distinct iteration name on a board becomes a sprint, numbered by when it first appeared. A name whose
-- cards all sit in the board's last lane is closed; any other is planned. Nothing is started for anyone.
INSERT INTO `sprints` (`id`, `project_id`, `number`, `goal`, `starts_at`, `ends_at`, `capacity_points`, `state`, `committed_points`, `completed_points`, `proposed_by`, `started_at`, `closed_at`)
SELECT lower(hex(randomblob(16))), g.project_id,
	row_number() OVER (PARTITION BY g.project_id ORDER BY g.first_at, g.iteration),
	g.iteration, g.first_at, max(g.last_at, g.first_at + 1000), g.pts,
	CASE WHEN g.all_done = 1 THEN 'closed' ELSE 'planned' END,
	CASE WHEN g.all_done = 1 THEN g.pts ELSE 0 END,
	CASE WHEN g.all_done = 1 THEN g.pts ELSE 0 END,
	'user',
	CASE WHEN g.all_done = 1 THEN g.first_at ELSE NULL END,
	CASE WHEN g.all_done = 1 THEN max(g.last_at, g.first_at + 1000) ELSE NULL END
FROM (
	SELECT i.project_id AS project_id, i.iteration AS iteration,
		min(i.created_at) AS first_at, max(i.updated_at) AS last_at,
		0 AS pts,
		min(CASE WHEN c.position = (SELECT max(position) FROM project_columns WHERE project_id = i.project_id) THEN 1 ELSE 0 END) AS all_done
	FROM project_items i JOIN project_columns c ON c.id = i.column_id
	WHERE i.iteration IS NOT NULL
	GROUP BY i.project_id, i.iteration
) g;--> statement-breakpoint
UPDATE `project_items` SET `sprint_id` = (
	SELECT s.id FROM sprints s WHERE s.project_id = project_items.project_id AND s.goal = project_items.iteration
) WHERE `iteration` IS NOT NULL;
