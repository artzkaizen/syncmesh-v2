CREATE TABLE `activity` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`issueId` text NOT NULL,
	`actorId` text NOT NULL,
	`kind` text NOT NULL,
	`fromValue` text,
	`toValue` text,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `comment` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`issueId` text NOT NULL,
	`authorId` text NOT NULL,
	`body` text NOT NULL,
	`replyTo` text,
	`createdAt` integer NOT NULL,
	`editedAt` integer
);
--> statement-breakpoint
CREATE TABLE `disclosure` (
	`id` text PRIMARY KEY,
	`embargoId` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`reporterId` text NOT NULL,
	`severity` text NOT NULL,
	`embargoUntil` integer NOT NULL,
	`issueId` text
);
--> statement-breakpoint
CREATE TABLE `issue` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`number` integer,
	`teamId` text NOT NULL,
	`projectId` text,
	`parentId` text,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`status` text NOT NULL,
	`priority` integer NOT NULL,
	`assigneeId` text,
	`creatorId` text NOT NULL,
	`estimate` integer,
	`dueDate` integer,
	`rank` text NOT NULL,
	`views` integer NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	`startedAt` integer,
	`completedAt` integer
);
--> statement-breakpoint
CREATE TABLE `issuelabel` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`issueId` text NOT NULL,
	`labelId` text NOT NULL,
	`addedBy` text NOT NULL,
	`addedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `label` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`teamId` text
);
--> statement-breakpoint
CREATE TABLE `member` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`name` text NOT NULL,
	`handle` text NOT NULL,
	`email` text NOT NULL,
	`avatarColor` text NOT NULL,
	`deactivatedAt` integer
);
--> statement-breakpoint
CREATE TABLE `project` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`teamId` text NOT NULL,
	`name` text NOT NULL,
	`summary` text NOT NULL,
	`status` text NOT NULL,
	`leadId` text,
	`targetDate` integer,
	`rank` text NOT NULL,
	`archivedAt` integer
);
--> statement-breakpoint
CREATE TABLE `reaction` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`subject` text NOT NULL,
	`subjectId` text NOT NULL,
	`emoji` text NOT NULL,
	`actorId` text NOT NULL,
	`reactedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `team` (
	`id` text PRIMARY KEY,
	`workspaceId` text NOT NULL,
	`key` text NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`archivedAt` integer
);
--> statement-breakpoint
CREATE TABLE `seat` (
	`account` text PRIMARY KEY,
	`role` text NOT NULL
);
