import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { Login } from "./login";

await build({ configFile: fileURLToPath(new URL("./vite.config.ts", import.meta.url)) });
const template = await Bun.file(new URL("../web/dist/sign-in.html", import.meta.url)).text();
const marker = '<div id="sign-in"></div>';
if (!template.includes(marker)) throw new Error("Missing sign-in build placeholder");
for (const status of [200, 401, 429]) {
  const html = template.replace(
    marker,
    renderToStaticMarkup(<Login action="/api/sign-in" status={status} />),
  );
  await Bun.write(new URL(`../web/dist/sign-in-${status}.html`, import.meta.url), html);
}
