CREATE TYPE "public"."bookmark_library" AS ENUM('legacy', 'chromium', 'firefox');--> statement-breakpoint
ALTER TABLE "bookmarks" ADD COLUMN "library" "bookmark_library" DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "scoped_bookmarks" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sync_operations" ADD COLUMN "library" "bookmark_library" DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "sync_operations" ADD COLUMN "claims_entity" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "bookmarks_user_parent_library_idx" ON "bookmarks" USING btree ("user_id","library","parent_id","position");--> statement-breakpoint
CREATE INDEX "bookmarks_user_root_library_idx" ON "bookmarks" USING btree ("user_id","library","root_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "sync_operations_entity_claim" ON "sync_operations" USING btree ("entity_id") WHERE "sync_operations"."claims_entity";--> statement-breakpoint
CREATE INDEX "sync_operations_user_seq_library_idx" ON "sync_operations" USING btree ("user_id","library","seq");