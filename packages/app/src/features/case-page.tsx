import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence } from "motion/react";
import type { CaseEvent, CaseView } from "@preprocess/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ChatMessage } from "@/components/ui/chat-message";
import { Tabs, TabsItem } from "@/components/ui/tabs";
import { ThinkingIndicator } from "@/components/ui/thinking-indicator";
import { SidebarInsetTopbar } from "@/components/sidebar-app/inset-topbar";
import { client, me } from "@/app/session";
import { useCase, type LiveCase } from "@/app/hooks";
import { short, statusColor, statusLabel } from "@/features/format";
import { Avatar, Viewers } from "@/features/people";
import { SharedPrompt } from "@/features/shared-prompt";

const act = (fn: () => Promise<unknown>, onError: (m: string) => void) => () => void fn().catch((e: Error) => onError(e.message));

export function CasePage({ id }: { id: string }) {
  const live = useCase(id);
  const { view, peers, connected } = live;
  const [tab, setTab] = useState(0);
  const [error, setError] = useState("");

  if (!view) {
    return (
      <>
        <SidebarInsetTopbar />
        <p className="p-10 text-center text-muted-foreground">Loading…</p>
      </>
    );
  }
  const onError = (m: string) => setError(m);

  return (
    <>
      <SidebarInsetTopbar>
        <h1 className="truncate text-[length:var(--fs-body,13px)] font-semibold text-foreground">{view.agent}</h1>
        <span className="truncate text-[length:var(--fs-caption,12px)] text-muted-foreground">{view.id}</span>
        <Badge color={statusColor(view)}>{statusLabel(view)}</Badge>
        {!connected && <span className="text-[length:var(--fs-caption,12px)] text-amber-500">Reconnecting…</span>}
        <div className="ml-auto flex items-center gap-2 pr-2">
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
        </div>
      </SidebarInsetTopbar>
      {error && (
        <div className="mx-6 mb-2 flex items-center justify-between border border-red-500/40 bg-red-500/10 px-3 py-2 text-[length:var(--fs-caption,12px)] text-red-500">
          {error}
          <button onClick={() => setError("")}>Dismiss</button>
        </div>
      )}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 px-6 pb-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <section className="flex min-h-0 flex-col gap-3">
          <Tabs selectedIndex={tab} onSelect={setTab} idPrefix="case-chat">
            <TabsItem index={0} label="Agent" />
            <TabsItem index={1} label={`Team${live.team.length ? ` · ${live.team.length}` : ""}`} />
          </Tabs>
          {tab === 0 ? <AgentChat live={live} view={view} /> : <TeamChat live={live} caseId={view.id} />}
        </section>
        <aside className="flex min-h-0 flex-col gap-4 overflow-auto">
          <Actions view={view} onError={onError} />
          <Answers view={view} />
        </aside>
      </div>
    </>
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

function AgentChat({ live, view }: { live: LiveCase; view: CaseView }) {
  const items = view.events.map((e) => <EventItem key={`${view.attempt}:${e.entry}`} event={e} />);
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

function System({ children, tone }: { children: ReactNode; tone?: "error" }) {
  return <div className={`self-center text-center text-[length:var(--fs-caption,12px)] ${tone === "error" ? "text-red-500" : "text-muted-foreground"}`}>{children}</div>;
}

function EventItem({ event: e }: { event: CaseEvent }) {
  switch (e.type) {
    case "case.started":
      return <System>{`Started by ${e.by.id}${e.files.length ? ` with ${e.files.join(", ")}` : ""}`}</System>;
    case "turn":
      return (
        <div className="flex flex-col gap-1">
          {e.text.trim() && <ChatMessage from="assistant">{e.text}</ChatMessage>}
          {e.toolCalls.map((c, i) => (
            <div key={i} className="truncate font-mono text-[11px] text-muted-foreground">
              <span className="text-[color:var(--fluid-accent)]">{c.name}</span> {short(c.arguments, 140)}
            </div>
          ))}
        </div>
      );
    case "tool.result":
      return e.isError ? <div className="font-mono text-[11px] text-red-500">{`${e.name}: ${short(e.text, 200)}`}</div> : null;
    case "person.message":
      return (
        <div className="flex items-end justify-end gap-2">
          <ChatMessage from="user" time={e.by.id}>
            {e.text}
          </ChatMessage>
          <Avatar id={e.by.id} />
        </div>
      );
    case "approval.requested":
      return <System>{`${e.tool} asks for approval`}</System>;
    case "approval.answered":
      return <System>{`${e.approve ? "Approved" : "Refused"} by ${e.by.id}`}</System>;
    case "signoff":
      return <System>{`Signed off by ${e.by.id} (version ${e.version})`}</System>;
    case "person.called":
      return <System>{`Calls ${short(e.to, 60)}: ${e.message}`}</System>;
    case "case.waiting":
      return e.reason === "approval" || e.reason === "signoff" ? null : <System>{`Waiting: ${e.detail ? short(e.detail, 160) : e.reason}`}</System>;
    case "case.finished":
      return <System>Finished</System>;
    case "case.failed":
      return <System tone="error">{`Failed: ${e.reason}`}</System>;
    case "attempt.replaced":
      return <System>{`Run again by ${e.by.id}`}</System>;
    case "wake.set":
      return <System>{`Wake-up at ${new Date(e.at).toLocaleTimeString()}: ${e.reason}`}</System>;
    case "answers.edited":
      return <System>{`${e.by.id} set ${Object.keys(e.values).join(", ")}`}</System>;
    default:
      return null;
  }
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
            className="h-9 flex-1 border border-border bg-background px-3 text-[length:var(--fs-body,13px)] outline-none focus:border-[color:var(--fluid-accent)]"
          />
          <Button disabled={!text.trim()}>Send</Button>
        </form>
      </div>
    </>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 border border-[color:var(--fluid-accent)] p-3">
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
