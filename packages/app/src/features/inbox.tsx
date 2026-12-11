import { useEffect, useRef } from "react";
import { Link } from "@tanstack/react-router";
import type { CaseRow } from "@preprocess/core";
import { Button } from "@/components/ui/button";
import { FluidHoverHighlight } from "@/components/fluid-hover-highlight";
import { useFluidHover, useRegisterFluidHoverItem } from "@/hooks/use-fluid-hover";
import { fontWeights } from "@/lib/font-weight";
import { useIcons, type IconComponent } from "@/lib/icon-context";
import { ShapeProvider, useShape } from "@/lib/shape-context";
import { cn } from "@/lib/utils";
import { useCaseList } from "@/app/hooks";
import { PageHeader, PageTitle } from "@/features/page-header";
import { CaseRoom } from "@/features/case-room";
import { caseTitle, reasonLabel, timeAgo } from "@/features/format";

/** What needs you: every case waiting on you, newest first. The selected one opens full height beside the list. */
export function InboxPage({ selected, onSelect }: { selected?: string | undefined; onSelect: (id: string | undefined) => void }) {
  const { rows } = useCaseList({ waitingOn: "me" });
  const items = rows ?? [];
  const index = items.findIndex((r) => r.id === selected);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t?.tagName ?? "") || e.metaKey || e.ctrlKey || e.altKey) return;
      const step = e.key === "j" || e.key === "ArrowDown" ? 1 : e.key === "k" || e.key === "ArrowUp" ? -1 : 0;
      if (step && items.length) {
        e.preventDefault();
        const next = items[index === -1 ? 0 : Math.min(Math.max(index + step, 0), items.length - 1)];
        if (next) onSelect(next.id);
      }
      if (e.key === "Escape" && selected) onSelect(undefined);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, index, selected, onSelect]);

  useEffect(() => {
    if (index >= 0) listRef.current?.querySelector(`[data-inbox-row="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  // Open the first item when nothing is picked.
  useEffect(() => {
    if (!selected && items[0]) onSelect(items[0].id);
  }, [selected, items, onSelect]);

  return (
    <div className="flex h-full min-h-0 w-full">
      <section className="flex h-full min-h-0 w-[380px] shrink-0 flex-col border-r border-border">
        <PageHeader>
          <PageTitle>Inbox</PageTitle>
          {items.length > 0 && <span className="text-[length:var(--fs-caption,12px)] tabular-nums text-muted-foreground">{items.length} waiting on you</span>}
        </PageHeader>
        {rows === undefined ? (
          <p className="p-6 text-center text-muted-foreground">Loading…</p>
        ) : items.length === 0 ? (
          <Empty title="Nothing needs you" body="Approvals, sign-offs, calls and override requests for you land here." />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden" ref={listRef}>
            <ShapeProvider defaultShape="rounded">
              <InboxList items={items} selected={selected} onSelect={onSelect} />
            </ShapeProvider>
          </div>
        )}
      </section>
      <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        {selected ? (
          <CaseRoom key={selected} id={selected} embedded />
        ) : (
          <Empty title={items.length ? "Pick an item" : "All caught up"} body={items.length ? "j and k move through the list." : "Nothing is waiting on you."} />
        )}
      </section>
    </div>
  );
}

function InboxList({ items, selected, onSelect }: { items: CaseRow[]; selected?: string | undefined; onSelect: (id: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const hover = useFluidHover(ref);
  const shape = useShape();
  return (
    <div ref={ref} className="relative flex flex-col gap-1 p-2" {...hover.handlers}>
      <FluidHoverHighlight hover={hover} className={shape.bg} />
      {items.map((row, i) => (
        <InboxRow key={row.id} row={row} index={i} selected={row.id === selected} registerItem={hover.registerItem} onSelect={onSelect} />
      ))}
    </div>
  );
}

function useReasonIcon(reason: string | undefined): IconComponent {
  const icons = useIcons();
  switch (reason) {
    case "approval":
      return icons.shield;
    case "signoff":
      return icons.check;
    case "reply":
      return icons["message-circle"];
    case "override":
      return icons.pencil;
    case "time":
      return icons.clock;
    case "error":
    case "unfinished":
      return icons["circle-alert"];
    default:
      return icons.inbox;
  }
}

function InboxRow({ row, index, selected, registerItem, onSelect }: { row: CaseRow; index: number; selected: boolean; registerItem: (i: number, el: HTMLElement | null) => void; onSelect: (id: string) => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useRegisterFluidHoverItem(registerItem, index, ref);
  const shape = useShape();
  const Icon = useReasonIcon(row.waiting?.reason);
  return (
    <button
      ref={ref}
      type="button"
      data-inbox-row={index}
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(row.id)}
      className={cn("relative flex w-full min-w-0 items-start gap-3 px-3 py-2.5 text-left outline-none", shape.item, selected && "bg-active")}
    >
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-hover text-muted-foreground">
        <Icon className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[length:var(--fs-body,13px)] text-foreground" style={{ fontVariationSettings: fontWeights.semibold }}>
            {reasonLabel(row.waiting?.reason)} · {caseTitle(row)}
          </span>
          <time className="shrink-0 text-[length:var(--fs-caption,12px)] tabular-nums text-muted-foreground">{timeAgo(row.updatedAt)}</time>
        </span>
        <span className="mt-0.5 block truncate text-[length:var(--fs-caption,12px)] text-muted-foreground">{row.waiting?.detail ?? row.agent}</span>
      </span>
    </button>
  );
}

export function Empty({ title, body, action }: { title: string; body?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1.5 p-10 text-center">
      <p className="text-foreground" style={{ fontVariationSettings: fontWeights.semibold }}>
        {title}
      </p>
      {body && <p className="max-w-80 text-[length:var(--fs-caption,12px)] text-muted-foreground">{body}</p>}
      {action}
    </div>
  );
}

export function OpenCaseButton({ id }: { id: string }) {
  return (
    <Button size="compact" variant="tertiary" render={<Link to="/cases/$id" params={{ id }} />}>
      Open case
    </Button>
  );
}
