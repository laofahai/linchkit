import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostedHandler } from "../hosted";
import { createIdentityStore, sessionCookie } from "../identity";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { installedHost } from "./installed";

test("host configuration rejects ambiguous or malformed providers", async () => {
  expect(await installedHost({})).toBeUndefined();
  await expect(installedHost({ LINCHKIT_HOST_MODULE: "reader.ts" })).rejects.toThrow("absolute");
  await expect(
    installedHost({ LINCHKIT_HOST_MODULE: "/reader.ts", LINCHKIT_ODOO_FIELDS: "title" }),
  ).rejects.toThrow("either");
  const folder = await mkdtemp(join(tmpdir(), "invalid-host-"));
  try {
    const path = join(folder, "reader.ts");
    await Bun.write(
      path,
      "export const createHostProvider = () => ({ scope: 'valid', reader: {} });",
    );
    await expect(installedHost({ LINCHKIT_HOST_MODULE: path })).rejects.toThrow(
      "Invalid host provider",
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

const databaseUrl = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)(
  "independently installed inventory host serves only its authorized organization",
  async () => {
    if (!databaseUrl) throw new Error("Dedicated integration database required");
    const scope = `inventory-${crypto.randomUUID()}`;
    const directory = await mkdtemp(join(tmpdir(), "inventory-host-"));
    const hostCalls: string[] = [];
    const fields = [{ name: "on_hand", label: "On hand", type: "integer", required: true }];
    const inventory = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname;
        hostCalls.push(path);
        return Response.json(
          path === "/fields" ? fields : path === "/bins/17" ? { on_hand: 4 } : null,
        );
      },
    });
    const database = createDatabase(databaseUrl);
    try {
      const path = join(directory, "inventory.ts");
      await Bun.write(
        path,
        `
      const base = ${JSON.stringify(inventory.url.origin)};
      const get = async (path) => (await fetch(new URL(path, base))).json();
      export function createHostProvider() {
        return { scope: ${JSON.stringify(scope)}, reader: {
          describe: () => get("/fields"), read: (id) => get("/bins/" + id),
        }};
      }
    `,
      );
      const host = await installedHost({ LINCHKIT_HOST_MODULE: path });
      const origin = new URL("http://localhost");
      await migrateDatabase(database);
      const identity = createIdentityStore(database.orm);
      const handle = hostedHandler({
        database,
        pack: { name: "Inventory", version: "1", operations: [] },
        origin,
        revision: "test",
        host,
      });
      async function session(organization: string, username: string, grants: string[]) {
        const account = { organization, username, password: crypto.randomUUID() };
        await identity.bootstrap({ ...account, grants });
        const credential = await identity.signIn(account);
        if (!credential) throw new Error("Test login failed");
        return sessionCookie(credential, { origin }).split(";")[0] ?? "";
      }
      function query(path: string, cookie: string) {
        return handle(new Request(new URL(`/api/host/${path}`, origin), { headers: { cookie } }));
      }
      const authorized = await session(scope, "reader", ["host_read"]);
      expect(await (await query("model", authorized)).json()).toEqual(fields);
      expect(await (await query("records/17", authorized)).json()).toEqual({ on_hand: 4 });
      const other = await session(`other-${crypto.randomUUID()}`, "reader", ["host_read"]);
      const noGrant = await session(scope, "observer", []);
      for (const cookie of [other, noGrant]) {
        for (const item of ["model", "records/17"])
          expect((await query(item, cookie)).status).toBe(404);
      }
      expect(hostCalls).toEqual(["/fields", "/bins/17"]);
    } finally {
      await Promise.all([
        inventory.stop(true),
        database.close(),
        rm(directory, { recursive: true, force: true }),
      ]);
    }
  },
);
