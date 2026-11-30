import { expect, test } from "bun:test";
import { createDatabase } from "../storage/database";
import { migrateDatabase } from "../storage/migrate";
import { githubBuildSource } from "./github";
import { createReleaseVerifier } from "./verify";

const revision = "a".repeat(40);
const workflow = {
  id: 93,
  workflow_id: 71,
  head_sha: revision,
  status: "completed",
  conclusion: "success",
  event: "push",
  repository: { full_name: "test/runtime" },
  head_repository: { full_name: "test/runtime" },
};

function source(fields?: Partial<typeof workflow>) {
  return githubBuildSource({
    repository: "test/runtime",
    workflowId: "71",
    fetch: (async (input) => {
      expect(String(input)).toBe("https://api.github.com/repos/test/runtime/actions/runs/93");
      return Response.json({ ...workflow, ...fields });
    }) as typeof fetch,
  });
}

test("GitHub receipt only accepts the configured repository, workflow and successful push", async () => {
  expect(await source().successfulRun("93")).toMatchObject({ revision, run: "93" });
  for (const overrides of [
    { workflow_id: 72 },
    { conclusion: "failure" },
    { event: "pull_request" },
    { head_repository: { full_name: "fork/runtime" } },
    { id: 199 },
  ])
    expect(await source(overrides).successfulRun("93")).toBeNull();
});

const databaseUrl = process.env.LINCHKIT_V2_TEST_DATABASE_URL;
test.skipIf(!databaseUrl)(
  "release proof requires matching running revision before saving one receipt",
  async () => {
    if (!databaseUrl) throw new Error("Dedicated integration database required");
    const database = createDatabase(databaseUrl);
    try {
      await migrateDatabase(database);
      const scope = crypto.randomUUID();
      const input = { actor: "release-operator", run: "93", scope };
      const mismatch = createReleaseVerifier({
        database,
        buildSource: source(),
        revision: "b".repeat(40),
        version: "2",
      });
      expect(await mismatch.verify(input)).toBeNull();
      const verifier = createReleaseVerifier({
        database,
        buildSource: source(),
        revision,
        version: "2",
      });
      const receipt = await verifier.verify(input);
      expect(receipt).toMatchObject({
        scope,
        revision,
        actor: input.actor,
        buildRun: "93",
        version: "2",
      });
      expect(await verifier.verify({ ...input, actor: "another-operator" })).toEqual(receipt);

      const differentPackVersion = createReleaseVerifier({
        database,
        buildSource: source(),
        revision,
        version: "3",
      });
      expect(await differentPackVersion.verify(input)).toBeNull();
      expect(await verifier.verify(input)).toEqual(receipt);

      const differentlyIdentifiedRun = createReleaseVerifier({
        database,
        revision,
        version: "2",
        buildSource: {
          async successfulRun() {
            return { revision, run: "94", url: "https://example.com/builds/94" };
          },
        },
      });
      expect(
        await differentlyIdentifiedRun.verify({ ...input, scope: crypto.randomUUID() }),
      ).toBeNull();
    } finally {
      await database.close();
    }
  },
);
