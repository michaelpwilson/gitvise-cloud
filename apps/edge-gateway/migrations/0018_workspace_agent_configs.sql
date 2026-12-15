-- Mirrors apps/api/drizzle-d1/0020_workspace_agent_configs.sql. Applied on the next gateway deploy.
CREATE TABLE `workspace_agent_configs` (
	`workspace_id` text NOT NULL,
	`member_id` text NOT NULL CHECK (`member_id` IN ('marcus', 'priya', 'devon', 'elena', 'kenji')),
	`enabled` integer DEFAULT true NOT NULL,
	`model_id` text NOT NULL CHECK (`model_id` IN ('@cf/zai-org/glm-4.7-flash', '@cf/qwen/qwen3-30b-a3b', '@cf/qwen/qwen2.5-coder-32b-instruct', '@cf/openai/gpt-oss-120b', '@cf/zai-org/glm-5.3-flash', '@cf/moonshot/kimi-k2.7-code', '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b')),
	`fallback_model_id` text CHECK (`fallback_model_id` IS NULL OR `fallback_model_id` IN ('@cf/zai-org/glm-4.7-flash', '@cf/qwen/qwen3-30b-a3b', '@cf/qwen/qwen2.5-coder-32b-instruct', '@cf/openai/gpt-oss-120b', '@cf/zai-org/glm-5.3-flash', '@cf/moonshot/kimi-k2.7-code', '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b')),
	`temperature` real NOT NULL CHECK (`temperature` >= 0 AND `temperature` <= 2),
	`max_tokens` integer DEFAULT 4096 NOT NULL CHECK (`max_tokens` BETWEEN 256 AND 32768),
	`max_repair_rounds` integer DEFAULT 2 NOT NULL CHECK (`max_repair_rounds` BETWEEN 0 AND 8),
	`arena_mode` integer DEFAULT false NOT NULL,
	`debate_verbosity` text DEFAULT 'conflicts_only' NOT NULL CHECK (`debate_verbosity` IN ('conflicts_only', 'proactive', 'muted')),
	`tone_style` text DEFAULT 'agile_team' NOT NULL CHECK (`tone_style` IN ('concise', 'agile_team', 'expressive')),
	`custom_instructions` text DEFAULT '' NOT NULL,
	`permissions_json` text DEFAULT '{}' NOT NULL,
	`daily_token_cap` integer,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`workspace_id`, `member_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
