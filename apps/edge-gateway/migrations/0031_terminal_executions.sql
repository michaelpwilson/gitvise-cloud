CREATE TABLE `terminal_executions` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
	`repo_id` text NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
	`sandbox_session_id` text NOT NULL,
	`chat_id` text,
	`swarm_run_id` text,
	`agent_role` text NOT NULL,
	`command` text NOT NULL,
	`cwd` text NOT NULL,
	`cwd_after` text,
	`risk_level` text NOT NULL,
	`policy_rule` text NOT NULL,
	`status` text NOT NULL,
	`exit_code` integer,
	`duration_ms` integer,
	`is_background` integer DEFAULT false NOT NULL,
	`detected_port` integer,
	`output_tail` text DEFAULT '' NOT NULL,
	`signal_requested` text,
	`approved_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	`completed_at` integer,
	CONSTRAINT "terminal_executions_status_check" CHECK(status in ('awaiting_approval', 'running', 'completed', 'failed', 'killed', 'background')),
	CONSTRAINT "terminal_executions_risk_check" CHECK(risk_level in ('safe', 'elevated', 'blocked')),
	CONSTRAINT "terminal_executions_signal_check" CHECK(signal_requested is null or signal_requested in ('SIGINT', 'SIGKILL')),
	CONSTRAINT "terminal_executions_port_check" CHECK(detected_port is null or (detected_port >= 1 and detected_port <= 65535))
);
--> statement-breakpoint
CREATE INDEX `terminal_executions_session_created_idx` ON `terminal_executions` (`workspace_id`,`sandbox_session_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `terminal_executions_status_idx` ON `terminal_executions` (`workspace_id`,`status`);
--> statement-breakpoint
CREATE INDEX `terminal_executions_chat_idx` ON `terminal_executions` (`chat_id`);
