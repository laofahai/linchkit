import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  TooltipProvider,
} from "@linchkit/ui-kit/components";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { readJSON, type Session } from "./api";
import { WorkspaceShell } from "./shell";
import { Workbench } from "./workbench";

export type WorkSearch = {
  view?: string;
  id?: string;
  list?: string;
  state?: string;
  task?: string;
};

const rootRoute = createRootRoute({
  validateSearch: (search: Record<string, unknown>): WorkSearch => {
    const result: WorkSearch = {};
    for (const name of ["view", "id", "list", "state", "task"] as const) {
      const value = search[name];
      if (typeof value === "string" && value.length <= 256) result[name] = value;
    }
    return result;
  },
});

const Investigations = lazy(() => import("./investigations"));
const investigationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/investigations",
  validateSearch: (search: Record<string, unknown>): { job?: string } =>
    typeof search.job === "string" && search.job.length <= 256 ? { job: search.job } : {},
  component: InvestigationWorkspace,
});

function InvestigationWorkspace() {
  const { job } = investigationRoute.useSearch();
  const session = useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => readJSON<Session>("/api/session", signal),
  });
  const version = useQuery({
    queryKey: ["application-name"],
    queryFn: ({ signal }) => readJSON<{ application: string }>("/version", signal),
  });
  return (
    <WorkspaceShell
      appName={version.data?.application}
      organization={session.data?.organization}
      canInvestigate={session.data?.canInvestigate}
      section="investigations"
    >
      <main id="content" tabIndex={-1} className="min-w-0 space-y-6 p-4 sm:p-6">
        <Suspense fallback={<p role="status">正在加载业务复查…</p>}>
          <Investigations job={job} />
        </Suspense>
      </main>
    </WorkspaceShell>
  );
}

const routeTree = rootRoute.addChildren([
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <Workbench search={rootRoute.useSearch()} />,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/definition",
    component: () => <Workbench search={{}} section="definition" />,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/account",
    component: () => <Workbench search={{}} section="account" />,
  }),
  investigationRoute,
]);
const router = createRouter({
  routeTree,
  defaultErrorComponent: ({ reset }) => (
    <RouterMessage title="页面加载失败" description="请重试，或返回工作台。">
      <Button onClick={reset}>重试</Button>
    </RouterMessage>
  ),
  defaultNotFoundComponent: () => (
    <RouterMessage title="找不到这个页面" description="请从工作台重新打开业务记录。" />
  ),
  parseSearch: (search) => Object.fromEntries(new URLSearchParams(search)),
  stringifySearch: (search) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(search))
      if (typeof value === "string") params.set(key, value);
    return params.size ? `?${params}` : "";
  },
});

function RouterMessage({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: React.ReactNode;
}) {
  return (
    <main className="mx-auto flex min-h-svh max-w-lg items-center p-4">
      <Alert>
        <CircleAlert aria-hidden />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>{description}</AlertDescription>
        <div className="col-start-2 flex flex-wrap gap-2 pt-2">
          {children}
          <Button asChild variant="outline">
            <a href="/">返回工作台</a>
          </Button>
        </div>
      </Alert>
    </main>
  );
}
const client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 10_000 }, mutations: { retry: false } },
});
const element = document.getElementById("root");
if (!element) throw new Error("Missing LinchKit workspace root");
createRoot(element).render(
  <QueryClientProvider client={client}>
    <TooltipProvider>
      <RouterProvider router={router} />
    </TooltipProvider>
  </QueryClientProvider>,
);
