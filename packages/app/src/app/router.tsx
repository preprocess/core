import { createRootRoute, createRoute, createRouter, Outlet, redirect } from "@tanstack/react-router";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebar } from "@/features/app-sidebar";
import { CaseListPage } from "@/features/case-list";
import { CasePage } from "@/features/case-page";

const root = createRootRoute({
  component: () => (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset>
        <Outlet />
      </SidebarInset>
    </SidebarProvider>
  ),
});

const index = createRoute({ getParentRoute: () => root, path: "/", beforeLoad: () => redirect({ to: "/cases", search: { waiting: true } }) });

const cases = createRoute({
  getParentRoute: () => root,
  path: "/cases",
  validateSearch: (s: Record<string, unknown>): { waiting?: boolean; agent?: string } => ({
    ...(s.waiting === true || s.waiting === "true" ? { waiting: true } : {}),
    ...(typeof s.agent === "string" ? { agent: s.agent } : {}),
  }),
  component: function Cases() {
    const search = cases.useSearch();
    return <CaseListPage waiting={search.waiting ?? false} agent={search.agent} />;
  },
});

const oneCase = createRoute({
  getParentRoute: () => root,
  path: "/cases/$id",
  component: function OneCase() {
    const { id } = oneCase.useParams();
    return <CasePage key={id} id={id} />;
  },
});

export const router = createRouter({ routeTree: root.addChildren([index, cases, oneCase]) });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
