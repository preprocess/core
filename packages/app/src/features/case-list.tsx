import { Link } from "@tanstack/react-router";
import { Badge } from "@/components/ui/badge";
import { SidebarInsetTopbar } from "@/components/sidebar-app/inset-topbar";
import { useCaseList } from "@/app/hooks";
import { describeWaitingOn, short, statusColor, statusLabel, timeAgo } from "@/features/format";

export function CaseListPage({ waiting, agent }: { waiting: boolean; agent?: string | undefined }) {
  const { rows } = useCaseList({ ...(waiting ? { waitingOn: "me" } : {}), ...(agent ? { agent } : {}) });
  const title = waiting ? "Waiting on me" : agent ?? "All cases";
  return (
    <>
      <SidebarInsetTopbar>
        <h1 className="text-[length:var(--fs-body,13px)] font-semibold text-foreground">{title}</h1>
        {rows && <span className="text-[length:var(--fs-caption,12px)] text-muted-foreground">{rows.length}</span>}
      </SidebarInsetTopbar>
      <main className="flex-1 overflow-auto px-6 pb-10">
        {rows === undefined ? (
          <p className="py-10 text-center text-muted-foreground">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="py-16 text-center text-muted-foreground">{waiting ? "Nothing is waiting on you." : "No cases yet. Start one from the sidebar."}</p>
        ) : (
          <ul className="divide-y divide-border border-y border-border">
            {rows.map((r) => (
              <li key={r.id}>
                <Link to="/cases/$id" params={{ id: r.id }} className="flex items-center gap-4 px-2 py-3 hover:bg-hover">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-foreground">{r.agent}</span>
                      <span className="truncate text-muted-foreground">{short(r.metadata, 80)}</span>
                    </div>
                    <div className="mt-0.5 text-[length:var(--fs-caption,12px)] text-muted-foreground">
                      {r.id} · started by {r.startedBy}
                      {r.waitingOn.length > 0 && ` · on ${r.waitingOn.map(describeWaitingOn).join(", ")}`}
                    </div>
                  </div>
                  <Badge color={statusColor(r)}>{statusLabel(r)}</Badge>
                  <span className="w-16 text-right text-[length:var(--fs-caption,12px)] text-muted-foreground">{timeAgo(r.updatedAt)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  );
}
