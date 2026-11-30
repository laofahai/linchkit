import { expect, test } from "bun:test";
import type { HostProvider } from "../connectors/installed";
import { createRuntime, type Operation, registerEntityReader } from "../core";
import { installPackFactory, type PackDefinition, type PackEnvironment } from "../installed";
import { type CorrelatedHostRequest, createCorrelatedHostRecordAction } from "../sdk";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const id = { type: "integer", title: "Host record", minimum: 1 } as const;
const inputSchema = {
  type: "object",
  properties: { id },
  required: ["id"],
  additionalProperties: false,
} as const;

test.skipIf(!url)(
  "a correlated flow requires exact host evidence before reading its postcondition",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const scope = crypto.randomUUID();
    let submitted: CorrelatedHostRequest | undefined;
    let writes = 0;
    let lookups = 0;
    let checks = 0;
    let status: "mismatch" | "confirmed" = "mismatch";
    let postcondition = true;
    const provider: HostProvider = {
      scope,
      reader: {
        async describe() {
          return [];
        },
        async read() {
          return null;
        },
      },
      correlatedActions: {
        post: {
          namespace: "stock-instance",
          async submit(_actor, request) {
            submitted = request;
            writes++;
            return { status: "pending" };
          },
          async status(_actor, request) {
            if (!submitted) throw new Error("Host lookup preceded submission");
            expect(request).toEqual(submitted);
            lookups++;
            return {
              ...request,
              id: status === "mismatch" ? request.id + 1 : request.id,
              status: "confirmed",
              evidence: "Durable host confirmation",
            };
          },
        },
      },
    };
    const verifier: Operation = {
      name: "check_amount",
      title: "Check stock",
      description: "Read a business condition independently of the original request.",
      inputSchema,
      outputSchema: {
        ...inputSchema,
        properties: { available: { type: "boolean", title: "Available" } },
        required: ["available"],
      },
      async execute() {
        checks++;
        return {
          record: "17",
          summary: "Checked",
          findings: [],
          output: { available: postcondition },
        };
      },
    };
    registerEntityReader(verifier);
    const factory = (environment: PackEnvironment): PackDefinition => ({
      name: "Correlated fixture",
      namespace: "correlated_flow_test",
      version: "1",
      operations: [
        createCorrelatedHostRecordAction({
          environment,
          name: "post_stock",
          binding: "post",
          title: "Post",
          description: "Post stock to the host.",
        }),
        verifier,
      ],
      entities: [
        {
          name: "transfer",
          title: "Transfer",
          source: { kind: "native" as const },
          fields: { stock_id: { ...id, required: true } },
        },
      ],
      flows: [
        {
          name: "transfer",
          title: "Transfer",
          description: "Post and record stock transfer.",
          inputSchema,
          steps: [
            {
              id: "posted",
              action: "post_stock",
              input: { id: { from: "id" } },
              verify: {
                action: verifier.name,
                input: { id: { from: "id" } },
                field: "available",
                equals: true,
              },
            },
            { action: "create_transfer", input: { stock_id: { fromStep: "posted", field: "id" } } },
          ],
        },
      ],
    });
    try {
      await migrateDatabase(database);
      const { pack } = await installPackFactory(database, factory, provider);
      const runtime = createRuntime(pack, {
        scope,
        kind: "session",
        id: "operator",
        principalId: "operator",
        grants: pack.operations.map(({ name }) => name),
      });
      const key = { request_key: "transfer" };
      const start = await runtime.invoke("start_flow_transfer", { ...key, id: 17 });
      expect(start).toMatchObject({ ok: true, report: { output: { revision: 0 } } });
      async function advance(revision: number) {
        return runtime.invoke("advance_flow_transfer", { ...key, revision });
      }
      const pending = { report: { output: { revision: 2, status: "awaiting_verification" } } };
      expect(await advance(0)).toMatchObject(pending);
      expect(await runtime.invoke("read_flow_transfer", key)).toMatchObject(pending);
      expect(lookups).toBe(0);
      expect(await advance(2)).toMatchObject(pending);
      expect(checks).toBe(0);

      status = "confirmed";
      postcondition = false;
      expect(await advance(2)).toMatchObject({
        report: { output: { revision: 3, status: "awaiting_verification" } },
      });
      expect(checks).toBe(1);
      expect(lookups).toBe(2);
      postcondition = true;
      expect(await advance(3)).toMatchObject({
        report: { output: { revision: 4, status: "ready", nextAction: "create_transfer" } },
      });
      expect(await advance(4)).toMatchObject({ report: { output: { status: "completed" } } });
      expect(writes).toBe(1);
      expect(lookups).toBe(2);
    } finally {
      await database.close();
    }
  },
);
