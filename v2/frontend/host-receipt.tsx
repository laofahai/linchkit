import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  AlertTitle,
  Button,
} from "@linchkit/ui-kit/components";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, CircleX, Clock3, FileSearch } from "lucide-react";
import { type HostActionReceipt, hostReceiptPath, isHostRequestKey } from "../host-attempt-receipt";
import { StatusBadge, type StatusTone } from "./presentation";

const outcomes = {
  not_dispatched: {
    title: "宿主未收到本次操作",
    detail: "连接恢复后，可使用原请求编号和相同输入重试。",
  },
  pending: {
    title: "已登记，等待完成回执",
    detail: "稍后再次查询这个请求编号，也可以在外部系统核对原记录。",
  },
  unverified: {
    title: "执行结果待核实",
    detail: "请先在外部系统核对原记录。这次请求可能已经生效。",
  },
  verified: {
    title: "本次执行已核实",
    detail: "此回执记录的是本次请求完成时的结果。",
  },
  rejected: { title: "本次执行被拒绝", detail: "请核对宿主的权限、记录状态或业务条件。" },
} satisfies Record<HostActionReceipt["status"], { title: string; detail: string }>;

const receiptTones = {
  pending: "info",
  not_dispatched: "info",
  unverified: "warning",
  verified: "success",
  rejected: "danger",
} satisfies Record<HostActionReceipt["status"], StatusTone>;

export function HostReceipt({
  actorScope,
  operation,
  requestKey,
  onFinishReview,
  onRetryUndispatched,
}: {
  actorScope: string;
  operation: string;
  requestKey: string;
  onFinishReview?: () => void;
  onRetryUndispatched?: () => void;
}) {
  const client = useQueryClient();
  const queryKey = ["host-receipt", actorScope, operation, requestKey];
  const receipt = useQuery({
    queryKey,
    gcTime: 0,
    enabled: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(hostReceiptPath(operation, requestKey), {
        signal,
        cache: "no-store",
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("暂时无法读取执行回执，请核对登录状态后重试。");
      return (await response.json()) as HostActionReceipt;
    },
  });
  const latest = receipt.isError || receipt.isFetching ? undefined : receipt.data;
  const outcome = latest && outcomes[latest.status];
  const Icon = latest
    ? {
        pending: Clock3,
        not_dispatched: CircleAlert,
        unverified: CircleAlert,
        rejected: CircleX,
        verified: CircleCheck,
      }[latest.status]
    : undefined;
  return (
    <div className="space-y-2 pt-3">
      {onFinishReview && !latest && !receipt.isFetching && !receipt.isError && (
        <p className="text-sm text-foreground">
          已保留本次请求编号。请先查回执，再决定是否发起新的操作。
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          type="button"
          variant="outline"
          disabled={!isHostRequestKey(requestKey) || receipt.isFetching}
          onClick={() => void receipt.refetch()}
        >
          <FileSearch aria-hidden="true" />
          {receipt.isFetching ? "正在查询…" : "查询执行回执"}
        </Button>
        {latest?.status === "not_dispatched" &&
          latest.retryAllowed !== false &&
          onRetryUndispatched && (
            <Button
              size="sm"
              type="button"
              onClick={() => {
                void client.resetQueries({ queryKey, exact: true });
                onRetryUndispatched();
              }}
            >
              使用原编号重试
            </Button>
          )}
        {onFinishReview && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button size="sm" type="button" variant="ghost">
                结束本次核对
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>已在外部系统核对这次操作？</AlertDialogTitle>
                <AlertDialogDescription>
                  请先确认原请求的执行结果。结束后，再次提交将使用新的请求编号。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>继续核对</AlertDialogCancel>
                <AlertDialogAction onClick={onFinishReview}>确认已核对</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>
      <div role="status" aria-live="polite" className="space-y-1 text-sm text-muted-foreground">
        {receipt.isError && (
          <Alert variant="destructive">
            <AlertDescription>{receipt.error.message}</AlertDescription>
          </Alert>
        )}
        {latest === null && <p>未找到可查看的回执。请核对请求编号和当前账号。</p>}
        {latest && outcome && Icon && (
          <Alert role="status">
            <Icon aria-hidden="true" />
            <AlertTitle>
              <StatusBadge tone={receiptTones[latest.status]}>{outcome.title}</StatusBadge>
            </AlertTitle>
            <AlertDescription>
              {latest.retryAllowed === false
                ? "该请求编号已封存。请通过流程回执继续处理。"
                : outcome.detail}
              <p className="text-xs">
                登记于{" "}
                <time dateTime={latest.startedAt}>
                  {new Date(latest.startedAt).toLocaleString()}
                </time>
              </p>
              {latest.finishedAt && (
                <p className="text-xs">
                  结束于{" "}
                  <time dateTime={latest.finishedAt}>
                    {new Date(latest.finishedAt).toLocaleString()}
                  </time>
                </p>
              )}
            </AlertDescription>
          </Alert>
        )}
      </div>
    </div>
  );
}
