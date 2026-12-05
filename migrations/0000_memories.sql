CREATE TABLE `memories` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`topic_key` text,
	`summary` text NOT NULL,
	`content` text NOT NULL,
	`search_queries` text NOT NULL,
	`event_at` integer,
	`status` text NOT NULL,
	`superseded_by` text,
	`pinned` integer DEFAULT false NOT NULL,
	`source` text NOT NULL,
	`source_message_ids` text,
	`embedding_model` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memories_active_key` ON `memories` (`topic_key`) WHERE status = 'active' AND type IN ('fact', 'instruction');--> statement-breakpoint
CREATE INDEX `memories_status_type` ON `memories` (`status`,`type`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`ts` integer NOT NULL
);
