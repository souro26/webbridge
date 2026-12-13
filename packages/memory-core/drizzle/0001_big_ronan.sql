ALTER TABLE `examples` ADD `owner_id` text DEFAULT 'local-owner' NOT NULL;--> statement-breakpoint
ALTER TABLE `memories` ADD `owner_id` text DEFAULT 'local-owner' NOT NULL;--> statement-breakpoint
ALTER TABLE `memories` ADD `provenance` text DEFAULT 'explicit_statement' NOT NULL;--> statement-breakpoint
ALTER TABLE `memory_events` ADD `owner_id` text DEFAULT 'local-owner' NOT NULL;--> statement-breakpoint
ALTER TABLE `user_profile` ADD `owner_id` text DEFAULT 'local-owner' NOT NULL;--> statement-breakpoint
ALTER TABLE `user_profile` ADD `professional_background` text;