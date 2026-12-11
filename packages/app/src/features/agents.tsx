import { useMemo } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { AgentSummary } from "@preprocess/core";
import { Badge } from "@/components/ui/badge";
import { DataTable, DataTableColumnHeader, DataTableSearch, useDataTable, type ColumnDef } from "@/components/ui/data-table";
import { useAgents, useCaseList } from "@/app/hooks";
import { PageHeader, PageTitle } from "@/features/page-header";
import { timeAgo } from "@/features/format";

type AgentRow = AgentSummary & { running: number; waiting: number; total: number; lastActivity?: number };

const columns: ColumnDef<AgentRow, unknown>[] = [
  {
    id: "name",
    accessorKey: "name",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Agent" />,
    cell: ({ row }) => (
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-foreground">{row.original.name}</span>
        <span className="truncate text-[length:var(--fs-caption,12px)] text-muted-foreground">
          {row.original.metadata.length ? `Takes ${row.original.metadata.map((m) => m.name).join(", ")}` : "No metadata"}
        </span>
      </div>
    ),
  },
  {
    id: "running",
    accessorKey: "running",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Running" />,
    cell: ({ getValue }) => <span className="tabular-nums">{getValue() as number}</span>,
  },
  {
    id: "waiting",
    accessorKey: "waiting",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Waiting" />,
    cell: ({ getValue }) => ((getValue() as number) > 0 ? <Badge color="amber">{getValue() as number}</Badge> : <span className="tabular-nums text-muted-foreground">0</span>),
  },
  {
    id: "total",
    accessorKey: "total",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Cases" />,
    cell: ({ getValue }) => <span className="tabular-nums">{getValue() as number}</span>,
  },
  {
    id: "lastActivity",
    accessorFn: (r) => r.lastActivity ?? 0,
    header: ({ column }) => <DataTableColumnHeader column={column} title="Last activity" />,
    cell: ({ row }) => <span className="tabular-nums text-muted-foreground">{row.original.lastActivity ? timeAgo(row.original.lastActivity) : "—"}</span>,
  },
];

export function AgentsPage() {
  const agents = useAgents();
  const { rows } = useCaseList({});
  const data = useMemo<AgentRow[]>(
    () =>
      agents.map((a) => {
        const mine = (rows ?? []).filter((r) => r.agent === a.name);
        return {
          ...a,
          running: mine.filter((r) => r.status === "running").length,
          waiting: mine.filter((r) => r.status === "waiting").length,
          total: mine.length,
          ...(mine.length ? { lastActivity: Math.max(...mine.map((r) => r.updatedAt)) } : {}),
        };
      }),
    [agents, rows],
  );
  const table = useDataTable({ data, columns, getRowId: (r) => r.name });
  const navigate = useNavigate();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader trailing={<DataTableSearch table={table} placeholder="Search agents" />}>
        <PageTitle>Agents</PageTitle>
        <span className="text-[length:var(--fs-caption,12px)] tabular-nums text-muted-foreground">{agents.length}</span>
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
        <DataTable table={table} onRowClick={(row) => void navigate({ to: "/agents/$name", params: { name: row.original.name } })} empty={{ title: "No agents", description: "Agents come from the files preprocess serve loads." }} />
      </div>
    </div>
  );
}
