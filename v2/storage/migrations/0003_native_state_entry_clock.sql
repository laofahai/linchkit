ALTER TABLE "linchkit_native_records" ADD COLUMN "state_entered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "linchkit_native_records" ADD COLUMN "state_episode" uuid;--> statement-breakpoint
CREATE INDEX "linchkit_native_state_age" ON "linchkit_native_records" USING btree ("scope","model","state_entered_at");