import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence } from "motion/react";
import type { CaseEvent, CaseView } from "@preprocess/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ChatMessage } from "@/components/ui/chat-message";
import { Tabs, TabsItem } from "@/components/ui/tabs";
import { ThinkingIndicator } from "@/components/ui/thinking-indicator";
import { Tooltip } from "@/components/ui/tooltip";
import { useIcons } from "@/lib/icon-context";
import { client, me } from "@/app/session";
import { useCase, type LiveCase } from "@/app/hooks";
import { caseTitle, short, statusColor, statusLabel } from "@/features/format";
import { Avatar, Viewers } from "@/features/people";
import { SharedPrompt } from "@/features/shared-prompt";
import { PageHeader, PageTitle } from "@/features/page-header";
import { Empty, OpenCaseButton } from "@/features/inbox";

const act = (fn: () => Promise<unknown>, onError: (m: string) => void) => () => void fn().catch((e: Error) => onError(e.message));
const MAIN_TABS = ["review", "run", "input"] as const;

/**
 * One case: the work on the left (Review: answers and what needs a decision; Run: every step; Input: its files) and
 * the chat on the right (the agent chat with the shared prompt, and the team chat).
 */
export function CaseRoom({ id, embedded = false }: { id: string; embedded?: boolean }) {
  const live = useCase(id);
  const { view, peers, connected } = live;
  const [main, setMain] = useState(0);
  const [chatTab, setChatTab] = useState(0);
  const [chatOpen, setChatOpen] = useState(true);
  const [error, setError] = useState("");
  const icons = useIcons();
  const ChatIcon = icons["message-circle"];

  if (!view) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader>
          <PageTitle>Case</PageTitle>
        </PageHeader>
        <p className="p-10 text-center text-muted-foreground">Loading…</p>
      </div>
    );
  }
  const onError = (m: string) => setError(m);
  const started = view.events.find((e) => e.type === "case.started") as Extract<CaseEvent, { type: "case.started" }> | undefined;
  const needsYou = view.approvals.length > 0 || view.waiting?.reason === "signoff" || view.overrides.length > 0;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageHeader
        trailing={
          <>
            <Viewers peers={peers} />
            {view.status === "running" && (
              <Button size="compact" variant="tertiary" onClick={act(() => client.stop(view.id), onError)}>
                Stop
              </Button>
            )}
            {view.waiting?.reason === "turn_limit" && (
              <Button size="compact" variant="tertiary" onClick={act(() => client.continue(view.id), onError)}>
                Let it continue
              </Button>
            )}
            {view.status !== "replaced" && (
              <Button size="compact" variant="tertiary" onClick={act(() => client.runAgain(view.id), onError)}>
                Run again
              </Button>
            )}
            {embedded && <OpenCaseButton id={view.id} />}
            <Tooltip content={chatOpen ? "Hide chat" : "Show chat"} side="bottom">
              <Button size="icon-compact" variant="ghost" aria-label="Toggle chat" aria-pressed={chatOpen} onClick={() => setChatOpen((o) => !o)}>
                <ChatIcon />
              </Button>
            </Tooltip>
          </>
        }
      >
        <PageTitle>{caseTitle({ agent: view.agent, metadata: started?.metadata ?? {} })}</PageTitle>
        <Badge color={statusColor(view)}>{statusLabel(view)}</Badge>
        <span className="hidden truncate text-[length:var(--fs-caption,12px)] text-muted-foreground xl:inline">{view.attempt}</span>
        {!connected && <span className="text-[length:var(--fs-caption,12px)] text-amber-500">Reconnecting…</span>}
      </PageHeader>
      {error && (
        <div className="flex items-center justify-between border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-[length:var(--fs-caption,12px)] text-red-500">
          {error}
          <button type="button" onClick={() => setError("")}>
            Dismiss
          </button>
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <section className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center px-3 py-2">
            <Tabs selectedIndex={main} onSelect={setMain} idPrefix={`case-${view.id}-main`}>
              <TabsItem index={0} label={needsYou ? "Review ·" : "Review"} />
              <TabsItem index={1} label="Run" />
              <TabsItem index={2} label="Input" />
            </Tabs>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-6 pb-6">
            {MAIN_TABS[main] === "review" ? (
              <div className="mx-auto flex max-w-3xl flex-col gap-5">
                <Actions view={view} onError={onError} />
                <Answers view={view} />
              </div>
            ) : MAIN_TABS[main] === "run" ? (
              <RunTimeline view={view} />
            ) : (
              <Files view={view} files={started?.files ?? []} />
            )}
          </div>
        </section>
        {chatOpen && (
          <aside className={`flex min-h-0 ${embedded ? "w-[360px]" : "w-[420px]"} shrink-0 flex-col border-l border-border`}>
            <div className="flex shrink-0 items-center px-3 py-2">
              <Tabs selectedIndex={chatTab} onSelect={setChatTab} idPrefix={`case-${view.id}-chat`}>
                <TabsItem index={0} label="Agent" />
                <TabsItem index={1} label={`Team${live.team.length ? ` · ${live.team.length}` : ""}`} />
              </Tabs>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-3 px-3 pb-3">
              {chatTab === 0 ? <AgentChat live={live} view={view} /> : <TeamChat live={live} caseId={view.id} />}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

function AgentChat({ live, view }: { live: LiveCase; view: CaseView }) {
  const items = view.events.map((e) => <ChatItem key={`${view.attempt}:${e.entry}`} event={e} />);
  const thinking = view.status === "running" && !live.partial;
  return (
    <>
      <Scroll deps={[view.events.length, live.partial, thinking]}>
        <AnimatePresence initial={false}>
          {items}
          {live.partial && (
            <ChatMessage key="partial" from="assistant">
              {live.partial}
            </ChatMessage>
          )}
        </AnimatePresence>
        {thinking && <ThinkingIndicator className="self-start" />}
      </Scroll>
      <SharedPrompt caseId={view.id} doc={live.doc} peers={live.peers} disabled={view.status === "finished" || view.status === "failed" || view.status === "replaced"} />
    </>
  );
}

/** The conversation: what the agent said, what people said, and the moments that matter. Tool calls are in Run. */
function ChatItem({ event: e }: { event: CaseEvent }) {
  switch (e.type) {
    case "turn":
      return e.text.trim() ? <ChatMessage from="assistant">{e.text}</ChatMessage> : null;
    case "person.message":
      return (
        <div className="flex items-end justify-end gap-2">
          <ChatMessage from="user" time={e.by.id === me ? "You" : e.by.id}>
            {e.text}
          </ChatMessage>
          <Avatar id={e.by.id} />
        </div>
      );
    case "case.started":
      return <System>{`Started by ${e.by.id}${e.files.length ? ` with ${e.files.join(", ")}` : ""}`}</System>;
    case "approval.requested":
      return <System>{`${e.tool} asks for approval`}</System>;
    case "approval.answered":
      return <System>{`${e.approve ? "Approved" : "Refused"} by ${e.by.id}`}</System>;
    case "signoff":
      return <System>{`Signed off by ${e.by.id}`}</System>;
    case "person.called":
      return <System>{`Calls ${short(e.to, 60)}: ${e.message}`}</System>;
    case "case.finished":
      return <System>Finished</System>;
    case "case.failed":
      return <System tone="error">{`Failed: ${e.reason}`}</System>;
    case "attempt.replaced":
      return <System>{`Run again by ${e.by.id}`}</System>;
    default:
      return null;
  }
}

/** Every step of the run, in order. */
function RunTimeline({ view }: { view: CaseView }) {
  const rows = view.events.map((e) => {
    const line = runLine(e);
    if (!line) return null;
    return (
      <li key={`${view.attempt}:${e.entry}`} className="grid grid-cols-[96px_1fr] gap-3 py-1.5 text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)]">
        <span className="truncate pt-0.5 text-right font-mono text-[11px] text-muted-foreground">{line.kind}</span>
        <div className={`min-w-0 ${line.tone === "error" ? "text-red-500" : "text-foreground"}`}>{line.body}</div>
      </li>
    );
  });
  return <ol className="mx-auto max-w-4xl divide-y divide-border/60">{rows}</ol>;
}

function runLine(e: CaseEvent): { kind: string; body: ReactNode; tone?: "error" } | undefined {
  switch (e.type) {
    case "case.started":
      return { kind: "start", body: `Started by ${e.by.id} · version ${e.version}${e.prepared.length ? ` · prepared ${e.prepared.join(", ")}` : ""}${e.memories.length ? ` · ${e.memories.length} memories` : ""}` };
    case "turn":
      return {
        kind: `turn ${e.turn}`,
        body: (
          <div className="flex flex-col gap-1">
            {e.text.trim() && <p className="whitespace-pre-wrap">{e.text}</p>}
            {e.toolCalls.map((c, i) => (
              <code key={i} className="block truncate font-mono text-[11px] text-muted-foreground">
                <span className="text-[color:var(--fluid-accent)]">{c.name}</span> {short(c.arguments, 200)}
              </code>
            ))}
          </div>
        ),
      };
    case "tool.result":
      return { kind: e.name, body: <span className="block truncate font-mono text-[11px] text-muted-foreground">{short(e.text, 300)}</span>, ...(e.isError ? { tone: "error" as const } : {}) };
    case "answers.validated":
      return { kind: `v${e.version}`, body: Object.keys(e.statuses).length ? `${Object.keys(e.statuses).length} problems: ${Object.entries(e.statuses).map(([p, s]) => `${p} ${s.message}`).join("; ")}` : "Answers check out" };
    case "lookup":
      return { kind: "lookup", body: `${e.field}: ${e.count} results in ${e.file}` };
    case "person.message":
      return { kind: e.by.id, body: e.text };
    case "approval.requested":
      return { kind: "approval", body: `${e.tool} ${short(e.arguments, 120)} waits for approval` };
    case "approval.answered":
      return { kind: "approval", body: `${e.approve ? "Approved" : "Refused"} by ${e.by.id}` };
    case "case.waiting":
      return { kind: "waits", body: e.detail ? `${e.reason}: ${short(e.detail, 240)}` : e.reason };
    case "case.finished":
      return { kind: "end", body: "Finished" };
    case "case.failed":
      return { kind: "end", body: `Failed: ${e.reason}${e.detail ? ` (${e.detail})` : ""}`, tone: "error" };
    case "tool.produced":
    case "case.resumed":
      return undefined;
    case "case.nudged":
      return { kind: "nudge", body: <span className="text-muted-foreground">Not finished yet; asked once to finish</span> };
    case "person.called":
      return { kind: "call", body: `Calls ${short(e.to, 60)}: ${e.message}` };
    case "signoff.requested":
      return { kind: "sign-off", body: `Needs sign-off on version ${e.version}` };
    case "signoff":
      return { kind: "sign-off", body: `Signed off by ${e.by.id}` };
    case "attempt.replaced":
      return { kind: "again", body: `Run again by ${e.by.id} as ${e.next}` };
    default:
      return { kind: e.type.split(".")[0] ?? e.type, body: <span className="text-muted-foreground">{e.type}</span> };
  }
}

function Files({ view, files }: { view: CaseView; files: readonly string[] }) {
  const all = [...files.map((f) => `input/${f}`), ...view.outputs];
  if (!all.length) return <Empty title="No files" body="This case started without files and hasn't made any yet." />;
  return (
    <ul className="mx-auto max-w-3xl divide-y divide-border overflow-hidden rounded-xl border border-border">
      {all.map((path) => (
        <li key={path} className="flex items-center justify-between gap-4 px-4 py-2.5">
          <span className="truncate font-mono text-[12px] text-foreground">{path}</span>
          <a className="text-[length:var(--fs-caption,12px)] text-[color:var(--fluid-accent)] hover:underline" href={client.fileUrl(view.id, path)} target="_blank" rel="noreferrer">
            Open
          </a>
        </li>
      ))}
    </ul>
  );
}

function Scroll({ children, deps }: { children: ReactNode; deps: unknown[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, deps);
  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto"
    >
      {children}
    </div>
  );
}

function System({ children, tone }: { children: ReactNode; tone?: "error" }) {
  return <div className={`self-center text-center text-[length:var(--fs-caption,12px)] ${tone === "error" ? "text-red-500" : "text-muted-foreground"}`}>{children}</div>;
}

function TeamChat({ live, caseId }: { live: LiveCase; caseId: string }) {
  const [text, setText] = useState("");
  const typing = live.peers.filter((p) => p.id !== me && p.typingTeam);
  const typingSent = useRef(false);
  useEffect(() => {
    const now = text.length > 0;
    if (now === typingSent.current) return;
    typingSent.current = now;
    void client.presence(caseId, { typingTeam: now }).catch(() => {});
  }, [text, caseId]);
  const post = async () => {
    const t = text.trim();
    if (!t) return;
    setText("");
    await client.postTeam(caseId, t);
  };
  return (
    <>
      <Scroll deps={[live.team.length]}>
        {live.team.length === 0 && <System>The team chat is for people on the case. The agent never sees it.</System>}
        {live.team.map((m) => (
          <div key={m.id} className="flex gap-2">
            <Avatar id={m.by.id} />
            <div>
              <div className="text-[length:var(--fs-caption,12px)] text-muted-foreground">
                {m.by.id} · {new Date(m.at).toLocaleTimeString()}
              </div>
              <div className="whitespace-pre-wrap text-foreground">{m.text}</div>
            </div>
          </div>
        ))}
      </Scroll>
      <div className="flex flex-col gap-1">
        <span className="h-4 text-[length:var(--fs-caption,12px)] text-muted-foreground">
          {typing.length ? `${typing.map((p) => p.id).join(", ")} ${typing.length === 1 ? "is" : "are"} typing…` : ""}
        </span>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void post();
          }}
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Message the team"
            className="h-9 flex-1 rounded-lg border border-border bg-background px-3 text-[length:var(--fs-body,13px)] outline-none focus:border-[color:var(--fluid-accent)]"
          />
          <Button disabled={!text.trim()}>Send</Button>
        </form>
      </div>
    </>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-[color:var(--fluid-accent)] p-3">
      <div className="text-[length:var(--fs-caption,12px)] font-medium uppercase tracking-wide text-[color:var(--fluid-accent)]">{title}</div>
      {children}
    </div>
  );
}

function Actions({ view, onError }: { view: CaseView; onError: (m: string) => void }) {
  return (
    <AnimatePresence initial={false}>
      {view.approvals.map((a) => (
        <Card key={a.id} title="Approval needed">
          <div className="font-medium text-foreground">{a.tool}</div>
          <pre className="overflow-auto whitespace-pre-wrap font-mono text-[11px] text-muted-foreground">{JSON.stringify(a.arguments, null, 2)}</pre>
          <div className="flex gap-2">
            <Button size="compact" onClick={act(() => client.answerApproval(view.id, a.id, true), onError)}>
              Approve
            </Button>
            <Button size="compact" variant="tertiary" onClick={act(() => client.answerApproval(view.id, a.id, false), onError)}>
              Refuse
            </Button>
          </div>
        </Card>
      ))}
      {view.waiting?.reason === "signoff" && (
        <Card key="signoff" title="Sign-off needed">
          <div className="text-muted-foreground">{view.waiting.detail}</div>
          <div>
            <Button size="compact" onClick={act(() => client.signOff(view.id, view.answersVersion), onError)}>
              Sign off version {view.answersVersion}
            </Button>
          </div>
        </Card>
      )}
    </AnimatePresence>
  );
}

function Answers({ view }: { view: CaseView }) {
  const entries = Object.entries(view.answers);
  const problemsFor = (k: string) => Object.entries(view.problems).filter(([p]) => p === k || p.startsWith(`${k}.`) || p.startsWith(`${k}[`));
  const other = Object.entries(view.problems).filter(([p]) => !entries.some(([k]) => p === k || p.startsWith(`${k}.`) || p.startsWith(`${k}[`)));
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between">
        <h2 className="font-semibold text-foreground">Answers</h2>
        <span className="text-[length:var(--fs-caption,12px)] text-muted-foreground">version {view.answersVersion}</span>
      </div>
      {entries.length === 0 && <p className="text-muted-foreground">No answers yet.</p>}
      <dl className="flex flex-col gap-3">
        {entries.map(([k, v]) => (
          <div key={k} className="flex flex-col gap-0.5">
            <dt className="flex items-center gap-1.5 text-[length:var(--fs-caption,12px)] text-muted-foreground">
              {k}
              {view.edited[k] && <span title={`Set by ${view.edited[k]!.by}`}>· set by {view.edited[k]!.by}</span>}
            </dt>
            <dd className="whitespace-pre-wrap break-words text-foreground">{v === null ? <span className="text-muted-foreground">—</span> : typeof v === "string" ? v : JSON.stringify(v, null, 2)}</dd>
            {problemsFor(k).map(([p, s]) => (
              <dd key={p} className="text-[length:var(--fs-caption,12px)] text-red-500">
                {p === k ? s.message : `${p}: ${s.message}`}
              </dd>
            ))}
          </div>
        ))}
      </dl>
      {other.map(([p, s]) => (
        <p key={p} className="text-[length:var(--fs-caption,12px)] text-red-500">{`${p}: ${s.message}`}</p>
      ))}
    </div>
  );
}
