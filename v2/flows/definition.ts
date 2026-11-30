import { createHash } from "node:crypto";
import {
  expectedHostAttemptFingerprint,
  isCorrelatedHostOperation,
} from "../connectors/host-attempts";
import {
  type ActionSchema,
  type ActionValue,
  createRuntime,
  type IndustryPack,
  type InputField,
  type Operation,
  schemaFor,
  validFields,
} from "../core";
import { nativeMutationBinding } from "../native-mutations";
import { nativeOperationPolicy } from "../record-policy";

type OutputBinding = { fromStep: string; field: string };
type InputBinding = ActionValue | { from: string } | OutputBinding;
type OutputReader = (ref: OutputBinding) => ActionValue | undefined;

function isOutputBinding(binding: InputBinding): binding is OutputBinding {
  return typeof binding === "object" && binding !== null && "fromStep" in binding;
}
type Command = { action: string; input: Readonly<Record<string, InputBinding>> };
type Verification = Command & { field: string; equals: ActionValue };
type Effect = Command & { verify?: Verification };

export interface FlowDefinition {
  name: string;
  title: string;
  description: string;
  /** Keep stable only while referenced action implementations remain semantically compatible. */
  contractVersion?: string;
  inputSchema: ActionSchema;
  steps: readonly (Effect & { id?: string; compensate?: Effect })[];
}

type CompiledCommand = Command & { hostWrite: boolean; native: boolean; keyed: boolean };
type CompiledEffect = CompiledCommand & { verify?: Verification };
export type CompiledFlow = Omit<FlowDefinition, "steps"> & {
  signature: string;
  steps: readonly (CompiledEffect & { id?: string; compensate?: CompiledEffect })[];
  captures: ReadonlyMap<number, ReadonlySet<string>>;
};

export function resolveInput(
  command: Command,
  args: Record<string, ActionValue>,
  readOutput?: OutputReader,
) {
  const input: Record<string, ActionValue | undefined> = {};
  for (const [name, value] of Object.entries(command.input)) {
    if (isOutputBinding(value)) {
      if (readOutput) input[name] = readOutput(value);
    } else {
      input[name] = typeof value === "object" ? args[value.from] : value;
    }
  }
  return input;
}

export function validStaticInput(command: Command, input: unknown, schema: ActionSchema) {
  const required = schema.required.filter((field) => {
    const binding = command.input[field];
    return binding === undefined || !isOutputBinding(binding);
  });
  return validFields(input, { ...schema, required });
}

function compatibleField(supplied: InputField | undefined, expects: InputField) {
  return (
    supplied &&
    (supplied.type === expects.type || (supplied.type === "integer" && expects.type === "number"))
  );
}

export function bindFlows(
  definitions: readonly FlowDefinition[],
  pack: IndustryPack,
): CompiledFlow[] {
  if (!Array.isArray(definitions)) throw new Error("Invalid flow declarations");
  const names = new Set<string>();
  const operations = new Map(pack.operations.map((operation) => [operation.name, operation]));
  const readOnly = new Set(
    createRuntime(pack, { scope: "", grants: [...operations.keys()] })
      .catalog.filter((operation) => operation.annotations?.readOnlyHint)
      .map((operation) => operation.name),
  );

  return definitions.map((flow: FlowDefinition) => {
    if (
      !/^[a-z][a-z0-9_]{0,44}$/.test(flow?.name) ||
      names.has(flow.name) ||
      !flow.title?.trim() ||
      typeof flow.description !== "string" ||
      !Array.isArray(flow.steps) ||
      flow.steps.length < 2 ||
      flow.steps.length > 20 ||
      !flow.inputSchema ||
      Object.hasOwn(flow.inputSchema.properties, "request_key")
    ) {
      throw new Error("Invalid flow declaration");
    }
    if (
      flow.contractVersion !== undefined &&
      (typeof flow.contractVersion !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(flow.contractVersion))
    ) {
      throw new Error(`Invalid flow contract version in ${flow.name}`);
    }
    names.add(flow.name);

    const labels = new Map<string, number>();
    const captures = new Map<number, Set<string>>();
    for (const [index, step] of flow.steps.entries()) {
      if (step.id === undefined) continue;
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(step.id) || labels.has(step.id))
        throw new Error(`Invalid or duplicate step ID in ${flow.name}`);
      labels.set(step.id, index);
    }

    const bind = (command: Command, verification: boolean, availableThrough: number): Operation => {
      const action = operations.get(command?.action);
      if (action?.projectForActor) {
        const policy = nativeOperationPolicy(action);
        if (policy && verification)
          throw new Error(`Protected native verification is not supported in ${flow.name}`);
        if (!policy || !nativeMutationBinding(action))
          throw new Error(`Actor-projected action ${action.name} is not supported in stored flows`);
        if (Object.keys(policy.fields ?? {}).length)
          throw new Error(`Protected native field policies are not supported in ${flow.name}`);
      }
      if (!action || readOnly.has(action.name) !== verification || !command.input)
        throw new Error(`Invalid flow step in ${flow.name}`);
      const target = schemaFor(action);
      for (const field of target.required) {
        const generated =
          field === "request_key" && !verification && target.properties[field]?.type === "string";
        if (!generated && !Object.hasOwn(command.input, field))
          throw new Error(`Missing ${field} in flow step ${command.action}`);
      }
      for (const [field, value] of Object.entries(command.input)) {
        const expects = Object.hasOwn(target.properties, field)
          ? target.properties[field]
          : undefined;
        if (!expects || field === "request_key")
          throw new Error(`Invalid input ${field} in flow step ${command.action}`);
        if (isOutputBinding(value)) {
          const source = labels.get(value.fromStep);
          const sourceStep = source === undefined ? undefined : flow.steps[source];
          const sourceAction = sourceStep && operations.get(sourceStep.action);
          if (sourceAction && nativeOperationPolicy(sourceAction))
            throw new Error(`Protected native output capture is not supported in ${flow.name}`);
          const output = sourceAction?.outputSchema;
          const declared =
            output?.required.includes(value.field) && Object.hasOwn(output.properties, value.field)
              ? output.properties[value.field]
              : undefined;
          if (
            source === undefined ||
            source > availableThrough ||
            !compatibleField(declared, expects)
          )
            throw new Error(`Invalid prior output ${field} in flow step ${command.action}`);
          const selected = captures.get(source) ?? new Set<string>();
          selected.add(value.field);
          captures.set(source, selected);
        } else if (typeof value === "object" && value !== null) {
          const supplied = Object.hasOwn(flow.inputSchema.properties, value.from)
            ? flow.inputSchema.properties[value.from]
            : undefined;
          if (
            !compatibleField(supplied, expects) ||
            !flow.inputSchema.required.includes(value.from)
          )
            throw new Error(`Invalid binding ${field} in flow step ${command.action}`);
        } else if (!validFields({ [field]: value }, { ...target, required: [field] })) {
          throw new Error(`Invalid literal ${field} in flow step ${command.action}`);
        }
      }
      return action;
    };

    const effect = (command: Effect, availableThrough: number): CompiledEffect => {
      const operation = bind(command, false, availableThrough);
      if (command.verify) {
        const verifier = bind(command.verify, true, availableThrough);
        const field = verifier.outputSchema?.properties[command.verify.field];
        if (
          !field ||
          !validFields(
            { [command.verify.field]: command.verify.equals },
            {
              type: "object",
              properties: { [command.verify.field]: field },
              required: [command.verify.field],
              additionalProperties: false,
            },
          )
        )
          throw new Error(`Undeclared verification result for ${command.action}`);
      }
      return {
        action: command.action,
        input: command.input,
        ...(command.verify && { verify: command.verify }),
        hostWrite: !!operation.hostBinding,
        keyed: schemaFor(operation).properties.request_key?.type === "string",
        native: operation.entityView?.source === "native",
      };
    };

    const steps: CompiledFlow["steps"] = flow.steps.map(
      (step: FlowDefinition["steps"][number], index: number) => ({
        ...effect(step, index - 1),
        ...(step.id !== undefined && { id: step.id }),
        ...(step.compensate && { compensate: effect(step.compensate, index) }),
      }),
    );
    const actionNames = new Set(
      steps.flatMap((step) =>
        [
          step.action,
          step.verify?.action,
          step.compensate?.action,
          step.compensate?.verify?.action,
        ].filter((name): name is string => Boolean(name)),
      ),
    );
    const contracts = [...actionNames].sort().flatMap((name) => {
      const operation = operations.get(name);
      const nativePolicy = operation && nativeOperationPolicy(operation);
      return operation
        ? [
            {
              name,
              input: schemaFor(operation),
              output: operation.outputSchema,
              entity: operation.entityView,
              requiresHuman: operation.requiresHuman,
              host: operation.hostBinding,
              ...(nativePolicy && { nativePolicy: { version: 1, row: nativePolicy.row } }),
              ...(isCorrelatedHostOperation(operation) && {
                correlation: expectedHostAttemptFingerprint(operation, pack.version, {}),
              }),
            },
          ]
        : [];
    });
    // Host attempt fingerprints remain pack-version-bound, including compensation attempts.
    const hostWrite = steps.some((step) => step.hostWrite || step.compensate?.hostWrite);
    const version =
      flow.contractVersion === undefined
        ? pack.version
        : ["flow-contract-v1", flow.contractVersion, ...(hostWrite ? [pack.version] : [])];
    const signature = createHash("sha256")
      .update(JSON.stringify([version, flow.inputSchema, steps, contracts]))
      .digest("hex");
    return { ...flow, signature, steps, captures };
  });
}
