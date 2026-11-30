import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

async function sql(s: string) {
  const proc = Bun.spawn(
    [
      "docker",
      "exec",
      "-i",
      "linch-field-check-zrxdag",
      "psql",
      "-XAtq",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
    ],
    { stdin: new Blob([s]), stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, rc] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (rc) throw Error(err.trim());
  return out.trim();
}
const migration = (file: string) => readFileSync("migrations/" + file + ".sql", "utf8");
const quote = (v: string) => "'" + v.replaceAll("'", "''") + "'";
await sql(migration("0000_base"));
await sql(
  "insert into items select n,'p'||n,'1.25' from generate_series(1,200) n; insert into items values(201,'bad','unknown'); insert into approvals values(1,1,1,'4.50','pending')",
);
let dual = false,
  active = 1;
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const data = await req.json();
    const { id, version } = data;
    if (!Number.isSafeInteger(id)) return new Response("", { status: 400 });
    if (version === 2 && active < 2) return new Response("", { status: 409 });
    if (version === 1 && (!/^\d{1,5}\.\d{2}$/.test(data.price) || typeof data.name !== "string"))
      return new Response("", { status: 422 });
    if (
      version === 2 &&
      (!Number.isSafeInteger(data.cents) ||
        data.cents < 0 ||
        data.cents > 9999999 ||
        typeof data.title !== "string")
    )
      return new Response("", { status: 422 });
    const cents = version === 1 ? Number(data.price.replace(".", "")) : data.cents;
    const price = version === 1 ? data.price : (cents / 100).toFixed(2);
    await sql(
      "insert into items(id,label,legacy" +
        (dual ? ",cents" : "") +
        ") values(" +
        id +
        "," +
        quote(data.name ?? data.title) +
        "," +
        quote(price) +
        (dual ? "," + cents : "") +
        ")",
    );
    return new Response("ok");
  },
});
const post = (body: object) =>
  fetch(api.url, { method: "POST", body: JSON.stringify(body) }).then((r) => r.status);
let go = true;
let count = 0;
const writer = (async () => {
  while (go) {
    assert.equal(await post({ id: 500 + count, version: 1, name: "old", price: "2.75" }), 200);
    count++;
  }
})();
try {
  while (count < 2) await Bun.sleep(10);
  await sql(migration("0001_expand"));
  dual = true;
  await assert.rejects(sql(migration("0002_enforce")), /null/i);
  const start = count;
  const backfill =
    "update items set cents=(legacy::numeric*100)::integer where cents is null and legacy ~ '^[0-9]+[.][0-9]{2}$'";
  await sql(backfill + " and id<=100");
  await sql(backfill);
  assert.equal(await sql("select string_agg(id::text,',') from items where cents is null"), "201");
  await sql("update items set legacy='3.20',cents=320 where id=201");
  await sql(backfill);
  await sql(migration("0002_enforce"));
  active = 2;
  assert.equal(await post({ version: 2, id: 301, title: "new", cents: 625 }), 200);
  const resume =
    "with claimed as (update approvals set status='done' where id=1 and model=1 and status='pending' returning target,value) update items set legacy=claimed.value,cents=(claimed.value::numeric*100)::int from claimed where items.id=claimed.target returning items.id";
  assert.equal(await sql(resume), "1");
  assert.equal(await sql(resume), "");
  active = 1;
  assert.equal(await post({ version: 2, id: 302, title: "new", cents: 625 }), 409);
  assert.equal(await post({ version: 1, id: 303, name: "after rollback", price: "1.20" }), 200);
  go = false;
  await writer;
  assert.equal(
    await sql("select count(*) from items where cents is distinct from (legacy::numeric*100)::int"),
    "0",
  );
  assert.equal(await sql("select legacy from items where id=301"), "6.25");
  assert.equal(await sql("select cents from items where id=1"), "450");
  assert.equal(await sql("select count(*) from items where id>=500"), String(count));
  assert(count > start);
  console.log(
    JSON.stringify({
      db: await sql("show server_version"),
      baseRows: 201,
      successfulConcurrentV1: count,
      writesSinceExpand: count - start,
      invalidRowsFound: 1,
      conversionMismatches: 0,
      resumeApplied: 1,
      replayApplied: 0,
      v2VisibleFromV1: "6.25",
      activeAfterRollback: active,
    }),
  );
} finally {
  go = false;
  await writer;
  api.stop();
}
