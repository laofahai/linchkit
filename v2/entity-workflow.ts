import type { EntityDefinition } from "./entities";

export interface EntityWorkflow {
  edit?: { name: string; title: string; states: readonly string[] };
  field: string;
  title: string;
  initial: string;
  states: readonly string[];
  stateLabels?: Readonly<Record<string, string>>;
  transitions: readonly {
    name: string;
    title: string;
    from: string;
    to: string;
    requiresHuman?: boolean;
  }[];
}

export function validateWorkflow(entity: EntityDefinition, reserved: ReadonlySet<string>) {
  const w = entity.workflow;
  if (w === undefined) return;
  if (
    !w ||
    entity.source.kind !== "native" ||
    typeof w.field !== "string" ||
    !/^[a-z][a-z0-9_]{0,63}$/.test(w.field) ||
    reserved.has(w.field) ||
    Object.hasOwn(entity.fields, w.field) ||
    typeof w.title !== "string" ||
    !w.title.trim() ||
    !Array.isArray(w.states) ||
    !w.states.every((s) => typeof s === "string" && s.trim().length > 0 && s.trim() === s) ||
    new Set(w.states).size !== w.states.length ||
    !w.states.includes(w.initial) ||
    (w.stateLabels !== undefined &&
      (!w.stateLabels ||
        typeof w.stateLabels !== "object" ||
        Array.isArray(w.stateLabels) ||
        Object.entries(w.stateLabels).some(
          ([key, label]) => !w.states.includes(key) || typeof label !== "string" || !label.trim(),
        ))) ||
    !Array.isArray(w.transitions) ||
    !w.transitions.length
  ) {
    throw new Error("Invalid native entity workflow");
  }
  const names = new Set([`create_${entity.name}`, `read_${entity.name}`]);
  for (const t of w.transitions) {
    if (
      !t ||
      typeof t.name !== "string" ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(t.name) ||
      names.has(t.name) ||
      typeof t.title !== "string" ||
      !t.title.trim() ||
      !w.states.includes(t.from) ||
      !w.states.includes(t.to) ||
      t.from === t.to ||
      (t.requiresHuman !== undefined && typeof t.requiresHuman !== "boolean")
    ) {
      throw new Error("Invalid or duplicate workflow transition");
    }
    names.add(t.name);
  }
  if (w.edit !== undefined) {
    const edit = w.edit;
    if (
      !edit ||
      typeof edit.name !== "string" ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(edit.name) ||
      names.has(edit.name) ||
      typeof edit.title !== "string" ||
      !edit.title.trim() ||
      !Array.isArray(edit.states) ||
      !edit.states.length ||
      new Set(edit.states).size !== edit.states.length ||
      edit.states.some((s) => !w.states.includes(s)) ||
      w.field === "revision" ||
      Object.hasOwn(entity.fields, "revision")
    )
      throw new Error("Invalid native workflow edit action");
  }
}
