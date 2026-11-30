import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
  Separator,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@linchkit/ui-kit/components";
import { Link, useRouter } from "@tanstack/react-router";
import { Building2, Cable, ClipboardList, LayoutDashboard, LogOut, Network } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { Brand } from "./shell-brand";

const navigation = [
  { path: "/", title: "工作台", icon: LayoutDashboard },
  { path: "/investigations", title: "业务复查", icon: ClipboardList },
  { path: "/definition", title: "应用定义", icon: Network },
  { path: "/account", title: "连接与授权", icon: Cable },
] as const;

type ShellProps = {
  appName?: string;
  organization?: string;
  canInvestigate?: boolean;
  section?: "definition" | "account" | "investigations";
  businessNav?: ReactNode;
  children: ReactNode;
};

function WorkspaceNavigation({
  canInvestigate,
  section,
  businessNav,
}: Pick<ShellProps, "canInvestigate" | "section" | "businessNav">) {
  const router = useRouter();
  const { setOpenMobile } = useSidebar();
  const activePath = section ? `/${section}` : "/";
  useEffect(
    () => router.subscribe("onBeforeNavigate", () => setOpenMobile(false)),
    [router, setOpenMobile],
  );
  return (
    <Sidebar>
      <SidebarHeader>
        <Brand />
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label="应用导航">
          <SidebarGroup>
            <SidebarMenu>
              {navigation.map(({ path, title, icon: Icon }) =>
                path === "/investigations" && !canInvestigate ? null : (
                  <SidebarMenuItem key={path}>
                    <SidebarMenuButton asChild isActive={activePath === path}>
                      <Link
                        to={path}
                        search={{}}
                        activeOptions={{ exact: true }}
                        aria-current={activePath === path ? "page" : undefined}
                        onClick={() => setOpenMobile(false)}
                      >
                        <Icon aria-hidden />
                        <span>{title}</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ),
              )}
            </SidebarMenu>
          </SidebarGroup>
        </nav>
        {businessNav && (
          <nav id="work-nav" aria-label="业务工作区">
            {businessNav}
          </nav>
        )}
      </SidebarContent>
      <SidebarFooter>
        <form method="post" action="/api/sign-out">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton type="submit">
                <LogOut aria-hidden />
                <span>切换账号</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </form>
      </SidebarFooter>
    </Sidebar>
  );
}

function NavigationTrigger() {
  const { isMobile, openMobile, open } = useSidebar();
  const trigger = useRef<HTMLButtonElement>(null);
  const hadMobileMenu = useRef(false);
  useEffect(() => {
    if (hadMobileMenu.current && !openMobile && isMobile) trigger.current?.focus();
    hadMobileMenu.current = openMobile;
  }, [isMobile, openMobile]);
  return (
    <SidebarTrigger
      ref={trigger}
      aria-label="业务导航"
      aria-expanded={isMobile ? openMobile : open}
    />
  );
}

export function WorkspaceShell({ children, ...props }: ShellProps) {
  const app = props.appName || "LinchKit";
  const title = navigation.find(({ path }) => path === `/${props.section}`)?.title ?? "工作台";
  useEffect(() => {
    document.title = `${app} · ${title}`;
  }, [app, title]);
  return (
    <SidebarProvider>
      <a
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:bg-background focus:p-2"
        href="#content"
      >
        跳转到内容
      </a>
      <WorkspaceNavigation {...props} />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex min-h-14 items-center gap-3 border-b px-4 sm:px-6">
          <NavigationTrigger />
          <Separator orientation="vertical" className="data-[orientation=vertical]:h-4" />
          <Breadcrumb className="min-w-0">
            <BreadcrumbList className="flex-nowrap">
              <BreadcrumbItem className="hidden min-w-0 sm:flex">
                <span className="truncate">{app}</span>
              </BreadcrumbItem>
              <BreadcrumbSeparator className="hidden sm:block" />
              <BreadcrumbItem className="shrink-0">
                <BreadcrumbPage>{title}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
          {props.organization && (
            <span
              className="ml-auto hidden min-w-0 max-w-64 items-center gap-2 text-sm text-muted-foreground sm:flex"
              title={props.organization}
            >
              <Building2 className="size-4 shrink-0" aria-hidden />
              <span className="truncate">{props.organization}</span>
            </span>
          )}
        </header>
        {children}
      </div>
    </SidebarProvider>
  );
}
