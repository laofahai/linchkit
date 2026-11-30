import { expect, test } from "bun:test";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createRuntime, type IndustryPack, type Runtime } from "./core";
import { hostedApplication } from "./hosted-application";
import { createIdentityStore } from "./identity";
import { modelPrecondition } from "./model-precondition";
import { createPackReloader } from "./pack-reload";
import { createDatabase, type Database } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
const sdk = new URL("./sdk.ts", import.meta.url).href;

test("an invalid dependency update keeps the existing composed model active", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lk-composition-reload-"));
  const entry = join(directory, "pack.ts");
  const module = join(directory, "extra.ts");
  const activated: IndustryPack[] = [];
  const rejected = Promise.withResolvers<Error>();
  let watcher: Awaited<ReturnType<typeof createPackReloader>> | undefined;
  try {
    await Bun.write(
      entry,
      `
      import { composePack } from ${JSON.stringify(sdk)};
      import { extra } from './extra';
      export function createPack() {
        return composePack({ name: 'base', version: '1.0.0', operations: [{
          name: 'check_inventory', title: 'Check inventory', description: 'Return availability',
          inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
          async execute() { return { record: 'inventory', summary: 'Available', findings: [] }; },
        }] }, [extra]);
      }
    `,
    );
    await Bun.write(module, "export const extra = { id: 'quality', version: '1.0.0' };");
    watcher = await createPackReloader({
      database: {} as Database,
      modulePath: entry,
      onActivate: (pack) => {
        activated.push(pack);
      },
      onError: (error) => rejected.resolve(error),
    });
    await Bun.write(
      `${module}.new`,
      "export const extra = { id: 'quality', version: '2.0.0', dependencies: { missing: '^1.0.0' } };",
    );
    await rename(`${module}.new`, module);
    const rejection = await Promise.race([rejected.promise, Bun.sleep(3000).then(() => undefined)]);
    expect(rejection).toBeInstanceOf(Error);
    expect(activated.map((pack) => pack.composition?.modules.at(-1)?.version)).toEqual(["1.0.0"]);
    const pack = activated[0];
    if (!pack) throw new Error("No active model");
    expect(
      await createRuntime(pack, { scope: "fixture", grants: ["check_inventory"] }).invoke(
        "check_inventory",
        {},
      ),
    ).toMatchObject({ ok: true, report: { summary: "Available" } });
  } finally {
    await watcher?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test.skipIf(!url)(
  "installed modules add governed fields, rules, and panels across entry points",
  async () => {
    if (!url) throw new Error("Dedicated test database required");
    const directory = await mkdtemp(join(tmpdir(), "lk-composition-"));
    const database = createDatabase(url);
    const namespace = `inventory_${crypto.randomUUID().slice(0, 8)}`;
    const password = `test-${crypto.randomUUID()}`;
    const entry = join(directory, "pack.ts");
    const extension = join(directory, "quality.ts");
    const create = "create_asset";
    const read = "read_asset";
    const secretGrant = "inventory.quality";
    let application: Awaited<ReturnType<typeof hostedApplication>> | undefined;
    const mcp = new Client({ name: "inventory-fixture", version: "1" });
    const web = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => application?.fetch(request) ?? new Response(null, { status: 503 }),
    });
    const request = (path: string, init?: RequestInit) =>
      fetch(new URL(path, web.url), { ...init, redirect: "manual" });
    const post = (path: string, body: object, headers: Record<string, string> = {}) =>
      request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: web.url.origin, ...headers },
        body: JSON.stringify(body),
      });
    try {
      await migrateDatabase(database);
      const identity = createIdentityStore(database.orm);
      await identity.bootstrap({
        organization: namespace,
        username: "admin",
        password,
        grants: [create, read, secretGrant],
      });
      await identity.bootstrap({
        organization: namespace,
        username: "reader",
        password,
        role: "member",
        grants: [create, read],
      });
      await Bun.write(
        join(directory, "inventory.ts"),
        `export const inventory = ${JSON.stringify({
          name: "Inventory",
          namespace,
          version: "1.0.0",
          entities: [
            {
              name: "asset",
              title: "Asset",
              source: { kind: "native" },
              fields: { quantity: { type: "integer", title: "Quantity", required: true } },
            },
          ],
        })};`,
      );
      await Bun.write(extension, "export const modules = [];");
      await Bun.write(
        entry,
        `
      import { composePack } from ${JSON.stringify(sdk)};
      import { inventory } from './inventory';
      import { modules } from './quality';
      export function createPack() { return composePack(inventory, modules); }
    `,
      );
      application = await hostedApplication({
        database,
        modulePath: entry,
        watch: true,
        settings: () => ({ origin: web.url, revision: "test" }),
      });
      const login = async (username: string) => {
        const response = await request("/api/sign-in", {
          method: "POST",
          headers: { origin: web.url.origin },
          body: new URLSearchParams({ organization: namespace, username, password }),
        });
        const cookie = response.headers.get("set-cookie")?.split(";")[0];
        if (!cookie || response.status !== 303) throw new Error("Fixture sign-in failed");
        return { cookie };
      };
      const admin = await login("admin");
      const member = await login("reader");
      const model = async (
        headers: Record<string, string>,
      ): Promise<{
        version: string;
        generation?: string;
        operations: Runtime["catalog"];
      }> => (await request("/api/model", { headers })).json();
      const before = await model(admin);
      const old = await post(
        `/api/actions/${create}`,
        { quantity: 1 },
        { ...admin, ...modelPrecondition(before) },
      );
      expect(old.status).toBe(200);
      const oldRecord = (await old.json()).report.record;
      const quality = {
        id: "quality",
        version: "1.0.0",
        dependencies: { [namespace]: "^1.0.0" },
        fields: [
          {
            entity: "asset",
            fields: { inspection: { title: "Inspection lot", type: "string" } },
            access: { inspection: { read: [secretGrant], write: [secretGrant] } },
          },
        ],
        rules: [{ id: "minimum_quantity", entity: "asset", field: "quantity", minimum: 2 }],
        panels: [{ id: "quality", entity: "asset", title: "Quality", fields: ["inspection"] }],
      };
      async function applyModules(modules: readonly unknown[], prior?: string) {
        await Bun.write(`${extension}.new`, `export const modules = ${JSON.stringify(modules)};`);
        await rename(`${extension}.new`, extension);
        for (let attempt = 0; attempt < 75; attempt++) {
          const current = await model(admin);
          if (current.generation !== prior) return current;
          await Bun.sleep(40);
        }
        throw new Error("Expected a new model generation");
      }
      const after = await applyModules([quality], before.generation);
      expect(after.generation).not.toBe(before.generation);
      const composition = await request("/api/model/composition", { headers: admin });
      expect(await composition.json()).toMatchObject({
        modules: [
          { id: namespace, version: "1.0.0" },
          { id: "quality", version: "1.0.0" },
        ],
        sources: { "entities.asset.fields.inspection": { id: "quality", version: "1.0.0" } },
      });
      expect((await request("/api/model/composition", { headers: member })).status).toBe(403);
      expect(
        (await request(`/api/views/${read}?id=${oldRecord}`, { headers: member })).status,
      ).toBe(200);
      const privateRead = after.operations.find((op) => op.name === read);
      expect(privateRead?._meta?.["linchkit/entity"]?.recordPanels?.[0]?.id).toBe("quality");
      const publicRead = (await model(member)).operations.find((op) => op.name === read);
      expect(publicRead?.outputSchema?.properties).not.toHaveProperty("inspection");
      expect(publicRead?._meta?.["linchkit/entity"]?.recordPanels).toBeUndefined();
      const actionHeaders = { ...admin, ...modelPrecondition(after) };
      expect((await post(`/api/actions/${create}`, { quantity: 1 }, actionHeaders)).status).toBe(
        400,
      );
      expect(
        (
          await post(
            `/api/actions/${create}`,
            { quantity: 2 },
            { ...admin, ...modelPrecondition(before) },
          )
        ).status,
      ).toBe(409);
      const saved = await post(
        `/api/actions/${create}`,
        { quantity: 2, inspection: "L7" },
        actionHeaders,
      );
      expect(saved.status).toBe(200);
      const id = (await saved.json()).report.record;
      const memberRecord = await request(`/api/views/${read}?id=${id}`, { headers: member });
      expect((await memberRecord.json()).report.output).toEqual({ id, quantity: 2 });
      expect(
        (await post(`/api/actions/${create}`, { quantity: 2, inspection: "L8" }, member)).status,
      ).toBe(400);
      const issued = await post(
        "/api/delegations",
        { grants: [read, secretGrant], ttlSeconds: 300 },
        admin,
      );
      expect(issued.status).toBe(201);
      const { token } = await issued.json();
      expect(typeof token).toBe("string");
      const env = { LINCHKIT_URL: web.url.origin, LINCHKIT_TOKEN: token };
      const cli = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          new URL("./cli.ts", import.meta.url).pathname,
          read,
          "--id",
          id,
        ],
        {
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await cli.exited).toBe(0);
      expect((await new Response(cli.stdout).json()).report.output).toEqual({
        id,
        quantity: 2,
        inspection: "L7",
      });
      await mcp.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["--no-env-file", new URL("./mcp.ts", import.meta.url).pathname],
          env,
        }),
      );
      await mcp.listTools();
      const tool = await mcp.callTool({ name: read, arguments: { id } });
      expect(
        JSON.parse((tool.content as { text: string }[])[0]?.text ?? "null").report.output,
      ).toEqual({ id, quantity: 2, inspection: "L7" });

      const retired = await applyModules([], after.generation);
      const retiredRead = retired.operations.find((op) => op.name === read);
      expect(retiredRead?._meta?.["linchkit/entity"]?.recordPanels).toBeUndefined();
      const retiredRecord = await request(`/api/views/${read}?id=${id}`, { headers: admin });
      expect((await retiredRecord.json()).report.output).toEqual({ id, quantity: 2 });
      const retiredModules = await request("/api/model/composition", { headers: admin });
      expect((await retiredModules.json()).modules).toEqual([{ id: namespace, version: "1.0.0" }]);
      await application.close();
      application = await hostedApplication({
        database,
        modulePath: entry,
        watch: true,
        settings: () => ({ origin: web.url, revision: "test" }),
      });
      const restarted = await model(admin);
      const returned = await applyModules([quality], restarted.generation);
      expect(
        returned.operations.find((op) => op.name === read)?.outputSchema?.properties,
      ).toHaveProperty("inspection");
      const returnedRecord = await request(`/api/views/${read}?id=${id}`, { headers: admin });
      expect((await returnedRecord.json()).report.output).toEqual({
        id,
        quantity: 2,
        inspection: "L7",
      });
    } finally {
      await mcp.close();
      await web.stop(true);
      await application?.close();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);
