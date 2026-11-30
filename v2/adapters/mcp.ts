import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { ChannelClient } from "../channel-client";
import { isHostOperationName, isHostRequestKey } from "../host-attempt-receipt";

const receiptPrefix = "linchkit://app/host-attempts/";
const receiptTemplate = {
  uriTemplate: `${receiptPrefix}{operation}/{requestKey}`,
  name: "host_attempt_receipt",
  title: "Host action receipt",
  description: "Look up a previous host action by its operation name and original request key.",
  mimeType: "application/json",
};
const catalogUri = "linchkit://app/catalog";
const mimeType = "application/json";
type Model = Awaited<ReturnType<ChannelClient["describe"]>>;

function resourcesFor(model: Model) {
  const entities = new Map<
    string,
    { name: string; title: string; source: string; uri: string; operations: Model["operations"] }
  >();
  const applicationTools: Model["operations"] = [];
  for (const operation of model.operations) {
    const entity = operation._meta?.["linchkit/entity"];
    if (!entity) {
      applicationTools.push(operation);
      continue;
    }
    let group = entities.get(entity.name);
    if (!group) {
      group = {
        name: entity.name,
        title: entity.title,
        source: entity.source,
        uri: `linchkit://app/entities/${encodeURIComponent(entity.name)}`,
        operations: [],
      };
      entities.set(entity.name, group);
    }
    group.operations.push(operation);
  }
  const catalog = {
    name: model.name,
    version: model.version,
    generation: model.generation,
    entities: Array.from(entities.values(), ({ operations, ...entity }) => ({
      ...entity,
      tools: operations.map((op) => op.name),
    })),
    applicationTools: applicationTools.map(({ name, title }) => ({ name, title })),
  };
  return [
    { resource: { uri: catalogUri, name: "catalog", title: model.name, mimeType }, value: catalog },
    ...Array.from(entities.values(), (entity) => ({
      resource: { uri: entity.uri, name: entity.name, title: entity.title, mimeType },
      value: entity,
    })),
  ];
}

export function mcpServer(client: ChannelClient) {
  const changes = client.currentGeneration ? { listChanged: true } : {};
  const server = new Server(
    { name: "linchkit", version: "2" },
    {
      capabilities: { tools: changes, resources: changes },
      instructions:
        "Read linchkit://app/catalog to find the entities and actions available to this identity. List tools before calling an action. Refresh tools after model_changed. Check the target record before retrying a change with an unverified outcome.",
    },
  );
  const observed = new Map<"tools" | "resources", string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;
  const lifetime = new AbortController();
  function stopPolling() {
    clearInterval(timer);
    timer = undefined;
  }
  async function poll() {
    if (checking || !client.currentGeneration || lifetime.signal.aborted) return;
    checking = true;
    const previous = new Map(observed);
    try {
      const live = await client.currentGeneration(lifetime.signal);
      for (const [topic, generation] of previous) {
        if (lifetime.signal.aborted || observed.get(topic) !== generation || live === generation)
          continue;
        if (topic === "tools") await server.sendToolListChanged();
        else await server.sendResourceListChanged();
        if (observed.get(topic) !== generation) continue;
        if (live) observed.set(topic, live);
        else observed.delete(topic);
      }
      if (!observed.size) stopPolling();
    } catch {
      // Keep the previous generation so transient failures are retried.
    } finally {
      checking = false;
    }
  }
  server.onclose = () => {
    lifetime.abort();
    stopPolling();
  };
  function observe(topic: "tools" | "resources", generation?: string) {
    if (generation) observed.set(topic, generation);
    else observed.delete(topic);
    if (!observed.size) stopPolling();
    if (observed.size && !timer && !lifetime.signal.aborted && client.currentGeneration) {
      timer = setInterval(() => void poll(), 1500);
      timer.unref();
    }
  }
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const model = await client.describe({ bindGeneration: false });
    observe("resources", model.generation);
    return { resources: resourcesFor(model).map(({ resource }) => resource) };
  });
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    if (!client.hostReceipt) return { resourceTemplates: [] };
    // Refresh the delegated identity without changing the model bound by tools/list.
    await client.describe({ bindGeneration: false });
    return { resourceTemplates: [receiptTemplate] };
  });
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
    if (params.uri.startsWith(receiptPrefix)) {
      const parts = params.uri.slice(receiptPrefix.length).split("/");
      const [operation, key] = parts;
      if (
        parts.length !== 2 ||
        !operation ||
        !key ||
        !isHostOperationName(operation) ||
        !isHostRequestKey(key) ||
        !client.hostReceipt
      )
        throw new McpError(-32002, "Resource not found");
      const receipt = await client.hostReceipt(operation, key);
      if (!receipt) throw new McpError(-32002, "Resource not found");
      return { contents: [{ uri: params.uri, mimeType, text: JSON.stringify(receipt) }] };
    }
    const model = await client.describe({ bindGeneration: false });
    const item = resourcesFor(model).find(({ resource }) => resource.uri === params.uri);
    if (!item) throw new McpError(-32002, "Resource not found");
    return { contents: [{ uri: params.uri, mimeType, text: JSON.stringify(item.value) }] };
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const model = await client.describe();
    observe("tools", model.generation);
    return { tools: model.operations };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const result = await client.invoke(params.name, params.arguments);
    const output = result.ok ? result.report.output : undefined;
    return {
      isError: !result.ok,
      content: [{ type: "text", text: JSON.stringify(result) }],
      ...(output && typeof output === "object" && !Array.isArray(output)
        ? { structuredContent: output }
        : {}),
    };
  });
  return server;
}
