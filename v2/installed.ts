import { dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { CorrelatedHostBinding, HostRecordAction } from "./connectors/actions";
import type { HostReader } from "./connectors/host";
import { withHostActionAttempts } from "./connectors/host-attempts";
import { type HostProvider, validateCorrelatedHostActions } from "./connectors/installed";
import {
  type ActionSchema,
  type IndustryPack,
  type Operation,
  type RelationDefinition,
  schemaFor,
  validFields,
} from "./core";
import { demoPack } from "./demo";
import { type EntityDefinition, entityOperations } from "./entities";
import type { NativeRecordSubscriber } from "./events/types";
import { bindFlows, type FlowDefinition } from "./flows/definition";
import { flowOperations } from "./flows/engine";
import type { PackComposition } from "./module-composition";
import { reviewOperations } from "./packs/save-review";
import { nativePolicyGrants } from "./record-policy";
import { bindRecordRules, type RecordRule } from "./record-rules";
import { bindRecordPanels, type RecordPanel } from "./record-views";
import { bindRelations } from "./relations";
import type { Database } from "./storage/database";
import { createDecisionStore } from "./storage/decisions";
import { createRecordStore } from "./storage/records";

const identifier = /^[a-z][a-z0-9_]{0,63}$/;
const reservedOperations = new Set(["host_read", "investigate", "verify_release"]);

export interface PackEnvironment {
  database: Database;
  /** Returns the configured host reader for the acting organization. */
  hostFor(scope: string): HostReader | undefined;
  hostAction(binding: string): ((scope: string) => HostRecordAction | undefined) | undefined;
  correlatedHostAction?(binding: string): Omit<CorrelatedHostBinding, "summary"> | undefined;
}

export interface PackDefinition extends Pick<IndustryPack, "configuration" | "reminders"> {
  name: string;
  version: string;
  namespace?: string;
  relations?: readonly RelationDefinition[];
  entities?: readonly EntityDefinition[];
  operations?: readonly Operation[];
  flows?: readonly FlowDefinition[];
  composition?: PackComposition;
  rules?: readonly RecordRule[];
  panels?: readonly RecordPanel[];
  subscribers?: readonly NativeRecordSubscriber[];
}

type Factory = (environment: PackEnvironment) => PackDefinition | Promise<PackDefinition>;

export async function installedPack(
  database: Database,
  modulePath?: string,
  host?: HostProvider,
): Promise<IndustryPack> {
  if (!modulePath) {
    return {
      ...demoPack,
      operations: [
        ...demoPack.operations.filter((operation) => operation.name === "check_dispatch_readiness"),
        ...reviewOperations(createDecisionStore(database)),
      ],
    };
  }
  return (await loadPackModule(database, modulePath, host)).pack;
}

export async function loadPackModule(database: Database, modulePath: string, host?: HostProvider) {
  if (!isAbsolute(modulePath) || dirname(modulePath) === "/") {
    throw new Error("LINCHKIT_PACK_MODULE must name a trusted absolute local module");
  }
  const { createPack } = await import(pathToFileURL(modulePath).href);
  return installPackFactory(database, createPack, host);
}

export async function installPackFactory(
  database: Database,
  createPack: Factory,
  host?: HostProvider,
) {
  if (typeof createPack !== "function") throw new Error("Installed package must export createPack");
  if (host) validateCorrelatedHostActions(host);
  const hostFor = (scope: string) => (host?.scope === scope ? host.reader : undefined);
  const hostAction: PackEnvironment["hostAction"] = (binding) => {
    if (!host?.actions || !Object.hasOwn(host.actions, binding)) return undefined;
    const action = host.actions[binding];
    return (scope) => (scope === host.scope ? action : undefined);
  };
  const correlatedHostAction: PackEnvironment["correlatedHostAction"] = (binding) => {
    const actions = host?.correlatedActions;
    const action = actions && Object.hasOwn(actions, binding) ? actions[binding] : undefined;
    return (
      action && {
        namespace: action.namespace,
        forScope: (scope) => (scope === host?.scope ? action : undefined),
      }
    );
  };
  const pack = await createPack({ database, hostFor, hostAction, correlatedHostAction });
  if (
    !pack?.name?.trim() ||
    !pack.version?.trim() ||
    (pack.namespace !== undefined && !pack.namespace.trim()) ||
    (pack.operations !== undefined && !Array.isArray(pack.operations)) ||
    (pack.entities !== undefined && !Array.isArray(pack.entities))
  )
    throw new Error("Invalid package declaration");
  const entities = pack.entities ?? [];
  const subscribers = pack.subscribers ?? [];
  const nativeNames = new Set(
    entities.filter((entity) => entity?.source?.kind === "native").map((entity) => entity.name),
  );
  if (
    !Array.isArray(subscribers) ||
    subscribers.some(
      (subscriber) =>
        !subscriber ||
        typeof subscriber.id !== "string" ||
        !identifier.test(subscriber.id) ||
        !nativeNames.has(subscriber.entity) ||
        typeof subscriber.version !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(subscriber.version) ||
        typeof subscriber.handle !== "function",
    ) ||
    new Set(subscribers.map((subscriber) => subscriber.id)).size !== subscribers.length
  )
    throw new Error("Invalid native record subscriber declaration");
  const configuration = pack.configuration ?? [];
  const reminders = pack.reminders ?? [];
  if (!Array.isArray(configuration) || !Array.isArray(reminders)) {
    throw new Error("Invalid configuration or reminder declaration");
  }
  const byResource = new Map(configuration.map((setting) => [setting?.resource, setting]));
  if (
    byResource.size !== configuration.length ||
    configuration.some(
      (setting) =>
        !setting ||
        typeof setting.resource !== "string" ||
        !setting.resource.trim() ||
        typeof setting.title !== "string" ||
        !setting.title.trim() ||
        ![setting.minimum, setting.maximum, setting.initial].every(Number.isSafeInteger) ||
        setting.initial < setting.minimum ||
        setting.initial > setting.maximum,
    )
  ) {
    throw new Error("Invalid integer configuration declaration");
  }
  const reminderStates = new Set<string>();
  for (const reminder of reminders) {
    const entity = entities.find((item) => item.name === reminder?.entity);
    const setting = byResource.get(reminder?.resource);
    const key = JSON.stringify([reminder?.entity, reminder?.state]);
    if (
      entity?.source.kind !== "native" ||
      entity.policy !== undefined ||
      !entity.workflow?.states.includes(reminder.state) ||
      !setting ||
      setting.minimum < 0 ||
      reminderStates.has(key)
    ) {
      throw new Error("Invalid native workflow reminder declaration");
    }
    reminderStates.add(key);
  }
  const hostFields =
    entities.some((entity) => entity?.source?.kind === "host") && host
      ? new Map((await host.reader.describe()).map((field) => [field.name, field]))
      : undefined;
  const relations = bindRelations(pack.relations ?? [], entities, host?.reader);
  const namespace = pack.namespace ?? pack.name;
  const environment = {
    relations,
    hostFields,
    namespace,
    records: createRecordStore(database, { namespace, subscribers, writerVersion: pack.version }),
    rules: bindRecordRules(pack.rules ?? [], entities),
    hostFor,
  };
  const generated = entities.flatMap((entity) => entityOperations(entity, environment));
  const panels = bindRecordPanels(pack.panels ?? [], generated);
  for (const op of generated) {
    const view = op.entityView;
    if (view?.role !== "read") continue;
    const recordPanels = panels.get(view.name);
    // Keep operation identity for native collection and mutation bindings.
    if (recordPanels) op.entityView = { ...view, recordPanels };
  }
  const operations = [...(pack.operations ?? []), ...generated];
  for (const op of operations) {
    const view = op.entityView;
    if (view?.role !== "host_action") continue;
    const entity = entities.find((item) => item.name === view.name && item.source.kind === "host");
    if (!entity) throw new Error("Host action view must reference a host entity");
    if (view.when) {
      const { field, equals } = view.when;
      if (
        !validFields(
          { [field]: equals },
          {
            type: "object",
            properties: entity.fields,
            required: [field],
            additionalProperties: false,
          },
        )
      )
        throw new Error("Unknown or incompatible host action display field");
    }
  }
  if (
    !operations.length ||
    operations.some(invalidOperation) ||
    new Set(operations.map((op) => op.name)).size !== operations.length
  ) {
    throw new Error("Invalid model or duplicate operation");
  }
  const installed: IndustryPack = {
    name: pack.name,
    namespace: environment.namespace,
    version: pack.version,
    operations: operations.map((op) =>
      withHostActionAttempts(op, database, {
        namespace: environment.namespace,
        version: pack.version,
      }),
    ),
    configuration,
    reminders,
    ...(pack.composition && { composition: pack.composition }),
    policyGrants: [...new Set(entities.flatMap(nativePolicyGrants))].sort(),
  };
  if (pack.flows !== undefined) {
    const flowActions = bindFlows(pack.flows, installed).flatMap((flow) =>
      flowOperations(database, installed, flow),
    );
    const combined = [...installed.operations, ...flowActions];
    if (
      flowActions.some(invalidOperation) ||
      new Set(combined.map((op) => op.name)).size !== combined.length
    )
      throw new Error("Invalid or duplicate flow operation");
    return { pack: { ...installed, operations: combined }, definition: pack };
  }
  return { pack: installed, definition: pack };
}

function invalidOperation(operation: Operation) {
  if (
    !identifier.test(operation.name) ||
    reservedOperations.has(operation.name) ||
    !operation.title?.trim() ||
    typeof operation.description !== "string" ||
    ("execute" in operation
      ? typeof operation.execute !== "function"
      : typeof operation.inspect !== "function")
  )
    return true;
  return (
    invalidSchema(schemaFor(operation)) ||
    (operation.outputSchema !== undefined && invalidSchema(operation.outputSchema))
  );
}

function invalidSchema(schema: ActionSchema) {
  return (
    schema?.type !== "object" ||
    schema.additionalProperties !== false ||
    !Array.isArray(schema.required) ||
    !schema.properties ||
    typeof schema.properties !== "object" ||
    Array.isArray(schema.properties) ||
    new Set(schema.required).size !== schema.required.length ||
    !schema.required.every(
      (name) => typeof name === "string" && Object.hasOwn(schema.properties, name),
    ) ||
    Object.entries(schema.properties).some(
      ([name, field]) =>
        !field ||
        !identifier.test(name) ||
        !field.title?.trim() ||
        !["string", "number", "integer", "boolean"].includes(field.type) ||
        (field.minimum !== undefined &&
          (!["number", "integer"].includes(field.type) || !Number.isFinite(field.minimum))) ||
        (field.minLength !== undefined &&
          (!Number.isSafeInteger(field.minLength) || field.minLength < 0)),
    )
  );
}
