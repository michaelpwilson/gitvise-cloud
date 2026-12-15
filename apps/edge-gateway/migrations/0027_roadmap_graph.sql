CREATE TABLE `squad_graph_edges` (
	`workspace_id` text NOT NULL,
	`source_role` text NOT NULL,
	`target_role` text NOT NULL,
	`requires_human_gate` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`workspace_id`, `source_role`, `target_role`),
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "squad_graph_edges_not_self_check" CHECK(source_role <> target_role),
	CONSTRAINT "squad_graph_edges_roles_check" CHECK(source_role in ('marcus', 'priya', 'devon', 'elena', 'kenji') and target_role in ('marcus', 'priya', 'devon', 'elena', 'kenji'))
);
--> statement-breakpoint
ALTER TABLE `agent_schedules` ADD `graph_x` integer;--> statement-breakpoint
ALTER TABLE `agent_schedules` ADD `graph_y` integer;--> statement-breakpoint
ALTER TABLE `project_item_dependencies` ADD `requires_human_gate` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `project_items` ADD `graph_x` integer;--> statement-breakpoint
ALTER TABLE `project_items` ADD `graph_y` integer;