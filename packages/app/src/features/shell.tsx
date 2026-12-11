import { useEffect, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { spring } from "@/lib/springs";
import { Link, useRouterState } from "@tanstack/react-router";
import { useTheme } from "next-themes";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { MenuItem } from "@/components/ui/menu-item";
import { Tooltip } from "@/components/ui/tooltip";
import { SidebarUserFooter } from "@/components/sidebar-app/user-footer";
import { useIcons, type IconComponent } from "@/lib/icon-context";
import { fontWeights } from "@/lib/font-weight";
import { cn } from "@/lib/utils";
import { me, switchIdentity } from "@/app/session";
import { useAgents, useCaseList } from "@/app/hooks";
import { Avatar } from "@/features/people";
import { StartCaseDialog } from "@/features/start-case";

const COLLAPSED_KEY = "preprocess.sidebar.collapsed";
const SIDEBAR_WIDTH = 256;
const RAIL_WIDTH = 52;

type Nav = { to: "/inbox" | "/cases" | "/agents"; label: string; icon: IconComponent; badge?: number };

/** The app: a full-height sidebar on the left (it collapses to icons) and the page, full height, on the right. */
export function AppShell({ children }: { children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  useEffect(() => localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0"), [collapsed]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key !== "[" || e.metaKey || e.ctrlKey || e.altKey || t?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t?.tagName ?? "")) return;
      setCollapsed((c) => !c);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const icons = useIcons();
  const PanelLeft = icons["panel-left"];
  const reduceMotion = useReducedMotion() ?? false;
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const inbox = useCaseList({ waitingOn: "me" });
  const [starting, setStarting] = useState(false);
  const agents = useAgents();
  const nav: Nav[] = [
    { to: "/inbox", label: "Inbox", icon: icons.inbox, ...(inbox.rows?.length ? { badge: inbox.rows.length } : {}) },
    { to: "/cases", label: "Cases", icon: icons.folder },
    { to: "/agents", label: "Agents", icon: icons.brain },
  ];
  const current = (to: string) => pathname === to || pathname.startsWith(`${to}/`);
  const toggle = () => setCollapsed((c) => !c);

  return (
    <SidebarProvider shortcut={null} className="h-svh overflow-hidden">
      <motion.aside
        initial={false}
        animate={{ width: collapsed ? RAIL_WIDTH : SIDEBAR_WIDTH }}
        transition={reduceMotion ? { duration: 0 } : spring.slow}
        className="relative h-svh shrink-0 overflow-hidden border-r border-border bg-[color:var(--app-sidebar)]"
      >
        <AnimatePresence initial={false}>
          {collapsed ? (
            <motion.div key="rail" className="absolute inset-y-0 left-0" style={{ width: RAIL_WIDTH }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: spring.fast.exit }} transition={spring.moderate}>
              <IconRail nav={nav} current={current} onExpand={toggle} onNew={() => setStarting(true)} live={inbox.connected} />
            </motion.div>
          ) : (
            <motion.div key="full" className="absolute inset-y-0 left-0" style={{ width: SIDEBAR_WIDTH }} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -8, transition: spring.fast.exit }} transition={spring.moderate}>
        <Sidebar collapsible="none" variant="sidebar" bordered={false} className="!bg-transparent" style={{ width: SIDEBAR_WIDTH }}>
          <SidebarHeader>
            <div className="flex h-9 items-center gap-2 pl-1.5 pr-0.5">
              <OrgTile />
              <span className="min-w-0 flex-1 truncate text-[length:var(--fs-body,13px)] text-foreground" style={{ fontVariationSettings: fontWeights.semibold }}>
                Preprocess
              </span>
              <LiveDot live={inbox.connected} />
              <Tooltip content="Collapse sidebar" shortcut="[" side="bottom">
                <Button variant="ghost" size="icon-compact" aria-label="Collapse sidebar" onClick={toggle}>
                  <PanelLeft />
                </Button>
              </Tooltip>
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
              <SidebarMenu aria-label="Primary navigation" className="gap-1">
                {nav.map((item) => (
                  <SidebarMenuItem key={item.to}>
                    <SidebarMenuButton icon={item.icon} isActive={current(item.to)} render={<Link to={item.to} />}>
                      {item.label}
                    </SidebarMenuButton>
                    {item.badge ? <SidebarMenuBadge>{item.badge}</SidebarMenuBadge> : null}
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroup>
          </SidebarContent>
          <SidebarFooter>
            <UserMenu />
          </SidebarFooter>
        </Sidebar>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[color:var(--app-canvas)]">{children}</main>
      <StartCaseDialog open={starting} onOpenChange={setStarting} agents={agents} />
    </SidebarProvider>
  );
}

function OrgTile() {
  return <span className="flex size-5 shrink-0 items-center justify-center bg-[color:var(--fluid-accent)] text-[11px] font-semibold text-white">P</span>;
}

function LiveDot({ live }: { live: boolean }) {
  return (
    <Tooltip content={live ? "Live" : "Reconnecting…"} side="bottom">
      <span className={cn("mx-1 size-1.5 shrink-0 rounded-full", live ? "bg-[color:var(--fluid-accent)]" : "bg-amber-500")} />
    </Tooltip>
  );
}

function IconRail({ nav, current, onExpand, onNew, live }: { nav: Nav[]; current: (to: string) => boolean; onExpand: () => void; onNew: () => void; live: boolean }) {
  const icons = useIcons();
  const PanelLeft = icons["panel-left"];
  const { theme, setTheme } = useTheme();
  const item = "relative flex size-9 items-center justify-center text-muted-foreground hover:bg-hover hover:text-foreground";
  return (
    <nav aria-label="Primary navigation" className="flex h-svh w-[52px] shrink-0 flex-col items-center gap-1 py-2">
      <Tooltip content="Expand sidebar" shortcut="[" side="right">
        <button type="button" aria-label="Expand sidebar" className={item} onClick={onExpand}>
          <PanelLeft className="size-4" />
        </button>
      </Tooltip>
      <Tooltip content="New case" side="right">
        <button type="button" aria-label="New case" className={item} onClick={onNew}>
          <icons.plus className="size-4" />
        </button>
      </Tooltip>
      <div className="my-1 h-px w-6 bg-border" />
      {nav.map((n) => (
        <Tooltip key={n.to} content={n.label} side="right">
          <Link to={n.to} aria-label={n.label} className={cn(item, current(n.to) && "bg-active text-foreground")}>
            <n.icon className="size-4" />
            {n.badge ? <span className="absolute right-1 top-1 min-w-3.5 bg-[color:var(--fluid-accent)] px-0.5 text-center text-[9px] leading-3.5 text-white">{n.badge}</span> : null}
          </Link>
        </Tooltip>
      ))}
      <div className="mt-auto flex flex-col items-center gap-1">
        <span className={cn("size-1.5 rounded-full", live ? "bg-[color:var(--fluid-accent)]" : "bg-amber-500")} />
        <Tooltip content="Theme" side="right">
          <button type="button" aria-label="Theme" className={item} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
            {theme === "dark" ? <icons.moon className="size-4" /> : <icons.sun className="size-4" />}
          </button>
        </Tooltip>
        <Tooltip content={me} side="right">
          <button type="button" aria-label="Switch person" className="flex size-9 items-center justify-center" onClick={askIdentity}>
            <Avatar id={me} size={22} />
          </button>
        </Tooltip>
      </div>
    </nav>
  );
}

function askIdentity() {
  const id = prompt("Work as", me)?.trim();
  if (id && id !== me) switchIdentity(id);
}

function UserMenu() {
  const icons = useIcons();
  const { resolvedTheme, setTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  return (
    <SidebarUserFooter
      name={me}
      avatar={<Avatar id={me} size={20} />}
      menu={
        <>
          <MenuItem index={0} icon={icons.user} label="Switch person…" onSelect={askIdentity} />
          <MenuItem index={1} icon={dark ? icons.sun : icons.moon} label={dark ? "Light mode" : "Dark mode"} onSelect={() => setTheme(dark ? "light" : "dark")} />
        </>
      }
    />
  );
}
