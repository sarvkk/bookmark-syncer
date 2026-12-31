CREATE TABLE "tab_snapshots" (
  "device_id" uuid PRIMARY KEY NOT NULL,
  "tabs" jsonb NOT NULL,
  "saved_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tab_snapshots" ADD CONSTRAINT "tab_snapshots_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;
