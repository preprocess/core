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
              <IconRail nav={nav} current={current} onExpand={toggle} onNew={() => setStarting(true)} />
            </motion.div>
          ) : (
            <motion.div key="full" className="absolute inset-y-0 left-0" style={{ width: SIDEBAR_WIDTH }} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -8, transition: spring.fast.exit }} transition={spring.moderate}>
        <Sidebar collapsible="none" variant="sidebar" bordered={false} className="!bg-transparent" style={{ width: SIDEBAR_WIDTH }}>
          <SidebarHeader>
            <div className="flex h-10 items-center gap-2 pl-1 pr-0.5">
              <OrgTile />
              <span className="min-w-0 flex-1 truncate text-[length:var(--fs-body,13px)] font-semibold text-foreground">{ORG.name}</span>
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

/** The organization: its logo in a tile. The logo and name are the org's own; until orgs exist, Preprocess's. */
const ORG = { name: "Preprocess" };

export function OrgTile({ size = 24 }: { size?: number }) {
  return (
    <span className="flex shrink-0 items-center justify-center rounded-md border border-border bg-background" style={{ width: size, height: size }}>
      <Mark className="h-[52%] w-auto" />
    </span>
  );
}

/** The Preprocess mark. Its width is 1.292 times its height. */
export function Mark({ className, style }: { className?: string; style?: React.CSSProperties }) {
  return (
    <svg viewBox="0 0 150 116" fill="none" aria-hidden className={cn("shrink-0", className)} style={style}>
      <path d="M71.7635 71.6752C71.7635 52.6862 64.2027 34.475 50.7444 21.0477C37.2862 7.6205 19.0329 0.0771484 0 0.0771484C0 19.0661 7.56077 37.2774 21.019 50.7046C34.4773 64.1319 52.7306 71.6752 71.7635 71.6752Z" fill="#10B981" />
      <path d="M71.7635 71.6753C60.0012 71.6753 48.7207 76.3371 40.4035 84.6351C32.0863 92.9332 27.4137 104.188 27.4137 115.923C33.2378 115.923 39.0049 114.778 44.3856 112.555C49.7664 110.331 54.6555 107.072 58.7738 102.963C62.892 98.8543 66.1588 93.9765 68.3876 88.6081C70.6164 83.2398 71.7635 77.486 71.7635 71.6753Z" fill="#10B981" />
      <path d="M78.2366 71.6752C78.2366 52.6862 85.7973 34.475 99.2556 21.0477C112.714 7.6205 130.967 0.0771484 150 0.0771484C150 9.47954 148.144 18.7899 144.537 27.4766C140.931 36.1632 135.645 44.0561 128.981 50.7046C122.317 57.3531 114.406 62.627 105.699 66.2252C96.9925 69.8233 87.6607 71.6752 78.2366 71.6752Z" fill="#10B981" />
      <path d="M78.2366 71.6753C84.0607 71.6753 89.8277 72.8198 95.2085 75.0434C100.589 77.2671 105.478 80.5263 109.597 84.6351C113.715 88.7439 116.982 93.6217 119.21 98.9901C121.439 104.358 122.586 110.112 122.586 115.923C110.824 115.923 99.5435 111.261 91.2263 102.963C82.9091 94.665 78.2366 83.4105 78.2366 71.6753Z" fill="#10B981" />
    </svg>
  );
}

function IconRail({ nav, current, onExpand, onNew }: { nav: Nav[]; current: (to: string) => boolean; onExpand: () => void; onNew: () => void }) {
  const icons = useIcons();
  const PanelLeft = icons["panel-left"];
  const { theme, setTheme } = useTheme();
  const item = "relative flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-hover hover:text-foreground";
  return (
    <nav aria-label="Primary navigation" className="flex h-svh w-[52px] shrink-0 flex-col items-center gap-1 py-2">
      <Tooltip content="Expand sidebar" shortcut="[" side="right">
        <button type="button" aria-label="Expand sidebar" className={cn(item, "group/logo mb-1 hover:bg-transparent")} onClick={onExpand}>
          <span className="transition-opacity duration-100 group-hover/logo:opacity-0 group-focus-visible/logo:opacity-0">
            <OrgTile size={28} />
          </span>
          <span className="absolute inset-0 flex items-center justify-center rounded-lg opacity-0 transition-opacity duration-100 group-hover/logo:bg-hover group-hover/logo:opacity-100 group-focus-visible/logo:opacity-100">
            <PanelLeft className="size-4 -scale-x-100" />
          </span>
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
            {n.badge ? <span className="absolute right-1 top-1 min-w-3.5 rounded-full bg-[color:var(--fluid-accent)] px-1 text-center text-[9px] leading-3.5 text-white">{n.badge}</span> : null}
          </Link>
        </Tooltip>
      ))}
      <div className="mt-auto flex flex-col items-center gap-1">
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
