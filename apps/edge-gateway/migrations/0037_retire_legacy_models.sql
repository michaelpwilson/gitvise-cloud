-- Retires the Workers AI models Cloudflare removed on November 20, 2026, and the legacy models the catalog no longer
-- carries. D1 cannot alter a CHECK constraint, so the table is rebuilt. A stored row that names a model outside the new
-- list is moved to a listed model as it is copied, so the new constraints never reject existing data.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_workspace_agent_configs` (
	`workspace_id` text NOT NULL,
	`member_id` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`model_id` text NOT NULL,
	`fallback_model_id` text,
	`temperature` real NOT NULL,
	`max_tokens` integer DEFAULT 4096 NOT NULL,
	`max_repair_rounds` integer DEFAULT 2 NOT NULL,
	`arena_mode` integer DEFAULT false NOT NULL,
	`debate_verbosity` text DEFAULT 'conflicts_only' NOT NULL,
	`tone_style` text DEFAULT 'agile_team' NOT NULL,
	`custom_instructions` text DEFAULT '' NOT NULL,
	`permissions_json` text DEFAULT '{}' NOT NULL,
	`daily_token_cap` integer,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5) * 86400000 as integer)) NOT NULL,
	PRIMARY KEY(`workspace_id`, `member_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "workspace_agent_configs_member_check" CHECK(member_id in ('marcus', 'priya', 'devon', 'elena', 'kenji')),
	CONSTRAINT "workspace_agent_configs_model_check" CHECK(model_id in ('@cf/ibm-granite/granite-4.0-h-micro', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash', '@cf/openai/gpt-oss-120b', '@cf/deepseek-ai/deepseek-v4.1-flash-1214', '@cf/zai-org/glm-5.3', '@cf/nvidia/nemotron-3-120b-a12b', 'byok:provider')),
	CONSTRAINT "workspace_agent_configs_fallback_check" CHECK(fallback_model_id is null or fallback_model_id in ('@cf/ibm-granite/granite-4.0-h-micro', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash', '@cf/openai/gpt-oss-120b', '@cf/deepseek-ai/deepseek-v4.1-flash-1214', '@cf/zai-org/glm-5.3', '@cf/nvidia/nemotron-3-120b-a12b', 'byok:provider')),
	CONSTRAINT "workspace_agent_configs_temperature_check" CHECK(temperature >= 0 and temperature <= 2),
	CONSTRAINT "workspace_agent_configs_max_tokens_check" CHECK(max_tokens between 256 and 32768),
	CONSTRAINT "workspace_agent_configs_repair_rounds_check" CHECK(max_repair_rounds between 0 and 8),
	CONSTRAINT "workspace_agent_configs_debate_check" CHECK(debate_verbosity in ('conflicts_only', 'proactive', 'muted')),
	CONSTRAINT "workspace_agent_configs_tone_check" CHECK(tone_style in ('concise', 'agile_team', 'expressive'))
);
--> statement-breakpoint
INSERT INTO `__new_workspace_agent_configs`("workspace_id", "member_id", "enabled", "model_id", "fallback_model_id", "temperature", "max_tokens", "max_repair_rounds", "arena_mode", "debate_verbosity", "tone_style", "custom_instructions", "permissions_json", "daily_token_cap", "updated_at") SELECT "workspace_id", "member_id", "enabled",
  CASE WHEN "model_id" IN ('@cf/ibm-granite/granite-4.0-h-micro', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash', '@cf/openai/gpt-oss-120b', '@cf/deepseek-ai/deepseek-v4.1-flash-1214', '@cf/zai-org/glm-5.3', '@cf/nvidia/nemotron-3-120b-a12b', 'byok:provider') THEN "model_id" ELSE '@cf/openai/gpt-oss-120b' END,
  CASE WHEN "fallback_model_id" IS NULL OR "fallback_model_id" IN ('@cf/ibm-granite/granite-4.0-h-micro', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash', '@cf/openai/gpt-oss-120b', '@cf/deepseek-ai/deepseek-v4.1-flash-1214', '@cf/zai-org/glm-5.3', '@cf/nvidia/nemotron-3-120b-a12b', 'byok:provider') THEN "fallback_model_id" ELSE '@cf/google/gemma-4-26b-a4b-it' END,
  "temperature", "max_tokens", "max_repair_rounds", "arena_mode", "debate_verbosity", "tone_style", "custom_instructions", "permissions_json", "daily_token_cap", "updated_at" FROM `workspace_agent_configs`;--> statement-breakpoint
DROP TABLE `workspace_agent_configs`;--> statement-breakpoint
ALTER TABLE `__new_workspace_agent_configs` RENAME TO `workspace_agent_configs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
