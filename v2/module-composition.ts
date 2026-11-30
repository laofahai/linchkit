import type { Operation, RelationDefinition } from "./core";
import type { EntityDefinition } from "./entities";
import type { NativeRecordSubscriber } from "./events/types";
import type { FlowDefinition } from "./flows/definition";
import type { PackDefinition } from "./installed";
import type { RecordRule } from "./record-rules";
import type { RecordPanel } from "./record-views";

export interface ModuleSource {
  readonly id: string;
  readonly version: string;
}

export interface PackComposition {
  /** The base followed by its modules in dependency order. */
  readonly modules: readonly ModuleSource[];
  /** Declaration paths such as `entities.order.fields.total` and `operations.read_order`. */
  readonly sources: Readonly<Record<string, ModuleSource>>;
}

export interface PackModule extends ModuleSource {
  /** Bun SemVer ranges keyed by module ID. The base ID is its namespace or its name. */
  readonly dependencies?: Readonly<Record<string, string>>;
  /** Adds fields to a native entity owned by the base, this module, or a direct dependency. */
  readonly fields?: readonly {
    readonly entity: string;
    readonly fields: EntityDefinition["fields"];
    /** Access rules for fields added by this entry. */
    readonly access?: NonNullable<EntityDefinition["policy"]>["fields"];
  }[];
  readonly entities?: readonly EntityDefinition[];
  readonly operations?: readonly Operation[];
  readonly relations?: readonly RelationDefinition[];
  readonly flows?: readonly FlowDefinition[];
  readonly rules?: readonly RecordRule[];
  readonly panels?: readonly RecordPanel[];
  readonly subscribers?: readonly NativeRecordSubscriber[];
}

export class PackCompositionError extends Error {
  override name = "PackCompositionError";
}

// Bun skips unrecognized range tokens. Validate the range grammar before matching versions.
const numberOrWildcard = String.raw`(?:0|[1-9]\d*|[xX*])`;
const identifiers = String.raw`[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*`;
const partialVersion = String.raw`v?${numberOrWildcard}(?:\.${numberOrWildcard}){0,2}(?:-${identifiers})?(?:\+${identifiers})?`;
const comparator = String.raw`(?:(?:<=|>=|~>|[<>=~^])\s*)?${partialVersion}`;
const rangeClause = new RegExp(
  String.raw`^(?:${partialVersion}\s+-\s+${partialVersion}|${comparator}(?:\s+${comparator})*)$`,
);

function resolveModules(base: ModuleSource, modules: readonly PackModule[]): PackModule[] {
  const byId = new Map<string, PackModule>();
  for (const module of modules) {
    if (typeof module?.id !== "string" || !module.id.trim() || module.id !== module.id.trim()) {
      throw new PackCompositionError("Invalid module ID");
    }
    if (module.id === base.id || byId.has(module.id)) {
      throw new PackCompositionError(`Duplicate module ID ${module.id}`);
    }
    if (
      typeof module.version !== "string" ||
      !Bun.semver.satisfies(module.version, `=${module.version}`)
    ) {
      throw new PackCompositionError(`Invalid semantic version for module ${module.id}`);
    }
    if (
      module.dependencies !== undefined &&
      (!module.dependencies ||
        typeof module.dependencies !== "object" ||
        Array.isArray(module.dependencies))
    ) {
      throw new PackCompositionError(`Invalid dependencies for module ${module.id}`);
    }
    byId.set(module.id, module);
  }

  const visiting = new Set<string>();
  const resolved = new Set<string>();
  const ordered: PackModule[] = [];
  function visit(module: PackModule) {
    if (resolved.has(module.id)) return;
    if (visiting.has(module.id)) {
      const path = [...visiting];
      const cycle = path.slice(path.indexOf(module.id));
      throw new PackCompositionError(
        `Module dependency cycle ${[...cycle, module.id].join(" -> ")}`,
      );
    }
    visiting.add(module.id);
    const dependencies = module.dependencies ?? {};
    for (const id of Object.keys(dependencies).sort()) {
      const dependency = byId.get(id);
      const version = id === base.id ? base.version : dependency?.version;
      if (version === undefined) {
        throw new PackCompositionError(`Module ${module.id} is missing dependency ${id}`);
      }
      const range = dependencies[id];
      if (
        typeof range !== "string" ||
        !range.split("||").every((value) => rangeClause.test(value.trim()))
      ) {
        throw new PackCompositionError(
          `Module ${module.id} has an invalid version range for ${id}`,
        );
      }
      if (!Bun.semver.satisfies(version, range)) {
        throw new PackCompositionError(
          `Module ${module.id} requires ${id} ${range}, but ${version} is installed`,
        );
      }
      if (dependency) visit(dependency);
    }
    visiting.delete(module.id);
    resolved.add(module.id);
    ordered.push(module);
  }

  for (const id of [...byId.keys()].sort()) {
    const module = byId.get(id);
    if (module) visit(module);
  }
  return ordered;
}

const entityPath = (name: string) => `entities.${name}`;
const fieldPath = (entity: string, field: string) => `${entityPath(entity)}.fields.${field}`;
const accessPath = (entity: string, field: string) =>
  `${entityPath(entity)}.policy.fields.${field}`;
const operationPath = (name: string) => `operations.${name}`;

/** Compose a complete module set before the installed loader binds the candidate. */
export function composePack(base: PackDefinition, modules: readonly PackModule[]): PackDefinition {
  if (base.composition)
    throw new PackCompositionError("Compose modules from the original base pack");
  const baseSource = { id: base.namespace ?? base.name, version: base.version };
  if (!baseSource.id?.trim() || !baseSource.version?.trim()) {
    throw new PackCompositionError("Invalid base pack identity");
  }
  const ordered = resolveModules(baseSource, modules);
  const moduleContributions = ordered.map((module) => ({
    definition: module,
    source: { id: module.id, version: module.version },
  }));
  const contributions = [{ definition: base, source: baseSource }, ...moduleContributions];
  const sources = new Map<string, ModuleSource>();
  const entities = new Map<string, EntityDefinition>();
  const operations: Operation[] = [];
  const relations: RelationDefinition[] = [];
  const flows: FlowDefinition[] = [];
  const rules: RecordRule[] = [];
  const panels: RecordPanel[] = [];
  const subscribers: NativeRecordSubscriber[] = [];

  function claim(path: string, source: ModuleSource) {
    const prior = sources.get(path);
    if (prior) {
      throw new PackCompositionError(
        `Conflicting declaration ${path} in ${prior.id} and ${source.id}`,
      );
    }
    sources.set(path, source);
  }

  function requireTarget(module: PackModule, path: string) {
    const owner = sources.get(path);
    if (!owner)
      throw new PackCompositionError(`Module ${module.id} targets unknown declaration ${path}`);
    if (
      owner.id !== baseSource.id &&
      owner.id !== module.id &&
      !Object.hasOwn(module.dependencies ?? {}, owner.id)
    ) {
      throw new PackCompositionError(
        `Module ${module.id} targets ${path} without a dependency on ${owner.id}`,
      );
    }
  }

  // Register entities first so reference checks can name an owner regardless of input order.
  for (const { definition, source } of contributions) {
    for (const entity of definition.entities ?? []) {
      const { name, fields, workflow, policy } = entity;
      claim(entityPath(name), source);
      claim(fieldPath(name, "id"), source);
      for (const field of Object.keys(fields)) claim(fieldPath(name, field), source);
      for (const field of Object.keys(policy?.fields ?? {})) claim(accessPath(name, field), source);
      if (policy) claim(`${entityPath(name)}.policy.row`, source);
      claim(operationPath(`read_${name}`), source);
      if (entity.source.kind === "native") claim(operationPath(`create_${name}`), source);
      if (workflow) {
        claim(fieldPath(name, workflow.field), source);
        for (const transition of workflow.transitions)
          claim(operationPath(transition.name), source);
        if (workflow.edit) {
          claim(fieldPath(name, "revision"), source);
          claim(operationPath(workflow.edit.name), source);
        }
      }
      entities.set(name, { ...entity, fields: { ...fields } });
    }
  }

  for (const { definition, source } of moduleContributions) {
    for (const extension of definition.fields ?? []) {
      const { entity: name, fields, access } = extension;
      requireTarget(definition, entityPath(name));
      const entity = entities.get(name);
      if (entity?.source.kind !== "native") {
        throw new PackCompositionError(
          `Module ${source.id} requires a native entity to add fields to ${name}`,
        );
      }
      for (const field of Object.keys(fields)) claim(fieldPath(name, field), source);
      const restrictedFields = Object.keys(access ?? {});
      for (const field of restrictedFields) {
        if (!Object.hasOwn(fields, field)) {
          throw new PackCompositionError(
            `Module ${source.id} declares access for ${name}.${field} without adding it in the same entry`,
          );
        }
        claim(accessPath(name, field), source);
      }
      const current = entity.policy;
      if (restrictedFields.length && !current) claim(`${entityPath(name)}.policy.row`, source);
      entities.set(name, {
        ...entity,
        fields: { ...entity.fields, ...fields },
        ...(restrictedFields.length && {
          policy: {
            row: current?.row ?? { kind: "tenant" },
            fields: { ...current?.fields, ...access },
          },
        }),
      });
    }
  }

  for (const { definition, source } of contributions) {
    for (const operation of definition.operations ?? []) {
      claim(operationPath(operation.name), source);
      // Existing trusted operations may carry private bindings keyed by object identity.
      operations.push(operation);
    }
    for (const relation of definition.relations ?? []) {
      claim(`relations.${relation.from}.${relation.field}`, source);
      claim(fieldPath(relation.from, `${relation.field}_label`), source);
      relations.push(relation);
    }
    for (const flow of definition.flows ?? []) {
      claim(`flows.${flow.name}`, source);
      for (const action of ["start", "advance", "read", "takeover"]) {
        claim(operationPath(`${action}_flow_${flow.name}`), source);
      }
      flows.push(flow);
    }
    for (const rule of definition.rules ?? []) {
      claim(`rules.${rule.id}`, source);
      rules.push(rule);
    }
    for (const panel of definition.panels ?? []) {
      claim(`panels.${panel.id}`, source);
      panels.push(panel);
    }
    for (const subscriber of definition.subscribers ?? []) {
      claim(`subscribers.${subscriber.id}`, source);
      subscribers.push(subscriber);
    }
  }

  for (const module of ordered) {
    for (const relation of module.relations ?? []) {
      requireTarget(module, entityPath(relation.from));
      requireTarget(module, entityPath(relation.to));
      requireTarget(module, fieldPath(relation.from, relation.field));
      requireTarget(module, fieldPath(relation.to, relation.labelField));
    }
    for (const operation of module.operations ?? []) {
      if (!operation.entityView) continue;
      const { name, when } = operation.entityView;
      requireTarget(module, entityPath(name));
      if (when) requireTarget(module, fieldPath(name, when.field));
    }
    for (const flow of module.flows ?? []) {
      for (const step of flow.steps) {
        for (const command of [step, step.verify, step.compensate, step.compensate?.verify]) {
          if (command) requireTarget(module, operationPath(command.action));
        }
      }
    }
    for (const rule of module.rules ?? []) {
      requireTarget(module, entityPath(rule.entity));
      requireTarget(module, fieldPath(rule.entity, rule.field));
    }
    for (const panel of module.panels ?? []) {
      requireTarget(module, entityPath(panel.entity));
      for (const field of panel.fields) requireTarget(module, fieldPath(panel.entity, field));
    }
    for (const subscriber of module.subscribers ?? []) {
      requireTarget(module, entityPath(subscriber.entity));
    }
  }

  return {
    ...base,
    ...(entities.size && { entities: [...entities.values()] }),
    ...(operations.length && { operations }),
    ...(relations.length && { relations }),
    ...(flows.length && { flows }),
    ...(rules.length && { rules }),
    ...(panels.length && { panels }),
    ...(subscribers.length && { subscribers }),
    composition: {
      modules: contributions.map(({ source }) => source),
      sources: Object.fromEntries(sources),
    },
  };
}
