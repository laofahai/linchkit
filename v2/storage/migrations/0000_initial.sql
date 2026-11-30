CREATE TYPE "public"."linchkit_review_decision" AS ENUM('approved', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."identity_credential_kind" AS ENUM('session', 'agent');--> statement-breakpoint
CREATE TYPE "public"."identity_role" AS ENUM('admin', 'member');--> statement-breakpoint
CREATE TABLE "linchkit_decisions" (
	"scope" text NOT NULL,
	"proposal" text NOT NULL,
	"actor" text NOT NULL,
	"revision" text NOT NULL,
	"decision" "linchkit_review_decision" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linchkit_decisions_scope_proposal_pk" PRIMARY KEY("scope","proposal")
);
--> statement-breakpoint
CREATE TABLE "identity_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"principal_id" uuid NOT NULL,
	"kind" "identity_credential_kind" NOT NULL,
	"token_hash" text NOT NULL,
	"grants" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	CONSTRAINT "identity_credentials_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "identity_principals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization" text NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" "identity_role" NOT NULL,
	"grants" text[] NOT NULL,
	CONSTRAINT "identity_principals_organization_username" UNIQUE("organization","username")
);
--> statement-breakpoint
CREATE TABLE "v2_investigation_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization" text NOT NULL,
	"key" text NOT NULL,
	"request" jsonb NOT NULL,
	"result" jsonb,
	"trace_context" jsonb,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"worker" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lk_release_receipts" (
	"scope" text NOT NULL,
	"revision" text NOT NULL,
	"actor" text NOT NULL,
	"buildRun" text NOT NULL,
	"buildUrl" text NOT NULL,
	"version" text NOT NULL,
	"observedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lk_release_receipts_scope_revision_pk" PRIMARY KEY("scope","revision")
);
--> statement-breakpoint
ALTER TABLE "identity_credentials" ADD CONSTRAINT "identity_credentials_principal_id_identity_principals_id_fk" FOREIGN KEY ("principal_id") REFERENCES "public"."identity_principals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_credentials" ADD CONSTRAINT "identity_credentials_revoked_by_identity_principals_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."identity_principals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "identity_credentials_principal_id" ON "identity_credentials" USING btree ("principal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "v2_investigation_organization_key" ON "v2_investigation_jobs" USING btree ("organization","key");--> statement-breakpoint
CREATE INDEX "v2_investigation_available" ON "v2_investigation_jobs" USING btree ("status","available_at");--> statement-breakpoint
CREATE INDEX "v2_investigation_lease" ON "v2_investigation_jobs" USING btree ("status","lease_until");