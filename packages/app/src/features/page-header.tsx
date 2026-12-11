import type { ReactNode } from "react";
import { fontWeights } from "@/lib/font-weight";
import { SizeProvider } from "@/lib/size-context";
import { cn } from "@/lib/utils";

/** A page's one header row: its title and views, then its actions at the end. Compact controls, a hairline under it. */
export function PageHeader({ children, trailing, className }: { children: ReactNode; trailing?: ReactNode; className?: string }) {
  return (
    <header className={cn("flex h-12 shrink-0 items-center gap-2 border-b border-border px-3", className)}>
      <SizeProvider size="compact">
        <div className="flex min-w-0 flex-1 items-center gap-3">{children}</div>
        {trailing ? <div className="flex shrink-0 items-center gap-1">{trailing}</div> : null}
      </SizeProvider>
    </header>
  );
}

export function PageTitle({ children }: { children: ReactNode }) {
  return (
    <h1 className="shrink-0 truncate text-[length:var(--fs-body,13px)] text-foreground" style={{ fontVariationSettings: fontWeights.semibold }}>
      {children}
    </h1>
  );
}
