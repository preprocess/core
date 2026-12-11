import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import * as Y from "yjs";
import type { Peer } from "@preprocess/server/client";
import { Button } from "@/components/ui/button";
import { useIcons } from "@/lib/icon-context";
import { client, fromBase64, me, toBase64 } from "@/app/session";
import { useYText } from "@/app/hooks";
import { personColor } from "@/features/people";

const encode = (text: Y.Text, index: number) => toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, index)));
const decode = (doc: Y.Doc, pos: string) => Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(fromBase64(pos)), doc)?.index;

/**
 * The case's one agent-chat box: a draft everyone on the case edits together, with each other's cursors and
 * selections shown. Send posts the draft as the sender's message and empties it for everyone.
 */
export function SharedPrompt({ caseId, doc, peers, disabled }: { caseId: string; doc: Y.Doc; peers: readonly Peer[]; disabled?: boolean }) {
  const text = doc.getText("draft");
  const value = useYText(text);
  const area = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const selection = useRef<{ anchor: Y.RelativePosition; head: Y.RelativePosition } | null>(null);
  const [marks, setMarks] = useState<{ id: string; color: string; caret?: DOMRect; boxes: DOMRect[] }[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const icons = useIcons();
  const SendIcon = icons["arrow-up"];

  // Remember our selection relative to the text, so remote edits don't move it.
  const rememberSelection = useCallback(() => {
    const el = area.current;
    if (!el || document.activeElement !== el) return;
    selection.current = {
      anchor: Y.createRelativePositionFromTypeIndex(text, el.selectionStart),
      head: Y.createRelativePositionFromTypeIndex(text, el.selectionEnd),
    };
  }, [text]);

  const lastSent = useRef("");
  const sendCursor = useCallback(() => {
    const el = area.current;
    const cursor = el && document.activeElement === el ? { anchor: encode(text, el.selectionStart), head: encode(text, el.selectionEnd) } : null;
    const key = JSON.stringify(cursor);
    if (key === lastSent.current) return;
    lastSent.current = key;
    void client.presence(caseId, { cursor }).catch(() => {});
  }, [caseId, text]);

  // After a remote change re-renders the text, put our caret back where it was.
  useLayoutEffect(() => {
    const el = area.current;
    const sel = selection.current;
    if (!el || !sel || document.activeElement !== el) return;
    const a = Y.createAbsolutePositionFromRelativePosition(sel.anchor, doc)?.index;
    const h = Y.createAbsolutePositionFromRelativePosition(sel.head, doc)?.index;
    if (a !== undefined && h !== undefined && (el.selectionStart !== a || el.selectionEnd !== h)) el.setSelectionRange(Math.min(a, h), Math.max(a, h));
  }, [value, doc]);

  const onChange = (next: string) => {
    const prev = text.toString();
    let start = 0;
    while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
    let endPrev = prev.length;
    let endNext = next.length;
    while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) endPrev--, endNext--;
    doc.transact(() => {
      if (endPrev > start) text.delete(start, endPrev - start);
      if (endNext > start) text.insert(start, next.slice(start, endNext));
    }, "local");
  };

  // Where the others' cursors and selections fall, measured on a mirror of the textarea.
  const measure = useCallback(() => {
    const el = area.current;
    const m = mirror.current;
    if (!el || !m) return;
    const style = getComputedStyle(el);
    for (const p of ["font", "letterSpacing", "lineHeight", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderLeftWidth", "boxSizing", "textIndent", "tabSize"] as const) {
      (m.style as unknown as Record<string, string>)[p] = style[p];
    }
    m.style.width = `${el.clientWidth}px`;
    m.textContent = `${text.toString()}\u200b`;
    const node = m.firstChild;
    if (!node) return setMarks([]);
    const origin = m.getBoundingClientRect();
    const shift = (r: DOMRect) => new DOMRect(r.left - origin.left, r.top - origin.top - el.scrollTop, r.width, r.height);
    const range = document.createRange();
    const length = text.length;
    const next: typeof marks = [];
    for (const peer of peers) {
      if (peer.id === me || !peer.cursor) continue;
      const a = decode(doc, peer.cursor.anchor);
      const h = decode(doc, peer.cursor.head);
      if (a === undefined || h === undefined) continue;
      const [from, to] = [Math.min(a, h, length), Math.min(Math.max(a, h), length)];
      range.setStart(node, to);
      range.setEnd(node, to);
      const caret = range.getClientRects()[0] ?? range.getBoundingClientRect();
      let boxes: DOMRect[] = [];
      if (to > from) {
        range.setStart(node, from);
        range.setEnd(node, to);
        boxes = [...range.getClientRects()].map(shift);
      }
      next.push({ id: peer.id, color: personColor(peer.id), caret: shift(caret), boxes });
    }
    setMarks(next);
  }, [peers, doc, text]);

  useLayoutEffect(measure, [measure, value]);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener("scroll", measure);
    return () => (observer.disconnect(), el.removeEventListener("scroll", measure));
  }, [measure]);

  const send = async () => {
    if (!value.trim() || sending) return;
    setSending(true);
    setError("");
    try {
      await client.sendDraft(caseId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  };

  const typing = peers.filter((p) => p.id !== me && p.cursor);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative rounded-xl border border-border bg-background focus-within:border-[color:var(--fluid-accent)]">
        <textarea
          ref={area}
          value={value}
          disabled={disabled}
          rows={3}
          placeholder="Message the agent. Everyone on the case writes here together."
          className="block w-full resize-none bg-transparent px-3 py-2.5 text-[length:var(--fs-body,13px)] leading-[var(--lh-body,20px)] outline-none"
          onChange={(e) => (onChange(e.target.value), rememberSelection())}
          onSelect={() => (rememberSelection(), sendCursor())}
          onKeyUp={() => (rememberSelection(), sendCursor())}
          onFocus={() => (rememberSelection(), sendCursor())}
          onBlur={() => ((selection.current = null), sendCursor())}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div ref={mirror} aria-hidden className="pointer-events-none invisible absolute left-0 top-0 whitespace-pre-wrap break-words" />
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          {marks.map((m) => (
            <div key={m.id}>
              {m.boxes.map((b, i) => (
                <div key={i} className="absolute rounded-[2px] opacity-25" style={{ left: b.left, top: b.top, width: b.width, height: b.height, background: m.color }} />
              ))}
              {m.caret && (
                <div className="absolute" style={{ left: m.caret.left, top: m.caret.top, height: m.caret.height } as CSSProperties}>
                  <div className="h-full w-[2px]" style={{ background: m.color }} />
                  <div className="absolute -top-4 left-0 whitespace-nowrap rounded px-1 text-[10px] leading-4 text-white" style={{ background: m.color }}>
                    {m.id}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between px-2 pb-2">
          <span className="text-[length:var(--fs-caption,12px)] text-muted-foreground">
            {typing.length ? `${typing.map((p) => p.id).join(", ")} ${typing.length === 1 ? "is" : "are"} here too` : "Enter sends · Shift+Enter for a new line"}
          </span>
          <Button size="icon-compact" aria-label="Send" disabled={!value.trim() || sending || disabled} onClick={() => void send()}>
            {SendIcon ? <SendIcon /> : "↑"}
          </Button>
        </div>
      </div>
      {error && <p className="text-[length:var(--fs-caption,12px)] text-red-500">{error}</p>}
    </div>
  );
}
