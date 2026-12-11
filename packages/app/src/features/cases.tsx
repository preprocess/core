import { useMemo } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { CaseRow } from "@preprocess/core";
import { Badge } from "@/components/ui/badge";
import { DataTable, DataTableColumnHeader, DataTablePagination, DataTableSearch, useDataTable, type ColumnDef } from "@/components/ui/data-table";
import { useCaseList } from "@/app/hooks";
import { PageHeader, PageTitle } from "@/features/page-header";
import { caseTitle, describeWaitingOn, statusColor, statusLabel, timeAgo } from "@/features/format";

const columns: ColumnDef<CaseRow, unknown>[] = [
  {
    id: "case",
    accessorFn: (r) => caseTitle(r),
    header: ({ column }) => <DataTableColumnHeader column={column} title="Case" />,
    cell: ({ row }) => (
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-foreground">{caseTitle(row.original)}</span>
        <span className="truncate text-[length:var(--fs-caption,12px)] text-muted-foreground">{row.original.id}</span>
      </div>
    ),
  },
  {
    id: "status",
    accessorFn: (r) => statusLabel(r),
    header: ({ column }) => <DataTableColumnHeader column={column} title="Status" />,
    cell: ({ row }) => <Badge color={statusColor(row.original)}>{statusLabel(row.original)}</Badge>,
  },
  {
    id: "waitingOn",
    accessorFn: (r) => r.waitingOn.map(describeWaitingOn).join(", "),
    header: ({ column }) => <DataTableColumnHeader column={column} title="Waiting on" />,
    cell: ({ getValue }) => <span className="text-muted-foreground">{(getValue() as string) || "—"}</span>,
  },
  {
    id: "startedBy",
    accessorKey: "startedBy",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Started by" />,
  },
  {
    id: "updatedAt",
    accessorKey: "updatedAt",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Updated" />,
    cell: ({ getValue }) => <span className="tabular-nums text-muted-foreground">{timeAgo(getValue() as number)}</span>,
  },
];

/** A table of cases, live. Clicking a row opens the case. */
export function CaseTable({ query, title, actions }: { query: Record<string, string>; title?: string; actions?: React.ReactNode }) {
  const { rows } = useCaseList(query);
  const data = useMemo(() => rows ?? [], [rows]);
  const table = useDataTable({ data, columns, pageSize: 20, getRowId: (r) => r.id, initialState: { sorting: [{ id: "updatedAt", desc: true }] } });
  const navigate = useNavigate();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {title !== undefined && (
        <PageHeader trailing={<>{actions}<DataTableSearch table={table} placeholder="Search cases" /></>}>
          <PageTitle>{title}</PageTitle>
          {rows && <span className="text-[length:var(--fs-caption,12px)] tabular-nums text-muted-foreground">{rows.length}</span>}
        </PageHeader>
      )}
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
        <DataTable
          table={table}
          loading={rows === undefined}
          onRowClick={(row) => void navigate({ to: "/cases/$id", params: { id: row.original.id } })}
          empty={{ title: "No cases", description: "Start one with New case in the sidebar." }}
        />
      </div>
      <div className="border-t border-border px-3 py-2">
        <DataTablePagination table={table} />
      </div>
    </div>
  );
}

export function CasesPage() {
  return <CaseTable query={{}} title="Cases" />;
}
