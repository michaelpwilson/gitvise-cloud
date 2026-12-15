CREATE TABLE `web_search_daily_usage` (
	`workspace_id` text NOT NULL,
	`day` text NOT NULL,
	`searches` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`workspace_id`, `day`),
	CONSTRAINT "web_search_daily_usage_searches_check" CHECK(searches >= 0)
);
