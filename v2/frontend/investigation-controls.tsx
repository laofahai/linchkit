import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Badge,
  Button,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Label,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@linchkit/ui-kit/components";
import { ChevronDown, CircleAlert, RotateCw } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import type { Observation } from "../background/investigation";
import { compactTimes, statusNames } from "./investigation-api";

export function ReviewStatus({ state }: { state: keyof typeof statusNames }) {
  const variant =
    state === "failed" || state === "rejected"
      ? "destructive"
      : state === "succeeded" || state === "approved" || state === "finding"
        ? "default"
        : state === "cancelled" || state === "no_finding"
          ? "outline"
          : "secondary";
  return <Badge variant={variant}>{statusNames[state]}</Badge>;
}

export function ReviewError({ error, retry }: { error: Error; retry?: () => void }) {
  return (
    <Alert variant="destructive" role="alert">
      <CircleAlert />
      <AlertDescription>
        {error.message}
        {retry && (
          <Button variant="outline" size="sm" type="button" onClick={retry}>
            <RotateCw data-icon="inline-start" />
            重新读取
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

export function ReviewDetails({
  title,
  children,
  defaultOpen,
  onOpenChange,
}: {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <Collapsible defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" type="button">
          <ChevronDown data-icon="inline-start" />
          {title}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 pt-2">{children}</CollapsibleContent>
    </Collapsible>
  );
}

export function ReviewSelect({
  label,
  value,
  options,
  onChange,
  name,
  disabled,
}: {
  label: string;
  value: string;
  options: Record<string, string>;
  onChange: (value: string) => void;
  name?: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Select name={name} value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id}>
          <SelectValue placeholder="请选择" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {Object.entries(options).map(([key, title]) => (
              <SelectItem key={key} value={key}>
                {title}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}

export function EvidenceChoices({ evidence, label }: { evidence: Observation[]; label: string }) {
  const id = useId();
  return (
    <fieldset className="grid min-w-0 gap-3">
      <legend className="mb-3 text-sm font-medium">{label}</legend>
      {evidence.map((item, index) => (
        <div key={item.id} className="flex items-start gap-2">
          <Checkbox id={`${id}-${index}`} name="evidenceIds" value={item.id} />
          <Label className="leading-relaxed" htmlFor={`${id}-${index}`}>
            {compactTimes(item.summary)}
          </Label>
        </div>
      ))}
    </fieldset>
  );
}

export function ConfirmReviewAction({
  title,
  description,
  onConfirm,
  danger = false,
}: {
  title: string;
  description: string;
  onConfirm: () => Promise<void>;
  danger?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  async function confirm() {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await onConfirm();
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error("操作暂时无法完成。"));
    } finally {
      setPending(false);
    }
  }
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setError(undefined);
        setOpen(next);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button type="button" variant={danger ? "outline" : "default"}>
          {title}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription className="wrap-break-word">{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <ReviewError error={error} />}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>取消</AlertDialogCancel>
          <Button
            type="button"
            variant={danger ? "destructive" : "default"}
            disabled={pending}
            onClick={() => void confirm()}
          >
            {pending ? "正在处理…" : "确认"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
