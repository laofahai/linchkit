import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DefinitionModules } from "./frontend/definition-modules";

const composition = {
  version: "7.0.0",
  generation: "active",
  modules: [
    { id: "base", version: "7.0.0" },
    { id: "inspection", version: "2.4.0" },
  ],
  sources: { "entities.material.fields.batch": { id: "inspection", version: "2.4.0" } },
};

function renderModules(data: typeof composition | null) {
  const client = new QueryClient();
  const scope = "org/owner/admin";
  const revision = "active";
  client.setQueryData(["model-composition", scope, revision], data);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(DefinitionModules, { scope, revision }),
    }),
  );
}

test("application definition shows installed module versions and the declaration source", () => {
  const html = renderModules(composition);
  expect(html).toContain("模块组成");
  expect(html).toContain("inspection");
  expect(html).toContain("2.4.0");
  expect(html).toContain("entities.material.fields.batch");
});

test("application definition omits module metadata if unavailable or from another generation", () => {
  expect(renderModules(null)).toBe("");
  expect(renderModules({ ...composition, generation: "stale" })).toBe("");
});
