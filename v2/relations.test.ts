import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostProvider } from "./connectors/installed";
import { createRuntime } from "./core";
import { hostedHandler } from "./hosted";
import { createIdentityStore, sessionCookie } from "./identity";
import { installedPack } from "./installed";
import { createDatabase } from "./storage/database";
import { migrateDatabase } from "./storage/migrate";

const url = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!url)(
  "cross-store reference permissions are rechecked on create, read, list and selection",
  async () => {
    if (!url) throw new Error("Dedicated database required");
    const db = createDatabase(url);
    const dir = await mkdtemp(join(tmpdir(), "lk-rel-test-"));
    const scope = crypto.randomUUID();
    const origin = new URL("http://localhost:3955");
    let visible = true;
    let down = false;
    let label = "First host label";
    let reads = 0;
    const host: HostProvider = {
      scope,
      reader: {
        async describe() {
          return [{ name: "name", type: "string", required: true, label: "Category" }];
        },
        async read() {
          throw new Error("Shared service identity must never read customer records");
        },
        async readFor(actor, id) {
          reads++;
          expect(actor.scope).toBe(scope);
          if (down) throw new Error("unreachable");
          return [19, 20].includes(id) && visible ? { name: label } : null;
        },
        async searchFor(actor, query) {
          expect(actor.scope).toBe(scope);
          expect(query).toEqual({ field: "name", text: "First", limit: 20 });
          return visible ? [{ id: 19, label }] : [];
        },
      },
    };
    const native = {
      name: "note",
      title: "Note",
      source: { kind: "native" },
      fields: { body: { type: "string", title: "Note", required: true } },
    };
    const entity = {
      name: "category",
      title: "Category",
      source: { kind: "host", mapping: { label: "name" } },
      fields: { label: { type: "string", title: "Name", required: true } },
    };
    const relation = {
      from: "note",
      field: "category_id",
      to: "category",
      labelField: "label",
      title: "Customer category",
    };
    async function install(name: string, entities: unknown[], relations: unknown[]) {
      const path = join(await mkdtemp(join(dir, name)), "pack.ts");
      await Bun.write(
        path,
        `export const createPack = () => (${JSON.stringify({ name: "rel", namespace: "rel", version: name, entities, relations })})`,
      );
      return installedPack(db, path, host);
    }
    try {
      await migrateDatabase(db);
      const v1 = await install("prior", [native], []);
      const prior = await createRuntime(v1, { scope, grants: ["create_note"] }).invoke(
        "create_note",
        { body: "Older record" },
      );
      if (!prior.ok) throw Error("Old record not created");
      const linked = {
        ...native,
        fields: {
          ...native.fields,
          category_id: { type: "integer", title: "Category", required: true, minimum: 1 },
        },
      };
      const pack = await install("current", [linked, entity], [relation]);
      const handler = hostedHandler({ database: db, host, pack, origin, revision: "test" });
      const identity = createIdentityStore(db.orm, origin);
      async function login(user: string, grants: string[]) {
        const input = { organization: scope, username: user, password: crypto.randomUUID() };
        await identity.bootstrap({ ...input, grants });
        const c = await identity.signIn(input);
        if (!c) throw Error("Login failed");
        return sessionCookie(c, { origin }).split(";")[0] ?? "";
      }
      const full = await login("full", ["read_category", "read_note", "create_note"]);
      const limited = await login("limited", ["read_note", "create_note"]);
      const readOnly = await login("viewer", ["read_category", "read_note"]);
      const call = (path: string, cookie: string, body?: unknown) =>
        handler(
          new Request(new URL(path, origin), {
            headers: { cookie, origin: origin.origin, "content-type": "application/json" },
            method: body ? "POST" : "GET",
            body: body ? JSON.stringify(body) : undefined,
          }),
        );
      const find = "/api/relations/create_note/category_id?q=First";
      expect(await (await call(find, full)).json()).toEqual({ options: [{ id: 19, label }] });
      for (const c of [limited, readOnly]) expect((await call(find, c)).status).toBe(404);
      const write = (cookie: string) =>
        call("/api/actions/create_note", cookie, { body: "Local note", category_id: 19 });
      const response = await (await write(full)).json();
      expect(response.ok).toBe(true);
      expect(response.report.output.category_id_label).toBe(label);
      const detail = `/api/views/read_note?id=${response.report.record}`;
      const old = await (await call(`/api/views/read_note?id=${prior.report.record}`, full)).json();
      expect(old.report.relations[0].status).toBe("unset");
      label = "Renamed on host";
      expect((await (await call(detail, full)).json()).report.output.category_id_label).toBe(label);
      const n = reads;
      const denied = await (await call(detail, limited)).json();
      expect(denied.report.output).toEqual({ id: response.report.record, body: "Local note" });
      expect(denied.report.relations).toEqual([
        { field: "category_id", title: "Customer category", status: "unavailable" },
      ]);
      expect((await write(limited)).status).toBe(404);
      expect(reads).toBe(n);
      visible = false;
      expect(await (await call(find, full)).json()).toEqual({ options: [] });
      expect((await call("/api/views/read_category?id=19", full)).status).toBe(404);
      expect((await (await call(detail, full)).json()).report).toEqual(denied.report);
      expect((await write(full)).status).toBe(404);
      down = true;
      expect((await write(full)).status).toBe(503);
      expect((await (await call(detail, full)).json()).report.relations[0].status).toBe(
        "unreachable",
      );
      const list = await (await call("/api/collections/read_note", full)).json();
      expect(list.records).toHaveLength(2);
      expect(
        list.records.every(
          (r: Record<string, unknown>) => !("category_id" in r) && !("category_id_label" in r),
        ),
      ).toBe(true);
      down = false;
      const editable = await install(
        "editable",
        [
          {
            ...linked,
            workflow: {
              field: "state",
              title: "State",
              initial: "draft",
              states: ["draft", "sent"],
              transitions: [{ name: "submit_note", title: "Submit", from: "draft", to: "sent" }],
              edit: { name: "amend_note", title: "Amend", states: ["draft"] },
            },
          },
          entity,
        ],
        [relation],
      );
      const writer = createRuntime(editable, {
        scope,
        id: "session",
        kind: "session",
        principalId: "owner",
        grants: ["amend_note", "read_category", "read_note"],
      });
      const id = response.report.record;
      expect(await writer.invoke("amend_note", { id, revision: 0, category_id: 19 })).toMatchObject(
        { error: "record_unavailable" },
      );
      const amended = await writer.invoke("amend_note", {
        id,
        revision: 0,
        body: "Corrected locally",
      });
      expect(amended).toMatchObject({
        ok: true,
        report: {
          output: { revision: 1, body: "Corrected locally" },
          relations: [{ status: "unavailable" }],
        },
      });
      visible = true;
      expect(await writer.invoke("read_note", { id })).toMatchObject({
        ok: true,
        report: { output: { category_id: 19, category_id_label: label, revision: 1 } },
      });
      const rebound = await writer.invoke("amend_note", { id, revision: 1, category_id: 20 });
      expect(rebound.ok).toBe(true);
      visible = false;
      const restrictedRead = await writer.invoke("read_note", { id });
      if (!restrictedRead.ok) throw new Error("Expected accessible local note");
      expect(restrictedRead.report.creationDifferences).toEqual([
        { field: "body", title: "Note", before: "Local note", now: "Corrected locally" },
      ]);
      await expect(
        install("invalid", [linked, entity], [{ ...relation, labelField: "unknown" }]),
      ).rejects.toThrow("Invalid native-to-host relation");
    } finally {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
