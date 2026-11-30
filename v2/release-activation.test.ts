import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "./core";
import { hostedApplication } from "./hosted-application";
import { createIdentityStore } from "./identity";
import { upgradePack } from "./pack-upgrade";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const origin = new URL("http://release.local");

async function fixture() {
  if (!url) throw new Error("Dedicated test PostgreSQL required");
  const directory = await mkdtemp(join(tmpdir(), "lk-activation-"));
  const database = createDatabase(url);
  const peer = createDatabase(url);
  const namespace = `activation_${crypto.randomUUID()}`;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  Object.assign(database, { fixture: { entered, resume } });
  const applications: Awaited<ReturnType<typeof hostedApplication>>[] = [];
  try {
    await migrateDatabase(database);
    async function writeModule(build: number, version = "1") {
      const modulePath = join(directory, `pack-${build}-${version}.ts`);
      await Bun.write(
        modulePath,
        `export function createPack({database}) { return {
        name: "Activation fixture", namespace: ${JSON.stringify(namespace)}, version: ${JSON.stringify(version)},
        operations: [{
          name: "run_fixture", title: "Run", description: "Return the accepting release",
          inputSchema: {type:"object", properties:{hold:{type:"boolean",title:"Hold"}}, required:[], additionalProperties:false},
          async execute(_actor, input) {
            if (input.hold) { database.fixture.entered.resolve(); await database.fixture.resume.promise; }
            return {record:"fixture",summary:"Ran",findings:[],output:{build:${build}}};
          }
        }]
      }};`,
      );
      return modulePath;
    }
    // Immutable release artifacts already exist before any replica starts.
    await Promise.all([1, 2, 3].map((build) => writeModule(build)));
    async function application(build: number, connection = database, version = "1") {
      const modulePath = join(directory, `pack-${build}-${version}.ts`);
      if (version !== "1") await writeModule(build, version);
      const app = await hostedApplication({
        database: connection,
        modulePath,
        watch: false,
        coordinateReleases: true,
        settings: () => ({ origin, revision: `artifact-${build}` }),
      });
      applications.push(app);
      return app;
    }
    const get = (app: (typeof applications)[number], path: string) =>
      app.fetch(new Request(new URL(path, origin)));
    return {
      database,
      peer,
      namespace,
      entered,
      resume,
      application,
      get,
      async close() {
        resume.resolve();
        await Promise.all(applications.map((app) => app.close()));
        await Promise.all([database.close(), peer.close()]);
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await Promise.allSettled([database.close(), peer.close()]);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

test.skipIf(!url)(
  "explicit activation fences new traffic on old replicas while accepted requests finish",
  async () => {
    const context = await fixture();
    const { database, peer, namespace, application, get, entered, resume } = context;
    let pending: Promise<Response> | undefined;
    try {
      const old = await application(1);
      const same = await application(1, peer);
      const ready = await get(old, "/readyz");
      expect(ready.status).toBe(503);
      const standby = await ready.json();
      expect(standby).toMatchObject({ ok: false, error: "release_standby" });
      const generation = standby.candidate.generation as string;
      expect((await get(old, "/healthz")).status).toBe(200);
      expect((await get(old, "/api/model")).status).toBe(503);
      const { activateRelease, releaseStatus } = await import("./releases/activation");
      expect((await releaseStatus(database, namespace)).active).toBeNull();
      await activateRelease(database, { namespace, generation, expectedGeneration: null });
      expect((await get(old, "/readyz")).status).toBe(200);
      expect((await get(same, "/readyz")).status).toBe(200);

      const identity = createIdentityStore(database.orm, origin);
      const organization = `activation-${crypto.randomUUID()}`;
      const password = `test-${crypto.randomUUID()}`;
      await identity.bootstrap({
        organization,
        username: "operator",
        password,
        grants: ["run_fixture"],
      });
      const login = await old.fetch(
        new Request(new URL("/api/sign-in", origin), {
          method: "POST",
          headers: { origin: origin.origin },
          body: new URLSearchParams({ organization, username: "operator", password }),
        }),
      );
      expect(login.status).toBe(303);
      const cookie = login.headers.get("set-cookie")?.split(";")[0];
      if (!cookie) throw new Error("Missing fixture session");
      const action = (app: typeof old, hold = false) =>
        app.fetch(
          new Request(new URL("/api/actions/run_fixture", origin), {
            method: "POST",
            headers: {
              cookie,
              origin: origin.origin,
              "content-type": "application/json",
              "X-LinchKit-Generation": generation,
            },
            body: JSON.stringify({ hold }),
          }),
        );
      pending = action(old, true);
      await entered.promise;
      const next = await application(2, peer);
      const nextStandby = await (await get(next, "/readyz")).json();
      expect(nextStandby.error).toBe("release_standby");
      expect((await get(old, "/readyz")).status).toBe(200);
      await activateRelease(peer, {
        namespace,
        generation: nextStandby.candidate.generation,
        expectedGeneration: generation,
      });
      expect((await get(next, "/readyz")).status).toBe(200);
      for (const retired of [old, same]) {
        expect((await get(retired, "/readyz")).status).toBe(503);
        const rejected = await action(retired);
        expect(rejected.status).toBe(503);
        expect(await rejected.json()).toMatchObject({ ok: false, error: "model_changed" });
      }
      resume.resolve();
      const completed = await pending;
      expect(completed.status).toBe(200);
      expect(await completed.json()).toMatchObject({ ok: true, report: { output: { build: 1 } } });
      const restarted = await application(1);
      expect((await get(restarted, "/readyz")).status).toBe(503);
      expect((await releaseStatus(database, namespace)).active?.generation).toBe(
        nextStandby.candidate.generation,
      );
      await database.close();
      expect((await get(old, "/api/model")).status).toBe(503);
      expect((await get(old, "/healthz")).status).toBe(200);
    } finally {
      resume.resolve();
      try {
        await pending;
      } finally {
        await context.close();
      }
    }
  },
  15_000,
);

test.skipIf(!url)(
  "concurrent activation uses compare-and-swap and cannot publish an unknown candidate",
  async () => {
    const context = await fixture();
    const { database, peer, namespace, application, get } = context;
    try {
      const first = await application(1);
      const second = await application(2, peer);
      const third = await application(3);
      const generations = await Promise.all(
        [first, second, third].map(
          async (app) => (await (await get(app, "/readyz")).json()).candidate.generation as string,
        ),
      );
      const [firstGeneration, secondGeneration, thirdGeneration] = generations;
      if (!firstGeneration || !secondGeneration || !thirdGeneration)
        throw new Error("Missing candidate generations");
      const { activateRelease, releaseStatus } = await import("./releases/activation");
      await expect(
        activateRelease(database, { namespace, generation: "missing", expectedGeneration: null }),
      ).rejects.toThrow("candidate");
      await activateRelease(database, {
        namespace,
        generation: firstGeneration,
        expectedGeneration: null,
      });
      const results = await Promise.allSettled([
        activateRelease(database, {
          namespace,
          generation: secondGeneration,
          expectedGeneration: firstGeneration,
        }),
        activateRelease(peer, {
          namespace,
          generation: thirdGeneration,
          expectedGeneration: firstGeneration,
        }),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      const active = (await releaseStatus(database, namespace)).active;
      if (!active) throw new Error("Missing activated release");
      expect(
        await activateRelease(database, {
          namespace,
          generation: active.generation,
          expectedGeneration: firstGeneration,
        }),
      ).toMatchObject({ status: "already_active" });
      await expect(
        activateRelease(database, {
          namespace,
          generation: firstGeneration,
          expectedGeneration: null,
        }),
      ).rejects.toThrow("changed");
      expect((await releaseStatus(database, `other-${namespace}`)).active).toBeNull();
    } finally {
      await context.close();
    }
  },
);

test("coordinated hosting rejects mutable or unnamed releases before touching storage", async () => {
  const database = {} as ReturnType<typeof createDatabase>;
  await expect(
    hostedApplication({
      database,
      watch: true,
      coordinateReleases: true,
      settings: () => ({ origin, revision: "immutable" }),
    }),
  ).rejects.toThrow("immutable");
});

test.skipIf(!url)(
  "a schema upgrade prevents reactivation of a prepared obsolete writer",
  async () => {
    if (!url) throw new Error("Dedicated test PostgreSQL required");
    const database = createDatabase(url);
    const directory = await mkdtemp(join(tmpdir(), "lk-activation-upgrade-"));
    const namespace = `activation-upgrade-${crypto.randomUUID()}`;
    const applications: Awaited<ReturnType<typeof hostedApplication>>[] = [];
    try {
      await migrateDatabase(database);
      const initial = {
        name: "Upgrade fixture",
        namespace,
        version: "1",
        entities: [
          {
            name: "item",
            title: "Item",
            source: { kind: "native" },
            fields: { name: { type: "string", title: "Name", required: true } },
          },
        ],
      };
      const next = {
        ...initial,
        version: "2",
        entities: [
          {
            ...initial.entities[0],
            fields: {
              ...initial.entities[0]?.fields,
              count: { type: "integer", title: "Count", required: true },
            },
          },
        ],
      };
      for (const definition of [initial, next, { ...next, version: "3" }])
        await Bun.write(
          join(directory, `pack-${definition.version}.ts`),
          `export function createPack(){return ${JSON.stringify(definition)}}`,
        );
      const application = async (version: string) => {
        const app = await hostedApplication({
          database,
          modulePath: join(directory, `pack-${version}.ts`),
          watch: false,
          coordinateReleases: true,
          settings: () => ({ origin, revision: "same-artifact-revision" }),
        });
        applications.push(app);
        return app;
      };
      const { activateRelease, prepareRelease, releaseStatus } = await import(
        "./releases/activation"
      );
      const before = await application("1");
      const firstCandidate = (
        await (await before.fetch(new Request(new URL("/readyz", origin)))).json()
      ).candidate;
      await activateRelease(database, {
        namespace,
        generation: firstCandidate.generation,
        expectedGeneration: null,
      });
      const prepared = (await releaseStatus(database, namespace)).active;
      if (!prepared) throw new Error("Missing prepared model");
      await expect(
        prepareRelease(database, { ...firstCandidate, revision: "changed" }, prepared.modelDigest),
      ).rejects.toMatchObject({ code: "release_candidate_conflict" });
      await upgradePack({
        database,
        modulePath: join(directory, "pack-2.ts"),
        expectedVersion: "1",
        backfills: [{ entity: "item", field: "count", value: 0 }],
      });
      const after = await application("2");
      const secondCandidate = (
        await (await after.fetch(new Request(new URL("/readyz", origin)))).json()
      ).candidate;
      expect(secondCandidate.revision).toBe(firstCandidate.revision);
      expect(secondCandidate.generation).not.toBe(firstCandidate.generation);
      await activateRelease(database, {
        namespace,
        generation: secondCandidate.generation,
        expectedGeneration: firstCandidate.generation,
      });
      await expect(
        activateRelease(database, {
          namespace,
          generation: firstCandidate.generation,
          expectedGeneration: secondCandidate.generation,
        }),
      ).rejects.toMatchObject({ code: "release_schema_changed" });
      expect((await releaseStatus(database, namespace)).active?.version).toBe("2");
      await expect(application("3")).rejects.toMatchObject({ code: "release_schema_changed" });
      expect((await after.fetch(new Request(new URL("/readyz", origin)))).status).toBe(200);
      const current = createRuntime(after.initialPack, {
        scope: crypto.randomUUID(),
        grants: ["create_item"],
      });
      expect(await current.invoke("create_item", { name: "Still active", count: 1 })).toMatchObject(
        { ok: true },
      );
    } finally {
      await Promise.all(applications.map((app) => app.close()));
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
