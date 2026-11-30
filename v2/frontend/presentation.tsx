import { badgeVariants, Card, CardTitle } from "@linchkit/ui-kit/components";
import { cn } from "@linchkit/ui-kit/lib/utils";
import type { ComponentProps } from "react";

export function Surface({
  as: Tag = "section",
  className,
  children,
  ...props
}: ComponentProps<"section"> & { as?: "section" | "article" }) {
  return (
    <Tag className="min-w-0" {...props}>
      <Card className={cn("gap-0 p-0", className)}>{children}</Card>
    </Tag>
  );
}

export function SurfaceTitle({ className, ...props }: ComponentProps<"h2">) {
  return (
    <CardTitle>
      <h2 className={cn("flex items-center gap-2", className)} {...props} />
    </CardTitle>
  );
}

export type StatusTone = "success" | "warning" | "danger" | "info" | "neutral";

const statusVariant = {
  danger: "destructive",
  info: "secondary",
  neutral: "secondary",
  success: "default",
  warning: "outline",
} as const satisfies Record<
  StatusTone,
  NonNullable<Parameters<typeof badgeVariants>[0]>["variant"]
>;

export function StatusBadge({
  tone = "neutral",
  children,
  className,
}: Pick<ComponentProps<"span">, "children" | "className"> & { tone?: StatusTone }) {
  return (
    <span
      data-slot="status-badge"
      data-tone={tone}
      className={cn(badgeVariants({ variant: statusVariant[tone] }), "gap-1.5", className)}
    >
      {children}
    </span>
  );
}
