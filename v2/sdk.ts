export type { InvestigationEnvironment, InvestigationProviders } from "./background/extensions";
export type {
  InvestigationAgent,
  InvestigationAnswer,
  Observation,
  ObservationSource,
} from "./background/investigation";
export { nativeWorkflowSource } from "./background/native-workflow";
export {
  type CorrelatedHostRecordAction,
  type CorrelatedHostRequest,
  type CorrelatedHostStatus,
  createCorrelatedHostRecordAction,
  createHostRecordAction,
  type HostRecordAction,
} from "./connectors/actions";
export type { HostField, HostReader } from "./connectors/host";
export type { HostProvider } from "./connectors/installed";
export { odooReader, odooRecordAction } from "./connectors/odoo";
export type {
  ActionSchema,
  ActionValue,
  Actor,
  IndustryPack,
  IntegerConfiguration,
  JsonValue,
  Operation,
  RelationDefinition,
  RelationResult,
  Report,
  WorkflowReminder,
} from "./core";
export type { EntityDefinition, EntityWorkflow } from "./entities";
export type { NativeRecordEvent, NativeRecordSubscriber } from "./events/types";
export type { FlowDefinition } from "./flows/definition";
export type { PackDefinition, PackEnvironment } from "./installed";
export { composePack, type PackComposition, type PackModule } from "./module-composition";
export type { NativeRecordPolicy } from "./record-policy";
export type { RecordRule } from "./record-rules";
export type { RecordPanel } from "./record-views";
