import type { Peer } from "@preprocess/server/client";
import { Tooltip } from "@/components/ui/tooltip";

const PALETTE = ["#0ea5e9", "#f97316", "#a855f7", "#ec4899", "#14b8a6", "#eab308", "#6366f1", "#ef4444"];

/** A stable color per person, for cursors and avatars. */
export function personColor(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length]!;
}

export function Avatar({ id, size = 22 }: { id: string; size?: number }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-full text-[10px] font-medium uppercase text-white ring-2 ring-background"
      style={{ width: size, height: size, background: personColor(id) }}
    >
      {id.slice(0, 1)}
    </span>
  );
}

/** Who's on the case right now. */
export function Viewers({ peers }: { peers: readonly Peer[] }) {
  if (!peers.length) return null;
  return (
    <div className="flex -space-x-1.5">
      {peers.map((p) => (
        <Tooltip key={p.id} content={p.id} side="bottom">
          <span>
            <Avatar id={p.id} />
          </span>
        </Tooltip>
      ))}
    </div>
  );
}
