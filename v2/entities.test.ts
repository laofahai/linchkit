import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { odooReader } from "./connectors/odoo";
import { createRuntime } from "./core";
import { installedPack } from "./installed";
import { createDatabase } from "./storage/database";

test("installation compares all host entity mappings with one authorized metadata snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "linchkit-mappings-"));
  const database = createDatabase("postgres://localhost/unused");
  const path = join(directory, "pack.ts");
  try {
    const entity = {
      title: "Product",
      fields: {
        title: { type: "string", title: "Title", required: true },
        note: { type: "string", title: "Note" },
      },
      source: { kind: "host", mapping: { title: "name", note: "memo" } },
    };
    await Bun.write(
      path,
      `export const createPack = () => (${JSON.stringify({
        name: "catalog",
        version: "1",
        entities: ["product", "article"].map((name) => ({ ...entity, name })),
      })})`,
    );
    await expect(installedPack(database, path)).rejects.toThrow("configured host");
    let metadataCalls = 0;
    let fields: Record<string, { type: string; string: string }> = {
      name: { type: "char", string: "Name" },
      memo: { type: "text", string: "Notes" },
      hidden: { type: "integer", string: "Hidden" },
    };
    let name: string | null = "Wheel";
    const reader = odooReader({
      url: "https://odoo.example",
      database: "test",
      username: "test",
      apiKey: "test",
      model: "product.template",
      allowedFields: ["name", "memo", "hidden"],
      fetch: async (_url, init) => {
        const input = JSON.parse(String(init?.body));
        const { service, args } = input.params;
        let result: unknown;
        if (service === "common") result = 42;
        else if (args[4] === "fields_get") {
          metadataCalls++;
          result = fields;
        } else result = [{ name, memo: false, hidden: 180 }];
        return Response.json({ id: input.id, result });
      },
    });
    const host = { scope: "north", reader };
    const pack = await installedPack(database, path, host);
    expect(metadataCalls).toBe(1);
    const runtime = createRuntime(pack, {
      scope: "north",
      grants: ["read_product", "create_product"],
    });
    expect(runtime.catalog.map((op) => op.name)).toEqual(["read_product"]);
    expect(await runtime.invoke("read_product", { id: 1 })).toMatchObject({
      ok: true,
      report: { output: { id: 1, title: "Wheel" } },
    });
    const result = await runtime.invoke("read_product", { id: 1 });
    expect(result.ok && result.report.output).toEqual({ id: 1, title: "Wheel" });
    name = null;
    expect(await runtime.invoke("read_product", { id: 1 })).toEqual({
      ok: false,
      error: "invalid_output",
    });
    delete fields.memo;
    await expect(installedPack(database, path, host)).rejects.toThrow("Missing host field");
    fields = { ...fields, memo: { type: "many2one", string: "Notes" } };
    await expect(installedPack(database, path, host)).rejects.toThrow("Incompatible host field");
  } finally {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
