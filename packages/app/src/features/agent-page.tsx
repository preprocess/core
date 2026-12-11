import { useCallback, useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { Memory } from "@preprocess/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsItem } from "@/components/ui/tabs";
import { client } from "@/app/session";
import { useCaseList } from "@/app/hooks";
import { PageHeader, PageTitle } from "@/features/page-header";
import { CaseTable } from "@/features/cases";
import { Empty } from "@/features/inbox";
import { timeAgo } from "@/features/format";

const TABS = ["cases", "memories"] as const;

export function AgentPage({ name, tab, onTab }: { name: string; tab: "cases" | "memories"; onTab: (tab: "cases" | "memories") => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader>
        <Link to="/agents" className="text-[length:var(--fs-body,13px)] text-muted-foreground hover:text-foreground">
          Agents
        </Link>
        <span className="text-muted-foreground">/</span>
        <PageTitle>{name}</PageTitle>
        <Tabs selectedIndex={TABS.indexOf(tab)} onSelect={(i) => onTab(TABS[i]!)} idPrefix="agent-tabs">
          <TabsItem index={0} label="Cases" />
          <TabsItem index={1} label="Memories" />
        </Tabs>
      </PageHeader>
      {tab === "cases" ? <CaseTable query={{ agent: name }} /> : <Memories agent={name} />}
    </div>
  );
}

function Memories({ agent }: { agent: string }) {
  const [memories, setMemories] = useState<Memory[] | undefined>();
  const [error, setError] = useState("");
  // Memories change when a case proposes one; the case list's live feed is the cue to look again.
  const { rows } = useCaseList({ agent });
  const load = useCallback(() => void client.listMemories(agent).then(setMemories, (e: Error) => setError(e.message)), [agent]);
  useEffect(load, [load, rows]);
  const act = (fn: () => Promise<unknown>) => () => void fn().then(load, (e: Error) => setError(e.message));
  if (memories === undefined) return <p className="p-6 text-center text-muted-foreground">{error || "Loading…"}</p>;
  const shown = memories.filter((m) => m.status !== "removed" && m.status !== "refused");
  if (!shown.length) return <Empty title="No memories yet" body="When this agent learns something worth keeping, it proposes a memory here." />;
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      {error && <p className="px-6 pt-3 text-[length:var(--fs-caption,12px)] text-red-500">{error}</p>}
      <ul className="divide-y divide-border">
        {shown.map((m) => (
          <li key={m.id} className="flex items-start gap-4 px-6 py-4">
            <div className="min-w-0 flex-1">
              <p className="text-foreground">{m.text}</p>
              <p className="mt-1 text-[length:var(--fs-caption,12px)] text-muted-foreground">
                Why: {m.why} · from{" "}
                <Link to="/cases/$id" params={{ id: m.caseId }} className="underline">
                  {m.caseId}
                </Link>{" "}
                · {timeAgo(m.proposedAt)}
                {m.decidedBy ? ` · ${m.status} by ${m.decidedBy}` : ""}
              </p>
            </div>
            <Badge color={m.status === "approved" ? "accent" : "amber"}>{m.status === "approved" ? "Approved" : "Proposed"}</Badge>
            {m.status === "proposed" ? (
              <div className="flex gap-1">
                <Button size="compact" onClick={act(() => client.decideMemory(m.id, true))}>
                  Approve
                </Button>
                <Button size="compact" variant="tertiary" onClick={act(() => client.decideMemory(m.id, false))}>
                  Refuse
                </Button>
              </div>
            ) : (
              <Button size="compact" variant="tertiary" onClick={act(() => client.removeMemory(m.id))}>
                Remove
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
