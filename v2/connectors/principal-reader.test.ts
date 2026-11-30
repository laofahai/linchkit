import { expect, test } from "bun:test";
import type { Actor } from "../core";
import { odooReader } from "./odoo";

test("record reads and searches follow the current host principal and live record rules", async () => {
  const actor: Actor = {
    kind: "agent",
    scope: "store",
    id: "delegation",
    principalId: "owner",
    grants: [],
  };
  const rpcUsers: string[] = [];
  let denied = false;
  let outage = false;
  const reader = odooReader({
    url: "http://localhost",
    database: "fixture",
    model: "res.partner.category",
    username: "metadata-only",
    apiKey: "fixture-metadata",
    allowedFields: ["name"],
    credentials: ({ principalId }) =>
      principalId === "owner" ? { username: "owner", apiKey: "fixture-owner" } : undefined,
    async fetch(_url, init) {
      const {
        id,
        params: { service, args },
      } = JSON.parse(String(init.body));
      if (service === "common") {
        rpcUsers.push(args[1]);
        return Response.json({ id, result: 42 });
      }
      expect(args.slice(1, 5)).toEqual([
        42,
        "fixture-owner",
        "res.partner.category",
        "search_read",
      ]);
      if (outage) throw new Error("host offline");
      if (denied)
        return Response.json({ id, error: { data: { name: "odoo.exceptions.AccessError" } } });
      if (args[6].limit === 5) {
        expect(args[5]).toEqual([[["name", "ilike", "north"]]]);
        expect(args[6].fields).toEqual(["id", "name"]);
      }
      return Response.json({ id, result: [{ id: 8, name: "North", hidden: "unexposed" }] });
    },
  });
  if (!reader.searchFor || !reader.readFor) throw new Error("Missing principal readers");
  const query = { field: "name", text: "north", limit: 5 };
  expect(await reader.read(8)).toBeNull();
  expect(await reader.readFor({ ...actor, principalId: undefined }, 8)).toBeNull();
  expect(await reader.searchFor({ ...actor, principalId: "missing" }, query)).toEqual([]);
  await expect(reader.searchFor(actor, { ...query, field: "hidden" })).rejects.toThrow();
  await expect(reader.searchFor(actor, { ...query, limit: 21 })).rejects.toThrow();
  expect(rpcUsers).toEqual([]);
  expect(await reader.readFor(actor, 8)).toEqual({ name: "North" });
  expect(await reader.searchFor(actor, query)).toEqual([{ id: 8, label: "North" }]);
  denied = true;
  expect(await reader.readFor(actor, 8)).toBeNull();
  expect(await reader.searchFor(actor, query)).toEqual([]);
  expect(rpcUsers).toEqual(["owner", "owner", "owner", "owner"]);
  outage = true;
  await expect(reader.searchFor(actor, query)).rejects.toThrow("host offline");
});
