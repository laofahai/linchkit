CREATE TABLE "linchkit_flow_runs" (
	"scope" text NOT NULL,
	"namespace" text NOT NULL,
	"flow" text NOT NULL,
	"request_key" text NOT NULL,
	"principal" text NOT NULL,
	"invoked_by" text NOT NULL,
	"signature" text NOT NULL,
	"fingerprint" text NOT NULL,
	"state" jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "linchkit_flow_runs_scope_namespace_flow_principal_request_key_pk" PRIMARY KEY("scope","namespace","flow","principal","request_key")
);
