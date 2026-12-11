import { useState } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { useTheme } from "next-themes";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { MenuItem } from "@/components/ui/menu-item";
import { Tooltip } from "@/components/ui/tooltip";
import { SidebarUserFooter } from "@/components/sidebar-app/user-footer";
import { useIcons } from "@/lib/icon-context";
import { me, switchIdentity } from "@/app/session";
import { useAgents, useCaseList } from "@/app/hooks";
import { Avatar } from "@/features/people";
import { StartCaseDialog } from "@/features/start-case";

export function AppSidebar() {
  const icons = useIcons();
  const { theme, setTheme } = useTheme();
  const agents = useAgents();
  const waiting = useCaseList({ waitingOn: "me" });
  const location = useRouterState({ select: (s) => s.location });
  const [starting, setStarting] = useState(false);
  const search = location.search as { waiting?: boolean; agent?: string };
  const onCases = location.pathname === "/cases";

  return (
    <Sidebar variant="inset">
      <SidebarHeader>
        <div className="flex items-center gap-2 px-2 py-1.5">
          <span className="size-2.5 bg-[color:var(--fluid-accent)]" />
          <span className="text-[length:var(--fs-body,13px)] font-semibold text-foreground">Preprocess</span>
          <span className={`ml-auto size-1.5 rounded-full ${waiting.connected ? "bg-[color:var(--fluid-accent)]" : "bg-red-500"}`} title={waiting.connected ? "Live" : "Reconnecting"} />
        </div>
        <SidebarMenu aria-label="Actions">
          <SidebarMenuItem>
            <SidebarMenuButton icon={icons.plus} onClick={() => setStarting(true)}>
              New case
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton icon={icons.inbox} isActive={onCases && !!search.waiting} render={<Link to="/cases" search={{ waiting: true }} />}>
                Waiting on me
                {waiting.rows && waiting.rows.length > 0 && (
                  <span className="ml-auto bg-[color:var(--fluid-accent)] px-1.5 text-[11px] leading-4 font-medium text-white">{waiting.rows.length}</span>
                )}
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton icon={icons.folder} isActive={onCases && !search.waiting && !search.agent} render={<Link to="/cases" search={{}} />}>
                All cases
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
        {agents.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>Agents</SidebarGroupLabel>
            <SidebarMenu>
              {agents.map((a) => (
                <SidebarMenuItem key={a.name}>
                  <SidebarMenuButton dot="ring" isActive={onCases && search.agent === a.name} render={<Link to="/cases" search={{ agent: a.name }} />}>
                    {a.name}
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>
        )}
      </SidebarContent>

      <SidebarFooter>
        <div className="flex items-center gap-1 pr-1.5">
          <SidebarUserFooter
            name={me}
            avatar={<Avatar id={me} size={20} />}
            className="min-w-0 flex-1"
            menu={
              <MenuItem
                index={0}
                icon={icons.user}
                label="Switch person…"
                onSelect={() => {
                  const id = prompt("Work as", me)?.trim();
                  if (id && id !== me) switchIdentity(id);
                }}
              />
            }
          />
          <Tooltip content="Theme (D)" side="top">
            <Button variant="ghost" size="icon-compact" aria-label="Theme" className="size-6 shrink-0" onClick={() => setTheme(theme === "dark" ? "light" : theme === "light" ? "system" : "dark")}>
              {theme === "dark" ? <icons.moon /> : theme === "light" ? <icons.sun /> : <icons.monitor />}
            </Button>
          </Tooltip>
        </div>
      </SidebarFooter>
      <StartCaseDialog open={starting} onOpenChange={setStarting} agents={agents} />
    </Sidebar>
  );
}
