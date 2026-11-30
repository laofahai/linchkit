// Resume a retained, local receiving rehearsal without reseeding its records.
import assert from "node:assert/strict";
import { join } from "node:path";
import { odooReader } from "../../../v2/connectors/odoo";
import { hostedHandler } from "../../../v2/hosted";
import { identityPrincipals } from "../../../v2/identity/schema";
import { installedPack } from "../../../v2/installed";
import { createDatabase } from "../../../v2/storage/database";

const project = process.argv[2];
assert(project && /^lk-live-[a-f0-9-]+$/.test(project));
async function docker(args: string[], input?: string) {
  const child = Bun.spawn(["docker", ...args], {
    stdin: input ? new Blob([input]) : "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  assert.equal(status, 0);
  return output.trim();
}
const dbAddress = await docker(["port", project + "-db", "5432/tcp"]);
const odooAddress = await docker(["port", project + "-odoo", "8069/tcp"]);
assert(/^127\.0\.0\.1:\d+$/.test(dbAddress) && /^127\.0\.0\.1:\d+$/.test(odooAddress));
const database = createDatabase("postgres://odoo:lk-local-only@" + dbAddress + "/linchkit");
const model = '["warehouse_receiving","receiving_request"]';
assert(
  (
    await database.client`select 1 from linchkit_native_records where scope='warehouse' and model=${model} limit 1`
  ).length,
);
const users = await database.orm
  .select({
    id: identityPrincipals.id,
    username: identityPrincipals.username,
    organization: identityPrincipals.organization,
  })
  .from(identityPrincipals);
// Issue scoped RPC keys to the two original limited Odoo identities in this disposable rehearsal.
const hasOcb =
  (await docker([
    "exec",
    project + "-odoo",
    "sh",
    "-c",
    "if test -d /opt/ocb/addons; then echo yes; fi",
  ])) === "yes";
const issued = await docker(
  [
    "exec",
    "-i",
    project + "-odoo",
    "/usr/bin/odoo",
    "shell",
    ...(hasOcb ? ["--addons-path=/opt/ocb/addons,/opt/ocb/odoo/addons"] : []),
    "--db_host=db",
    "--db_user=odoo",
    "--db_password=lk-local-only",
    "-d",
    "legacy",
    "--no-http",
    "--log-level=error",
  ],
  `import datetime,json
keys={}
for name in ['warehouse','supervisor']:
    user=env['res.users'].search([('login','=',name)])
    user.ensure_one()
    keys[name]=env['res.users.apikeys'].with_user(user)._generate('rpc','Temporary LinchKit receiving rehearsal',datetime.datetime.now()+datetime.timedelta(hours=22))
env.cr.commit()
print('GENERATED='+json.dumps(keys))
`,
);
const marker = issued.split("\n").find((line) => line.startsWith("GENERATED="));
assert(marker);
const keys = JSON.parse(marker.slice(10));
const host = {
  scope: "warehouse",
  reader: odooReader({
    url: "http://" + odooAddress,
    database: "legacy",
    model: "res.partner.category",
    allowedFields: ["name"],
    username: "warehouse",
    apiKey: keys.warehouse,
    credentials(actor) {
      const user = users.find(
        (row) => row.id === actor.principalId && row.organization === actor.scope,
      );
      if (!user || !Object.hasOwn(keys, user.username)) return undefined;
      return { username: user.username, apiKey: keys[user.username] };
    },
  }),
};
const pack = await installedPack(
  database,
  join(import.meta.dir, "../../../v2/templates/receiving.ts"),
  host,
);
const port = Number(process.env.LK_RECEIVING_PORT ?? 3196);
assert(Number.isInteger(port) && port > 0 && port <= 65535);
const origin = new URL("http://127.0.0.1:" + port);
Bun.serve({
  hostname: origin.hostname,
  port,
  fetch: hostedHandler({
    database,
    host,
    pack,
    origin,
    revision: "receiving-local",
  }),
});
console.log("Receiving rehearsal is available at " + origin.origin);
