import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@linchkit/ui-kit/components";
import { Link } from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import type { WorkSearch } from "./main";

export function NavGroup({
  label,
  icon: Icon,
  links,
}: {
  label: string;
  icon: LucideIcon;
  links: { text: string; search: WorkSearch; active: boolean }[];
}) {
  if (!links.length) return null;
  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {links.map((item) => (
            <SidebarMenuItem key={JSON.stringify(item.search)}>
              <SidebarMenuButton asChild isActive={item.active} tooltip={item.text}>
                <Link
                  to="/"
                  search={item.search}
                  activeOptions={{ exact: true }}
                  aria-current={item.active ? "page" : undefined}
                >
                  <Icon aria-hidden />
                  <span>{item.text}</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}
