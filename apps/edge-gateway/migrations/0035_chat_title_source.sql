-- Who chose the chat title. The journal applies this file once.
-- Existing named chats stay locked so a later title pass cannot rename them.
ALTER TABLE `chat_sessions` ADD `title_source` text NOT NULL DEFAULT 'auto' CHECK (`title_source` IN ('auto', 'user'));--> statement-breakpoint
UPDATE `chat_sessions` SET `title_source` = 'user' WHERE `title` <> 'New chat';
