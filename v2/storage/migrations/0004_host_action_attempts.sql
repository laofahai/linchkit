CREATE TABLE "linchkit_host_action_attempts" (
	"scope" text NOT NULL,
	"namespace" text NOT NULL,
	"principal" text NOT NULL,
	"operation" text NOT NULL,
	"request_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"invoked_by" text NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "linchkit_host_action_attempts_scope_namespace_principal_operation_request_key_pk" PRIMARY KEY("scope","namespace","principal","operation","request_key")
);
