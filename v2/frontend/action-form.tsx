import {
  Alert,
  AlertDescription,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  Label,
  NativeSelect,
  NativeSelectOption,
} from "@linchkit/ui-kit/components";
import { ChevronDown, CircleAlert, LoaderCircle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { type Control, useController, useForm, useWatch } from "react-hook-form";
import type { ActionValue, InputField, RelationDefinition, Report } from "../core";
import { isHostRequestKey } from "../host-attempt-receipt";
import { ActionTarget, actionInputs, EditPreview } from "./action-target";
import { type BrowserActionModel, type CatalogOperation, invokeAction } from "./api";
import {
  hostAttemptSlot,
  pendingHostAttempt,
  releaseHostAttempt,
  reserveHostAttempt,
} from "./host-attempt-session";
import { HostReceipt } from "./host-receipt";

type Draft = Record<string, string>;
type ActionFormProps = {
  operation: CatalogOperation;
  model: BrowserActionModel;
  record?: Record<string, ActionValue>;
  onSuccess: (report: Report) => void;
  onCancel?: () => void;
  onFailure?: (code: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
};
type BoundField = ReturnType<typeof useController<Draft>>["field"];
type Option = { id: number; label: string };
type Choices = { state: "loading" | "unavailable" | "manual" | "ready"; options: Option[] };

function RelationInput({
  operation,
  relation,
  field,
  id,
  invalid,
  required,
  hint,
}: {
  operation: string;
  relation: RelationDefinition;
  field: BoundField;
  id: string;
  invalid: boolean;
  required: boolean;
  hint?: string;
}) {
  const [search, setSearch] = useState("");
  const [retry, setRetry] = useState(0);
  const [choices, setChoices] = useState<Choices>({ state: "loading", options: [] });
  const [selected, setSelected] = useState<Option>();
  useEffect(() => {
    const controller = new AbortController();
    setChoices({ state: "loading", options: [] });
    const timer = setTimeout(
      async () => {
        try {
          const query = new URLSearchParams({ q: search.trim() });
          const path = [operation, relation.field].map(encodeURIComponent).join("/");
          const response = await fetch(`/api/relations/${path}?${query}`, {
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (response.status === 501) {
            setChoices({ state: "manual", options: [] });
            return;
          }
          if (!response.ok) throw new Error();
          const { options } = (await response.json()) as { options: Option[] };
          if (!Array.isArray(options)) throw new Error();
          if (!controller.signal.aborted) setChoices({ state: "ready", options });
        } catch {
          if (!controller.signal.aborted) setChoices({ state: "unavailable", options: [] });
        }
      },
      search ? 180 : 0,
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [operation, relation.field, search, retry]);

  const attrs = {
    id,
    "aria-required": required,
    "aria-invalid": invalid,
    "aria-describedby": hint,
  };
  if (choices.state === "manual")
    return (
      <Input {...attrs} {...field} type="number" step={1} min={1} placeholder="输入关联记录编号" />
    );
  const options =
    selected && !choices.options.some((option) => option.id === selected.id)
      ? [selected, ...choices.options]
      : choices.options;
  return (
    <div className="space-y-2">
      <Input
        type="search"
        aria-label={`查找${relation.title}`}
        placeholder="按名称查找记录"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <NativeSelect
        {...attrs}
        {...field}
        className="w-full"
        onChange={(event) => {
          setSelected(choices.options.find((option) => String(option.id) === event.target.value));
          field.onChange(event);
        }}
      >
        <NativeSelectOption value="">
          {choices.state === "loading"
            ? "正在查找…"
            : choices.state === "ready" && options.length === 0
              ? "没有匹配的记录"
              : "请选择"}
        </NativeSelectOption>
        {options.map((option) => (
          <NativeSelectOption key={option.id} value={option.id}>
            {option.label}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {choices.state === "unavailable" && (
        <div role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
          无法读取可选记录。
          <Button type="button" size="sm" variant="outline" onClick={() => setRetry((n) => n + 1)}>
            重试
          </Button>
        </div>
      )}
    </div>
  );
}

function validate(field: InputField, value: string, required: boolean) {
  if (value === "") return required ? "请填写此项。" : true;
  if (field.type === "string")
    return value.trim().length >= (field.minLength ?? 0) || `至少需要 ${field.minLength} 个字符。`;
  if (field.type === "boolean") return ["true", "false"].includes(value) || "请选择是或否。";
  const number = Number(value);
  if (!Number.isFinite(number)) return "请输入有效数字。";
  if (field.type === "integer" && !Number.isSafeInteger(number)) return "请输入有效整数。";
  return (
    field.minimum === undefined ||
    number >= field.minimum ||
    `请输入大于或等于 ${field.minimum} 的数值。`
  );
}

function FormField({
  control,
  operation,
  name,
  schema,
  required,
  relation,
  current,
}: {
  control: Control<Draft>;
  operation: string;
  name: string;
  schema: InputField;
  required: boolean;
  relation?: RelationDefinition;
  current?: string;
}) {
  const id = useId();
  const { field, fieldState } = useController({
    control,
    name,
    defaultValue: "",
    rules: {
      validate: (value) => validate(schema, value, required),
    },
  });
  const attrs = {
    id,
    "aria-invalid": !!fieldState.error,
    "aria-required": required,
    "aria-describedby": fieldState.error ? `${id}-error` : undefined,
  };
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>
        {relation?.title ?? schema.title}
        {!required && <span className="ml-1 text-xs font-normal text-muted-foreground">选填</span>}
      </Label>
      {current && <p className="text-sm text-muted-foreground">当前值为{current}</p>}
      {relation ? (
        <RelationInput
          field={field}
          operation={operation}
          relation={relation}
          id={id}
          required={required}
          hint={attrs["aria-describedby"]}
          invalid={attrs["aria-invalid"]}
        />
      ) : schema.type === "boolean" ? (
        <NativeSelect {...attrs} {...field} className="w-full">
          <NativeSelectOption value="">请选择</NativeSelectOption>
          <NativeSelectOption value="true">是</NativeSelectOption>
          <NativeSelectOption value="false">否</NativeSelectOption>
        </NativeSelect>
      ) : (
        <Input
          {...attrs}
          {...field}
          type={schema.type === "string" ? "text" : "number"}
          step={schema.type === "integer" ? 1 : schema.type === "number" ? "any" : undefined}
          min={schema.minimum}
          minLength={schema.minLength}
        />
      )}
      {fieldState.error && (
        <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
          {fieldState.error.message}
        </p>
      )}
    </div>
  );
}

export function ActionForm({
  operation,
  model,
  record,
  onSuccess,
  onCancel,
  onFailure,
  onDirtyChange,
}: ActionFormProps) {
  const entity = operation._meta?.["linchkit/entity"];
  const flow = operation._meta?.["linchkit/flow"];
  const keyedHostWrite =
    operation._meta?.["linchkit/host-write"] && "request_key" in operation.inputSchema.properties;
  const relations =
    entity?.role === "edit" || entity?.role === "create" ? entity.relations : undefined;
  // Preserve the optimistic concurrency token and the user's view of the record across refreshes.
  const [original] = useState(record);
  const [key] = useState(() => crypto.randomUUID());
  const [draftModel] = useState(model);
  const actorScope = draftModel.actorScope ?? "";
  const submitLock = useRef(false);
  const [feedback, setFeedback] = useState("");
  const [requestOptionsOpen, setRequestOptionsOpen] = useState(false);
  const [submitted, setSubmitted] = useState<{ slot: string; key: string; target: number }>();
  const fixedFieldId = useId();
  const defaults: Draft = {};
  for (const name of Object.keys(operation.inputSchema.properties)) {
    defaults[name] =
      original?.[name] !== undefined && !relations?.some((relation) => relation.field === name)
        ? String(original[name])
        : "";
  }
  if (keyedHostWrite || flow?.role === "start") defaults.request_key = key;
  const {
    control,
    handleSubmit,
    setValue,
    formState: { isDirty, isSubmitting },
  } = useForm<Draft>({ defaultValues: defaults });
  const requestKey = useWatch({ control, name: "request_key" }) ?? "";
  const idField = useWatch({ control, name: "id" });
  const target = Number(original?.id ?? idField);
  const enabledSlot =
    keyedHostWrite && actorScope && Number.isSafeInteger(target) && target > 0
      ? hostAttemptSlot(actorScope, operation.name, target)
      : undefined;
  const stored = enabledSlot && pendingHostAttempt(enabledSlot);
  const held =
    submitted ?? (enabledSlot && stored ? { slot: enabledSlot, key: stored, target } : undefined);
  function finishReview() {
    if (!held) return;
    releaseHostAttempt(held.slot, held.key);
    setSubmitted(undefined);
    setFeedback("");
    setValue("request_key", crypto.randomUUID(), { shouldDirty: false });
  }
  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const send = async (draft: Draft, retry?: NonNullable<typeof held>) => {
    if (submitLock.current || (held && held !== retry)) return;
    submitLock.current = true;
    setFeedback("");
    let attempt: typeof submitted;
    try {
      if (draftModel.generation !== model.generation || draftModel.version !== model.version)
        throw new Error("模型已更新。请保留需要的输入，重新打开表单后核对最新字段。");
      if (retry) {
        setValue("request_key", retry.key, { shouldDirty: false });
        draft = { ...draft, request_key: retry.key };
      }
      if (keyedHostWrite && !isHostRequestKey(draft.request_key))
        throw new Error("请求编号须为 1 至 90 个字母、数字、下划线或短横线。");
      const input = actionInputs(operation, draft, original);
      if (original) {
        if (entity?.role === "edit" && !Object.keys(input).length)
          throw new Error("请至少修改一项内容。");
        for (const name of ["id", "revision"]) {
          const value = original[name];
          if (name in operation.inputSchema.properties && value !== undefined) input[name] = value;
        }
      }
      if (keyedHostWrite) {
        const target = input.id;
        if (
          !actorScope ||
          typeof target !== "number" ||
          !Number.isSafeInteger(target) ||
          target < 1
        )
          throw new Error("请核对宿主记录编号和登录状态。");
        const slot = hostAttemptSlot(actorScope, operation.name, target);
        if (retry && (slot !== retry.slot || pendingHostAttempt(slot) !== retry.key)) return;
        const reservation = reserveHostAttempt(slot, draft.request_key as string);
        const snapshot = { slot, key: reservation.key, target };
        setSubmitted(snapshot);
        if (!reservation.reserved && reservation.key !== retry?.key) return;
        attempt = snapshot;
        input.request_key = snapshot.key;
      } else if (entity?.role === "create" && "request_key" in operation.inputSchema.properties) {
        input.request_key ??= key;
      }
      const report = await invokeAction(operation, input, draftModel);
      if (attempt) releaseHostAttempt(attempt.slot, attempt.key);
      onSuccess(report);
    } catch (error) {
      let message = error instanceof Error ? error.message : "操作暂时不可用，输入已保留。";
      if (error instanceof Error && "code" in error && typeof error.code === "string") {
        if (flow?.role === "takeover" && error.code === "host_outcome_unverified")
          message = "原请求需要先核对。请由原执行方处理这一步，再尝试接管。";
        if (attempt && error.code === "host_unavailable")
          message = "外部系统暂时不可用。请先查回执，确认尚未下发后可使用原编号重试。";
        if (
          attempt &&
          ([
            "invalid_input",
            "model_changed",
            "operation_unavailable",
            "host_rejected",
            "host_access_denied",
            "authentication_required",
          ].includes(error.code) ||
            (!retry && error.code === "identity_changed"))
        ) {
          releaseHostAttempt(attempt.slot, attempt.key);
          setSubmitted(undefined);
        }
        onFailure?.(error.code);
      }
      setFeedback(message);
    } finally {
      submitLock.current = false;
    }
  };
  return (
    <form noValidate onSubmit={handleSubmit((draft) => send(draft))} className="space-y-4">
      <ActionTarget operation={operation} record={original} />
      <fieldset disabled={isSubmitting} className="min-w-0 space-y-5">
        {Object.entries(operation.inputSchema.properties).map(([name, schema]) => {
          if (original && (name === "id" || name === "revision")) return null;
          if (
            name === "request_key" &&
            (flow?.role === "advance" || flow?.role === "takeover") &&
            original?.request_key
          )
            return (
              <div key={name} className="space-y-2">
                <Label htmlFor={`${fixedFieldId}-flow`}>流程编号</Label>
                <Input id={`${fixedFieldId}-flow`} value={String(original.request_key)} readOnly />
              </div>
            );
          if (held && name === "id")
            return (
              <div key={name} className="space-y-2">
                <Label htmlFor={`${fixedFieldId}-target`}>{schema.title}</Label>
                <Input id={`${fixedFieldId}-target`} value={held.target} readOnly />
              </div>
            );
          const relation = relations?.find((item) => item.field === name);
          const current =
            relation && original?.[name] !== undefined
              ? String(original[`${name}_label`] ?? original[name])
              : undefined;
          const field = (
            <FormField
              key={name}
              control={control}
              operation={operation.name}
              name={name}
              schema={schema}
              required={operation.inputSchema.required.includes(name)}
              relation={relation}
              current={current}
            />
          );
          return name === "request_key" &&
            (keyedHostWrite || entity?.role === "create" || flow?.role === "start") ? (
            <Collapsible
              key={name}
              open={!!held || requestOptionsOpen}
              onOpenChange={setRequestOptionsOpen}
            >
              <CollapsibleTrigger asChild>
                <Button type="button" variant="outline" size="sm">
                  <ChevronDown aria-hidden />
                  {keyedHostWrite ? "请求编号与执行核对" : "请求选项"}
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent forceMount className="space-y-3 pt-3 data-[state=closed]:hidden">
                {keyedHostWrite && (
                  <p className="text-xs text-muted-foreground">
                    核对或重试同一次操作时，请使用同一个编号。
                  </p>
                )}
                {held ? (
                  <div className="space-y-2">
                    <Label htmlFor={`${fixedFieldId}-request`}>已提交的请求编号</Label>
                    <Input id={`${fixedFieldId}-request`} value={held.key} readOnly />
                  </div>
                ) : (
                  field
                )}
                {keyedHostWrite && (
                  <HostReceipt
                    actorScope={actorScope}
                    operation={operation.name}
                    requestKey={held?.key ?? requestKey}
                    onFinishReview={held ? finishReview : undefined}
                    onRetryUndispatched={
                      held ? () => void handleSubmit((draft) => send(draft, held))() : undefined
                    }
                  />
                )}
              </CollapsibleContent>
            </Collapsible>
          ) : (
            field
          );
        })}
      </fieldset>
      {entity?.role === "edit" && original && (
        <EditPreview operation={operation} record={original} control={control} />
      )}
      {feedback && (
        <Alert variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertDescription>{feedback}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap justify-end gap-2 border-t pt-4">
        {onCancel && (
          <Button type="button" variant="outline" disabled={isSubmitting} onClick={onCancel}>
            {held ? "关闭" : "取消"}
          </Button>
        )}
        {!held || isSubmitting ? (
          <Button type="submit" disabled={isSubmitting}>
            {isSubmitting && <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />}
            {isSubmitting ? "正在处理…" : operation.title}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
