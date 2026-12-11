import * as Y from "yjs";
import type { TeamMessage } from "@preprocess/core";

/** Someone on a case right now, and where their cursor is in the shared draft. */
export interface Peer {
  readonly id: string;
  readonly name?: string;
  /** Yjs relative positions (base64) of the selection in the draft, or null when they're not in it. */
  readonly cursor?: { readonly anchor: string; readonly head: string } | null;
  /** Typing in the team chat. */
  readonly typingTeam?: boolean;
  readonly seenAt: number;
}

export type PresenceMessage =
  | { readonly kind: "draft"; readonly update: string; readonly from?: string }
  | { readonly kind: "peers"; readonly peers: readonly Peer[] }
  /** A new team-chat message. */
  | { readonly kind: "team"; readonly message: TeamMessage };

const PEER_TIMEOUT_MS = 30_000;

/**
 * One case's live, unrecorded state: the shared agent-chat draft (a Yjs text) and who is on the case. Kept in memory
 * by the server while anyone follows the case.
 */
export class Room {
  readonly doc = new Y.Doc();
  readonly draft = this.doc.getText("draft");
  private readonly peers = new Map<string, Peer>();
  private readonly listeners = new Set<(message: PresenceMessage) => void>();

  constructor() {
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      this.emit({ kind: "draft", update: toBase64(update), ...(typeof origin === "string" ? { from: origin } : {}) });
    });
  }

  /** The draft's whole state, as one update. */
  state(): string {
    return toBase64(Y.encodeStateAsUpdate(this.doc));
  }

  applyDraft(update: string, from: string): void {
    Y.applyUpdate(this.doc, fromBase64(update), from);
  }

  /** Takes the draft's text and empties it for everyone. */
  takeDraft(from: string): string {
    const text = this.draft.toString();
    if (text) this.doc.transact(() => this.draft.delete(0, this.draft.length), from);
    return text;
  }

  touch(peer: Omit<Peer, "seenAt">): void {
    const before = this.peers.get(peer.id);
    this.peers.set(peer.id, { ...before, ...peer, seenAt: Date.now() });
    this.emitPeers();
  }

  leave(id: string): void {
    if (this.peers.delete(id)) this.emitPeers();
  }

  peerList(): Peer[] {
    const now = Date.now();
    for (const [id, p] of this.peers) if (now - p.seenAt > PEER_TIMEOUT_MS) this.peers.delete(id);
    return [...this.peers.values()];
  }

  listen(listener: (message: PresenceMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  announce(message: PresenceMessage): void {
    this.emit(message);
  }

  get idle(): boolean {
    return this.listeners.size === 0;
  }

  private emitPeers(): void {
    this.emit({ kind: "peers", peers: this.peerList() });
  }

  private emit(message: PresenceMessage): void {
    for (const l of this.listeners) l(message);
  }
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}
