CREATE TABLE "linchkit_native_records" (
	"scope" text NOT NULL,
	"model" text NOT NULL,
	"id" text NOT NULL,
	"values" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linchkit_native_records_scope_model_id_pk" PRIMARY KEY("scope","model","id")
);
