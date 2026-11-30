import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [target, mode = "action", ...extra] = process.argv.slice(2);
const templates = new Map([
  ["action", "pack.ts"],
  ["native", "native.ts"],
  ["workflow", "workflow.ts"],
  ["receiving", "receiving.ts"],
  ["host", "host.ts"],
  ["extension", "extension.ts"],
]);
const template = templates.get(mode);
if (!target || !template || extra.length) {
  console.error(
    "Usage: bun v2/scaffold.ts <directory> [native|host|extension|workflow|receiving|action]",
  );
  process.exit(2);
}
const directory = resolve(target);
const model = join(directory, "pack.ts");
await mkdir(directory, { recursive: true });
await copyFile(new URL(`./templates/${template}`, import.meta.url), model, constants.COPYFILE_EXCL);
const runtimeRoot = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const guide = (await readFile(new URL("./templates/AGENTS.md", import.meta.url), "utf8"))
  .replaceAll("{{runtimeRoot}}", runtimeRoot)
  .replaceAll("{{appArgument}}", `'${directory.replaceAll("'", "'\\''")}'`);
await writeFile(join(directory, "AGENTS.md"), guide, { flag: "wx" }).catch((error: unknown) => {
  if ((error as { code?: string }).code !== "EEXIST") throw error;
});
console.log(model);
