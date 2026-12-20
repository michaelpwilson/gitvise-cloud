-- Hand-written. Stores the body and the answer time of each webhook delivery so a delivery can be sent again and
-- the deliveries table can show time taken (both nullable), and adds the table of MCP tool calls.
ALTER TABLE `webhook_deliveries` ADD `payload` text;--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `duration_ms` integer;--> statement-breakpoint
CREATE TABLE `mcp_tool_calls` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL REFERENCES `organizations`(`id`) ON DELETE CASCADE,
	`server_slug` text,
	`tool_name` text NOT NULL,
	`actor_role` text NOT NULL,
	`outcome` text NOT NULL,
	`duration_ms` integer,
	`arguments_summary` text DEFAULT '' NOT NULL,
	`findings_count` integer DEFAULT 0 NOT NULL,
	`audit_source_id` text NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_tool_calls_audit_source_unique` ON `mcp_tool_calls` (`audit_source_id`);--> statement-breakpoint
CREATE INDEX `mcp_tool_calls_org_created_idx` ON `mcp_tool_calls` (`org_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `mcp_tool_calls_org_server_created_idx` ON `mcp_tool_calls` (`org_id`,`server_slug`,`created_at`);
