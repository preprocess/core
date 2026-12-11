import { createRootRoute, createRoute, createRouter, Outlet, redirect } from "@tanstack/react-router";
import { AppShell } from "@/features/shell";
import { InboxPage } from "@/features/inbox";
import { CasesPage } from "@/features/cases";
import { AgentsPage } from "@/features/agents";
import { AgentPage } from "@/features/agent-page";
import { CaseRoom } from "@/features/case-room";

const root = createRootRoute({
  component: () => (
    <AppShell>
      <Outlet />
    </AppShell>
  ),
});

const index = createRoute({ getParentRoute: () => root, path: "/", beforeLoad: () => redirect({ to: "/inbox" }) });

const inbox = createRoute({
  getParentRoute: () => root,
  path: "/inbox",
  validateSearch: (s: Record<string, unknown>): { case?: string } => (typeof s.case === "string" ? { case: s.case } : {}),
  component: function Inbox() {
    const search = inbox.useSearch();
    const navigate = inbox.useNavigate();
    return <InboxPage selected={search.case} onSelect={(id) => void navigate({ search: id ? { case: id } : {}, replace: true })} />;
  },
});

const cases = createRoute({ getParentRoute: () => root, path: "/cases", component: () => <CasesPage /> });

const oneCase = createRoute({
  getParentRoute: () => root,
  path: "/cases/$id",
  component: function OneCase() {
    const { id } = oneCase.useParams();
    return <CaseRoom key={id} id={id} />;
  },
});

const agents = createRoute({ getParentRoute: () => root, path: "/agents", component: () => <AgentsPage /> });

const agent = createRoute({
  getParentRoute: () => root,
  path: "/agents/$name",
  validateSearch: (s: Record<string, unknown>): { tab?: "cases" | "memories" } => (s.tab === "memories" ? { tab: "memories" } : {}),
  component: function Agent() {
    const { name } = agent.useParams();
    const { tab } = agent.useSearch();
    const navigate = agent.useNavigate();
    return <AgentPage name={name} tab={tab ?? "cases"} onTab={(t) => void navigate({ search: t === "cases" ? {} : { tab: t }, replace: true })} />;
  },
});

export const router = createRouter({ routeTree: root.addChildren([index, inbox, cases, oneCase, agents, agent]) });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
