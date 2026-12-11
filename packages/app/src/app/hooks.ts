import { useEffect, useMemo, useState } from "react";
import * as Y from "yjs";
import type { AgentSummary, CaseRow, CaseView, TeamMessage } from "@preprocess/core";
import type { Peer } from "@preprocess/server/client";
import { client, fromBase64, toBase64 } from "@/app/session";

/** The case list for a filter, kept live. */
export function useCaseList(query: Record<string, string>) {
  const [rows, setRows] = useState<CaseRow[] | undefined>();
  const [connected, setConnected] = useState(true);
  const key = JSON.stringify(query);
  useEffect(() => {
    setRows(undefined);
    const sub = client.followList(JSON.parse(key), setRows, setConnected);
    return () => sub.close();
  }, [key]);
  return { rows, connected };
}

export function useAgents() {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  useEffect(() => {
    void client.listAgents().then(setAgents, () => {});
  }, []);
  return agents;
}

export interface LiveCase {
  view?: CaseView;
  /** The answer the agent is writing now. */
  partial: string;
  peers: Peer[];
  team: TeamMessage[];
  connected: boolean;
  /** The shared agent-chat draft. Local edits go to the server; remote ones arrive here. */
  doc: Y.Doc;
}

/** One case, live: its state, the answer being written, who's on it, the team chat, and the shared draft. */
export function useCase(id: string): LiveCase {
  const doc = useMemo(() => new Y.Doc(), [id]);
  const [state, setState] = useState<Omit<LiveCase, "doc">>({ partial: "", peers: [], team: [], connected: true });
  useEffect(() => {
    setState({ partial: "", peers: [], team: [], connected: true });
    void client.teamChat(id).then((team) => setState((s) => ({ ...s, team })), () => {});
    const sendLocal = (update: Uint8Array, origin: unknown) => {
      if (origin !== "server") void client.presence(id, { draft: toBase64(update) }).catch(() => {});
    };
    doc.on("update", sendLocal);
    const sub = client.followCase(id, {
      onView: (view) => setState((s) => ({ ...s, view, partial: view.events.at(-1)?.type === "turn" ? "" : s.partial })),
      onPartial: (partial) => setState((s) => ({ ...s, partial })),
      onStatus: (connected) => setState((s) => ({ ...s, connected })),
      onPresence: (m) => {
        if (m.kind === "draft") Y.applyUpdate(doc, fromBase64(m.update), "server");
        else if (m.kind === "peers") setState((s) => ({ ...s, peers: [...m.peers] }));
        else if (m.kind === "team") setState((s) => (s.team.some((t) => t.id === m.message.id) ? s : { ...s, team: [...s.team, m.message] }));
      },
    });
    return () => {
      sub.close();
      doc.off("update", sendLocal);
    };
  }, [id, doc]);
  return { ...state, doc };
}

/** A Y.Text's current string, re-rendering on every change. */
export function useYText(text: Y.Text): string {
  const [value, setValue] = useState(() => text.toString());
  useEffect(() => {
    const update = () => setValue(text.toString());
    update();
    text.observe(update);
    return () => text.unobserve(update);
  }, [text]);
  return value;
}
