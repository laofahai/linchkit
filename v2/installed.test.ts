import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "./core";
import { installedPack } from "./installed";
import { createDatabase } from "./storage/database";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!url)(
  "one installed pack reads two different hosts through the same public contract",
  async () => {
    if (!url) throw new Error("Dedicated test database required");
    const database = createDatabase(url);
    const directory = await mkdtemp(join(tmpdir(), "linchkit-application-"));
    try {
      const path = join(directory, "pack.ts");
      await writeFile(
        path,
        `
      export function createPack({ hostFor }) {
        return { name:"Readings", version:"1", operations:[{
          name:"read_level", title:"Read level", description:"Read the recorded level",
          input: {name:"id",label:"Record"},
          outputSchema:{type:"object",additionalProperties:false,properties:{level:{type:"integer",title:"Level"}},required:["level"]},
          async inspect(actor,id){
            const record = await hostFor(actor.scope)?.read(Number(id));
            return record ? {record:id,summary:"Reading",findings:[], output:{level:record.level}} : null;
          }
        }]};
      }
    `,
      );
      for (const [scope, level] of [
        ["north", 10],
        ["south", 75],
      ] as const) {
        const reader = {
          async describe() {
            return [];
          },
          async read(id: number) {
            return id === 1 ? { level } : null;
          },
        };
        const pack = await installedPack(database, path, { scope, reader });
        const invoke = (organization: string) =>
          createRuntime(pack, { scope: organization, grants: ["read_level"] }).invoke(
            "read_level",
            { id: "1" },
          );
        expect(await invoke(scope)).toMatchObject({ ok: true, report: { output: { level } } });
        expect(await invoke(scope === "north" ? "south" : "north")).toMatchObject({
          ok: false,
          error: "record_unavailable",
        });
      }
    } finally {
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
