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
	CONSTRAINT "workspace_agent_configs_model_check" CHECK(model_id in ('@cf/ibm-granite/granite-4.0-h-micro', '@cf/meta/llama-3.2-3b-instruct', '@cf/meta/llama-3.1-8b-instruct-fp8-fast', '@cf/qwen/qwen3-30b-a3b', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash', '@cf/openai/gpt-oss-120b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/qwen/qwen2.5-coder-32b-instruct', '@cf/moonshotai/kimi-k2.7-code', '@cf/nvidia/nemotron-3-120b-a12b', '@cf/zai-org/glm-5.3-flash', '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', 'byok:provider')),
	CONSTRAINT "workspace_agent_configs_fallback_check" CHECK(fallback_model_id is null or fallback_model_id in ('@cf/ibm-granite/granite-4.0-h-micro', '@cf/meta/llama-3.2-3b-instruct', '@cf/meta/llama-3.1-8b-instruct-fp8-fast', '@cf/qwen/qwen3-30b-a3b', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash', '@cf/openai/gpt-oss-120b', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/qwen/qwen2.5-coder-32b-instruct', '@cf/moonshotai/kimi-k2.7-code', '@cf/nvidia/nemotron-3-120b-a12b', '@cf/zai-org/glm-5.3-flash', '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', 'byok:provider')),
	CONSTRAINT "workspace_agent_configs_temperature_check" CHECK(temperature >= 0 and temperature <= 2),
	CONSTRAINT "workspace_agent_configs_max_tokens_check" CHECK(max_tokens between 256 and 32768),
	CONSTRAINT "workspace_agent_configs_repair_rounds_check" CHECK(max_repair_rounds between 0 and 8),
	CONSTRAINT "workspace_agent_configs_debate_check" CHECK(debate_verbosity in ('conflicts_only', 'proactive', 'muted')),
	CONSTRAINT "workspace_agent_configs_tone_check" CHECK(tone_style in ('concise', 'agile_team', 'expressive'))
);
--> statement-breakpoint
-- The Kimi id was misspelled as @cf/moonshot/... in the first catalog. Cloudflare names it @cf/moonshotai/...,
-- so existing rows are rewritten as they are copied. Without this the new CHECK would reject them.
INSERT INTO `__new_workspace_agent_configs`("workspace_id", "member_id", "enabled", "model_id", "fallback_model_id", "temperature", "max_tokens", "max_repair_rounds", "arena_mode", "debate_verbosity", "tone_style", "custom_instructions", "permissions_json", "daily_token_cap", "updated_at") SELECT "workspace_id", "member_id", "enabled", 
  CASE WHEN "model_id" = '@cf/moonshot/kimi-k2.7-code' THEN '@cf/moonshotai/kimi-k2.7-code' ELSE "model_id" END, 
  CASE WHEN "fallback_model_id" = '@cf/moonshot/kimi-k2.7-code' THEN '@cf/moonshotai/kimi-k2.7-code' ELSE "fallback_model_id" END, "temperature", "max_tokens", "max_repair_rounds", "arena_mode", "debate_verbosity", "tone_style", "custom_instructions", "permissions_json", "daily_token_cap", "updated_at" FROM `workspace_agent_configs`;--> statement-breakpoint
DROP TABLE `workspace_agent_configs`;--> statement-breakpoint
ALTER TABLE `__new_workspace_agent_configs` RENAME TO `workspace_agent_configs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;