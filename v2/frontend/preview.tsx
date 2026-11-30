import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Label,
  NativeSelect,
  NativeSelectOption,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@linchkit/ui-kit/components";
import { QueryClient, QueryClientProvider, useMutation, useQuery } from "@tanstack/react-query";
import { CircleAlert } from "lucide-react";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { Report } from "../core";
import { type CatalogOperation, invokeAction, type Model, readJSON } from "./api";
import { ActionReceipt } from "./receipt";
import { Brand } from "./shell-brand";

const decisions = [
  { name: "approve_save_review", label: "更新这份示例报告", variant: "default" },
  { name: "reject_save_review", label: "保留原报告", variant: "outline" },
] as const;

function invokeSample(model: Model, operation: CatalogOperation, value: string) {
  const parameter = operation.inputSchema.required[0];
  if (!parameter) throw new Error("当前动作缺少演练参数。");
  return invokeAction(operation, { [parameter]: value }, model);
}

function PreviewReview({ model, operation }: { model: Model; operation: CatalogOperation }) {
  const source = useQuery({
    queryKey: ["preview-review", model.version],
    queryFn: () => invokeSample(model, operation, "OBS-001"),
  });
  const decision = useMutation({
    mutationFn: (choice: CatalogOperation) => {
      if (!source.data?.review) throw new Error("请先读取复核建议。");
      return invokeSample(model, choice, source.data.review.proposal);
    },
    onSettled: () => source.refetch(),
  });
  const review = (decision.data ?? source.data)?.review;
  if (source.isPending) return <Skeleton className="h-36 w-full" aria-label="正在读取示例报告" />;
  if (!review) return <PreviewError>{source.error?.message ?? "无法读取示例报告。"}</PreviewError>;
  const pending = review.status === "pending";
  const approved = review.status === "approved";
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>运单保存调查</CardTitle>
          <CardDescription>{review.source}</CardDescription>
        </CardHeader>
        <CardContent>
          <Table aria-label="观察数据">
            <TableBody>
              {review.metrics.map(({ label, value }) => (
                <TableRow key={label}>
                  <TableCell className="whitespace-normal">{label}</TableCell>
                  <TableCell className="text-right tabular-nums">{value}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>报告中的待改内容</CardTitle>
          <CardDescription>此决定会更新本机的示例报告。</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">{review.change}</p>
          <Badge variant={pending ? "outline" : approved ? "default" : "secondary"}>
            {pending ? "待裁决" : approved ? "已更新报告" : "已保留原报告"}
          </Badge>
          {!pending && <p className="text-sm text-muted-foreground">{review.verification}</p>}
          {decision.error && <PreviewError>{decision.error.message}</PreviewError>}
        </CardContent>
        {pending && (
          <CardFooter className="flex flex-wrap gap-2">
            {decisions.map(({ name, label, variant }) => {
              const choice = model.operations.find((entry) => entry.name === name);
              return choice ? (
                <Button
                  key={name}
                  variant={variant}
                  disabled={decision.isPending}
                  onClick={() => decision.mutate(choice)}
                >
                  {label}
                </Button>
              ) : null;
            })}
          </CardFooter>
        )}
      </Card>
    </div>
  );
}

function PreviewShipment({ model, operation }: { model: Model; operation: CatalogOperation }) {
  const [id, setId] = useState("DEMO-001");
  const [result, setResult] = useState<Report>();
  const check = useMutation({
    mutationFn: () => invokeSample(model, operation, id),
    onSuccess: setResult,
  });
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>检查起运准备</CardTitle>
          <CardDescription>使用合成运单核对起运资料。</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              check.mutate();
            }}
          >
            <div className="grid gap-2">
              <Label htmlFor="preview-shipment">合成运单</Label>
              <NativeSelect
                id="preview-shipment"
                value={id}
                disabled={check.isPending}
                onChange={(event) => {
                  setId(event.target.value);
                  setResult(undefined);
                  check.reset();
                }}
              >
                <NativeSelectOption value="DEMO-001">DEMO-001</NativeSelectOption>
                <NativeSelectOption value="DEMO-002">DEMO-002</NativeSelectOption>
              </NativeSelect>
            </div>
            <Button type="submit" disabled={check.isPending}>
              {check.isPending ? "正在检查…" : "检查"}
            </Button>
          </form>
        </CardContent>
      </Card>
      {check.error && <PreviewError>{check.error.message}</PreviewError>}
      {result && <ActionReceipt report={result} operation={operation} />}
    </div>
  );
}

function PreviewError({ children }: { children: string }) {
  return (
    <Alert variant="destructive" role="alert">
      <CircleAlert aria-hidden />
      <AlertTitle>操作未完成</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

function Preview() {
  const { data: model, error } = useQuery({
    queryKey: ["preview-model"],
    queryFn: ({ signal }) => readJSON<Model>("/api/model", signal),
  });
  const review = model?.operations.find(({ name }) => name === "review_save_observation");
  const shipment = model?.operations.find(({ name }) => name === "check_dispatch_readiness");
  return (
    <>
      <header className="flex h-14 items-center border-b px-4 sm:px-6">
        <Brand />
      </header>
      <main className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
        <div className="space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight">工作台预览</h1>
          <p className="text-sm text-muted-foreground">
            查看一份示例调查，或核对合成运单的起运资料。
          </p>
        </div>
        {error && <PreviewError>{error.message}</PreviewError>}
        {model && review && <PreviewReview model={model} operation={review} />}
        {model && shipment && <PreviewShipment model={model} operation={shipment} />}
      </main>
    </>
  );
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const element = document.getElementById("root");
if (!element) throw new Error("Missing preview root");
createRoot(element).render(
  <QueryClientProvider client={client}>
    <Preview />
  </QueryClientProvider>,
);
