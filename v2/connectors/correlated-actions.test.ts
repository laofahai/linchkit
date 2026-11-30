import { expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { type Actor, createRuntime } from "../core";
import { installPackFactory, type PackEnvironment } from "../installed";
import * as sdk from "../sdk";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { hostActionAttempts } from "../storage/schema";
import * as attempts from "./host-attempts";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;

test.skipIf(!url)(
  "malformed stored results require fresh proof for the exact request",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const operation = "post_transfer";
    const actor: Actor = {
      scope: `malformed-${crypto.randomUUID()}`,
      kind: "session",
      id: "writer",
      principalId: "writer",
      grants: [operation],
    };
    let submitted: sdk.CorrelatedHostRequest | undefined;
    let sends = 0;
    let checks = 0;
    let confirmed = false;
    const adapter: sdk.CorrelatedHostRecordAction = {
      namespace: "isolated-stock-host",
      async submit(_actor, request) {
        submitted = request;
        sends++;
        return { status: "pending" };
      },
      async status(_actor, request) {
        checks++;
        if (!submitted) throw new Error("Status checked before submission");
        expect(request).toEqual(submitted);
        return confirmed
          ? { status: "confirmed", ...request, evidence: "Matched transfer 17" }
          : { status: "unknown" };
      },
    };
    const request = { id: 17 };
    const incomplete = { hostError: "host_unavailable" };
    const invalid = [
      42,
      null,
      incomplete,
      { hostError: "host_unavailable", unexpectedPayload: true },
      {
        record: "99",
        summary: "Transfer 99",
        findings: [{ label: "Host fact", state: "observed", evidence: "Posted 99" }],
        output: { verified: true, id: 99 },
      },
      {
        record: "17",
        summary: "Transfer 17",
        findings: [{ label: "Host fact", state: "observed", evidence: "Posted 17" }],
        output: { verified: true },
      },
    ];
    try {
      await migrateDatabase(database);
      const { pack } = await installPackFactory(
        database,
        (environment) => ({
          name: "Stock fixture",
          namespace: "stock_fixture",
          version: "1",
          operations: [
            sdk.createCorrelatedHostRecordAction({
              environment,
              name: operation,
              binding: operation,
              title: "Post transfer",
              description: "Post transfer",
            }),
          ],
        }),
        {
          scope: actor.scope,
          reader: { describe: async () => [], read: async () => null },
          correlatedActions: { [operation]: adapter },
        },
      );
      const runtime = createRuntime(pack, actor);
      const command = pack.operations.find((item) => item.name === operation);
      if (!command) throw new Error("Transfer operation not installed");
      const fingerprint = attempts.expectedHostAttemptFingerprint(command, pack.version, request);
      const lookup = attempts.createHostAttemptLookup(database, pack);
      const reconcile = attempts.createHostAttemptReconciler(database, pack);
      for (const [index, corrupted] of invalid.entries()) {
        const key = `malformed-${index}`;
        confirmed = false;
        expect(await runtime.invoke(operation, { ...request, request_key: key })).toEqual({
          ok: false,
          error: "host_outcome_unverified",
        });
        // Seed a corrupt JSONB result while leaving the actual dispatch identity intact.
        await database.orm
          .update(hostActionAttempts)
          .set({
            result: sql`${JSON.stringify(corrupted)}::jsonb`,
            ...(corrupted === incomplete && { finishedAt: null }),
          })
          .where(and(eq(hostActionAttempts.scope, actor.scope), eq(hostActionAttempts.key, key)));
        expect(await lookup(actor, operation, key)).toMatchObject({
          receipt: { status: "unverified" },
        });
        expect((await lookup(actor, operation, key))?.report).toBeUndefined();
        const takeover = () =>
          database.orm.transaction((tx) =>
            attempts.closeHostAttemptForTakeover(
              tx,
              {
                scope: actor.scope,
                namespace: pack.namespace ?? pack.name,
                operation,
                key,
                principal: "writer",
                invokedBy: "writer",
              },
              fingerprint,
            ),
          );
        expect(await takeover()).toEqual({ allowed: false });
        expect(await reconcile(actor, operation, key, request)).toMatchObject({
          receipt: { status: "unverified" },
        });
        expect(await runtime.invoke(operation, { ...request, request_key: key })).toEqual({
          ok: false,
          error: "host_outcome_unverified",
        });
        confirmed = true;
        expect(await reconcile(actor, operation, key, request)).toMatchObject({
          receipt: { status: "verified" },
          report: { record: "17", output: { id: 17, verified: true } },
        });
        expect(await lookup(actor, operation, key)).toMatchObject({
          receipt: { status: "verified" },
        });
        expect(await takeover()).toMatchObject({ allowed: true, report: { record: "17" } });
      }
      expect(sends).toBe(invalid.length);
      expect(checks).toBe(invalid.length * 3);
    } finally {
      await database.close();
    }
  },
);

test.skipIf(!url)(
  "only the exact authorized host request can promote an ambiguous attempt",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const first = createDatabase(url);
    const second = createDatabase(url);
    const operation = "post_transfer";
    const scope = `correlation-${crypto.randomUUID()}`;
    const actor: Actor = {
      scope,
      kind: "session",
      id: "writer",
      principalId: "writer",
      grants: [operation],
    };
    const submitted: sdk.CorrelatedHostRequest[] = [];
    const checked: sdk.CorrelatedHostRequest[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let blockSubmit = false;
    let outcome: sdk.CorrelatedHostStatus = { status: "unknown" };
    const adapter: sdk.CorrelatedHostRecordAction = {
      namespace: "isolated-inventory-fixture",
      async submit(_actor, request) {
        submitted.push(request);
        if (blockSubmit) {
          entered.resolve();
          await release.promise;
        }
        return { status: "pending" };
      },
      async status(currentActor, request) {
        expect(currentActor.principalId).toBe("writer");
        checked.push(request);
        return outcome;
      },
    };
    const reader = {
      async describe() {
        return [];
      },
      async read() {
        return null;
      },
    };
    const factory = (environment: PackEnvironment) => ({
      name: "Inventory fixture",
      namespace: "inventory_fixture",
      version: "1",
      operations: [
        sdk.createCorrelatedHostRecordAction({
          environment,
          name: operation,
          binding: operation,
          title: "Post a transfer",
          description: "Post a transfer to the isolated inventory host.",
        }),
      ],
    });
    const install = (database: ReturnType<typeof createDatabase>, organization = scope) =>
      installPackFactory(database, factory, {
        scope: organization,
        reader,
        correlatedActions: { [operation]: adapter },
      });
    const request = { request_key: "transfer-req", id: 17 };
    const uncertain = { ok: false, error: "host_outcome_unverified" } as const;
    let owner: Promise<unknown> | undefined;
    try {
      await migrateDatabase(first);
      const { pack: a } = await install(first);
      const { pack: b } = await install(second);
      const invoke = (input: Record<string, unknown>) =>
        createRuntime(a, actor).invoke(operation, input);
      const read = attempts.createHostReceiptLookup(second, b);
      const reconcile = attempts.createHostAttemptReconciler(second, b);
      expect(await invoke(request)).toEqual(uncertain);
      const [original] = submitted;
      if (!original) throw new Error("Transfer was not submitted");
      expect(original.id).toBe(17);
      expect(original.dispatchKey).toMatch(/^lk1_[a-f0-9]{64}$/);
      expect(await read(actor, operation, request.request_key)).toMatchObject({
        status: "unverified",
      });
      expect(checked).toEqual([]);

      for (const stranger of [
        { ...actor, grants: [] },
        { ...actor, scope: `${scope}-other` },
        { ...actor, principalId: "other" },
        { ...actor, kind: "agent" as const, id: "delegation" },
      ])
        expect(await reconcile(stranger, operation, request.request_key, { id: 17 })).toBeNull();
      expect(await reconcile(actor, operation, request.request_key, { id: 18 })).toBeNull();
      expect(checked).toEqual([]);

      for (const result of [
        { status: "confirmed", ...original, id: 18, evidence: "Wrong transfer" },
        { status: "confirmed", ...original, dispatchKey: "elsewhere", evidence: "Wrong request" },
        { status: "unknown" },
        { status: "access_denied" },
      ] satisfies sdk.CorrelatedHostStatus[]) {
        outcome = result;
        await reconcile(actor, operation, request.request_key, { id: 17 });
        expect(await read(actor, operation, request.request_key)).toMatchObject({
          status: "unverified",
        });
      }
      expect(checked).toEqual([original, original, original, original]);
      expect(submitted).toEqual([original]);
      expect(await invoke(request)).toEqual({ ok: false, error: "host_access_denied" });
      expect(await read(actor, operation, request.request_key)).toMatchObject({
        status: "unverified",
      });
      outcome = { status: "confirmed", ...original, evidence: "Transfer 17 posted" };
      expect(await invoke(request)).toMatchObject({
        ok: true,
        report: { output: { id: 17, verified: true } },
      });
      expect(await read(actor, operation, request.request_key)).toMatchObject({
        status: "verified",
      });

      const otherScope = `${scope}-other`;
      const { pack: other } = await install(second, otherScope);
      expect(
        await createRuntime(other, { ...actor, scope: otherScope }).invoke(operation, request),
      ).toEqual(uncertain);
      expect(submitted[1]?.dispatchKey).not.toBe(original.dispatchKey);

      // An in-flight submit returning a late unknown must not overwrite reconciliation.
      const racing = { request_key: "racing-transfer", id: 19 };
      blockSubmit = true;
      owner = invoke(racing);
      await Promise.race([
        entered.promise,
        owner.then(() => {
          throw new Error("Submit did not pause");
        }),
      ]);
      const [, , racingAttempt] = submitted;
      if (!racingAttempt) throw new Error("Racing transfer was not submitted");
      expect(await read(actor, operation, racing.request_key)).toMatchObject({ status: "pending" });
      outcome = { status: "confirmed", ...racingAttempt, evidence: "Transfer 19 posted" };
      expect(await reconcile(actor, operation, racing.request_key, { id: 19 })).toMatchObject({
        receipt: { status: "verified" },
        report: { output: { id: 19, verified: true } },
      });
      release.resolve();
      expect(await owner).toMatchObject({ ok: true, report: { output: { verified: true } } });
      expect(await read(actor, operation, racing.request_key)).toMatchObject({
        status: "verified",
      });
      expect(submitted).toHaveLength(3);
    } finally {
      release.resolve();
      await owner?.catch(() => {});
      await Promise.all([first.close(), second.close()]);
    }
  },
);

test.skipIf(!url)(
  "legacy and correlated runtimes cannot claim each other's request key",
  async () => {
    if (!url) throw new Error("Dedicated PostgreSQL required");
    const database = createDatabase(url);
    const binding = "post_transfer";
    const actor: Actor = {
      scope: `mixed-${crypto.randomUUID()}`,
      kind: "session",
      id: "writer",
      principalId: "writer",
      grants: [binding],
    };
    const reader = { describe: async () => [], read: async () => null };
    let legacySubmits = 0;
    let correlatedSubmits = 0;
    let lookups = 0;
    let beforeSending = false;
    const adapter: sdk.CorrelatedHostRecordAction = {
      namespace: "isolated-shared-inventory",
      async submit() {
        correlatedSubmits++;
        return { status: beforeSending ? "not_dispatched" : "pending" };
      },
      async status() {
        lookups++;
        return { status: "unknown" };
      },
    };
    const legacyAction: sdk.HostRecordAction = async () => {
      legacySubmits++;
      return { hostError: beforeSending ? "host_unavailable" : "host_outcome_unverified" };
    };
    const operation = {
      binding,
      name: binding,
      title: "Post transfer",
      description: "Post transfer",
    };
    const model = { name: "Inventory fixture", namespace: "inventory_fixture", version: "1" };
    const host = { scope: actor.scope, reader };
    const installCorrelated = (correlated: sdk.CorrelatedHostRecordAction) =>
      installPackFactory(
        database,
        (environment) => ({
          ...model,
          operations: [sdk.createCorrelatedHostRecordAction({ ...operation, environment })],
        }),
        { ...host, correlatedActions: { [binding]: correlated } },
      );
    try {
      await migrateDatabase(database);
      const { pack: legacy } = await installPackFactory(
        database,
        (environment) => ({
          ...model,
          operations: [sdk.createHostRecordAction({ ...operation, environment })],
        }),
        { ...host, actions: { [binding]: legacyAction } },
      );
      const { pack: correlated } = await installCorrelated(adapter);
      const { pack: wrongUpstream } = await installCorrelated({
        ...adapter,
        namespace: "reconfigured-host",
      });
      const invoke = (pack: sdk.IndustryPack, key: string) =>
        createRuntime(pack, actor).invoke(binding, { request_key: key, id: 17 });
      const reconcile = attempts.createHostAttemptReconciler(database, correlated);
      const unknown = { ok: false, error: "host_outcome_unverified" } as const;
      const conflict = { ok: false, error: "record_conflict" } as const;
      expect(await invoke(legacy, "old-attempt")).toEqual(unknown);
      expect(await invoke(correlated, "old-attempt")).toEqual(conflict);
      expect(await reconcile(actor, binding, "old-attempt", { id: 17 })).toBeNull();
      expect(await invoke(correlated, "new-attempt")).toEqual(unknown);
      expect(await invoke(legacy, "new-attempt")).toEqual(conflict);
      expect(await invoke(wrongUpstream, "new-attempt")).toEqual(conflict);
      expect([legacySubmits, correlatedSubmits, lookups]).toEqual([1, 1, 0]);

      beforeSending = true;
      const neverSent = { ok: false, error: "host_unavailable" } as const;
      expect(await invoke(legacy, "legacy-retry")).toEqual(neverSent);
      expect(await invoke(correlated, "correlated-retry")).toEqual(neverSent);
      const fingerprint = (pack: sdk.IndustryPack, version = pack.version) => {
        const command = pack.operations.find((item) => item.name === binding);
        if (!command) throw new Error("Transfer operation not installed");
        return attempts.expectedHostAttemptFingerprint(command, version, { id: 17 });
      };
      const close = (key: string, expected?: string) =>
        database.orm.transaction((tx) =>
          attempts.closeHostAttemptForTakeover(
            tx,
            {
              scope: actor.scope,
              namespace: model.namespace,
              principal: "writer",
              operation: binding,
              key,
              invokedBy: "writer",
            },
            expected,
          ),
        );
      expect(await close("legacy-retry", fingerprint(legacy, "2"))).toEqual({ allowed: false });
      expect(await close("legacy-retry", fingerprint(correlated))).toEqual({ allowed: false });
      expect(await close("correlated-retry", fingerprint(legacy))).toEqual({ allowed: false });
      expect(await close("correlated-retry", fingerprint(wrongUpstream))).toEqual({
        allowed: false,
      });
      expect(await close("correlated-retry")).toEqual({ allowed: false });
      expect(await close("legacy-retry", fingerprint(legacy))).toEqual({ allowed: true });
      expect(await close("correlated-retry", fingerprint(correlated))).toEqual({ allowed: true });
    } finally {
      await database.close();
    }
  },
);
