CREATE TABLE "linchkit_native_event_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"subscriber_id" text NOT NULL,
	"subscriber_version" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "linchkit_native_record_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"namespace" text NOT NULL,
	"entity" text NOT NULL,
	"record_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "linchkit_native_event_deliveries" ADD CONSTRAINT "linchkit_native_event_deliveries_event_id_linchkit_native_record_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."linchkit_native_record_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "linchkit_native_delivery_identity" ON "linchkit_native_event_deliveries" USING btree ("event_id","subscriber_id","subscriber_version");--> statement-breakpoint
CREATE INDEX "linchkit_native_delivery_available" ON "linchkit_native_event_deliveries" USING btree ("status","available_at");--> statement-breakpoint
CREATE INDEX "linchkit_native_delivery_lease" ON "linchkit_native_event_deliveries" USING btree ("status","lease_until");--> statement-breakpoint
CREATE INDEX "linchkit_native_event_namespace_entity" ON "linchkit_native_record_events" USING btree ("namespace","entity");