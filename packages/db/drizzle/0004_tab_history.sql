CREATE TABLE "tab_snapshot_history" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "device_id" uuid NOT NULL,
  "hour" integer NOT NULL,
  "sealed" jsonb NOT NULL,
  "tab_count" integer NOT NULL,
  "saved_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tab_snapshot_history" ADD CONSTRAINT "tab_snapshot_history_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tab_snapshot_history_device_hour_unique" ON "tab_snapshot_history" USING btree ("device_id","hour");--> statement-breakpoint
CREATE INDEX "tab_snapshot_history_device_saved_idx" ON "tab_snapshot_history" USING btree ("device_id","saved_at");--> statement-breakpoint
INSERT INTO "tab_snapshot_history" ("device_id", "hour", "sealed", "tab_count", "saved_at")
SELECT "device_id", floor(extract(epoch from "saved_at") / 3600)::integer, "sealed", "tab_count", "saved_at"
FROM "tab_snapshots" WHERE "sealed" IS NOT NULL AND "tab_count" IS NOT NULL;
