ALTER TABLE "users" ADD COLUMN "encryption_salt" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "encryption_verifier" jsonb;--> statement-breakpoint
ALTER TABLE "bookmarks" ADD COLUMN "sealed" jsonb;--> statement-breakpoint
ALTER TABLE "tab_snapshots" ADD COLUMN "sealed" jsonb;--> statement-breakpoint
ALTER TABLE "tab_snapshots" ADD COLUMN "tab_count" integer;--> statement-breakpoint
ALTER TABLE "tab_snapshots" ALTER COLUMN "tabs" DROP NOT NULL;
