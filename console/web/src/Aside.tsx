import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { askAside } from "./api";
import { Markdown } from "./Markdown";

/**
 * Side question: select a passage in the conversation (or the drawer) and ask
 * the same agent about it, in a bubble that stays out of the history. The
 * exchange lives only while the bubble is open; see server/src/aside.ts.
 */

const ZONES = ".chat-view, .drawer";

type Exchange = { question: string; answer: string };
type Anchor = { top: number; bottom: number; left: number };
type Size = { width: number; height: number };

const DEFAULT_WIDTH = 420;
const MIN_WIDTH = 300;
const MIN_HEIGHT = 180;

// The size you gave the bubble carries over to the next one; the position does not.
const SIZE_KEY = "aside-size";

function loadSize(): Size | undefined {
  try {
    const raw = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "null") as Partial<Size> | null;
    return raw && typeof raw.width === "number" && typeof raw.height === "number"
      ? { width: raw.width, height: raw.height }
      : undefined;
  } catch {
    return undefined;
  }
}

function saveSize(size: Size): void {
  try {
    localStorage.setItem(SIZE_KEY, JSON.stringify(size));
  } catch {
    /* no storage: the size just isn't remembered */
  }
}

/** Follows a drag until release, reporting the offset since the start. */
function drag(e: ReactPointerEvent, onMove: (dx: number, dy: number) => void, onEnd?: () => void): void {
  e.preventDefault();
  const x0 = e.clientX;
  const y0 = e.clientY;
  const move = (ev: PointerEvent) => onMove(ev.clientX - x0, ev.clientY - y0);
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    document.body.classList.remove("aside-dragging");
    onEnd?.();
  };
  document.body.classList.add("aside-dragging");
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function selected(): { text: string; anchor: Anchor } | undefined {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const text = selection.toString().trim();
  if (text.length < 2) return undefined;
  const node = selection.anchorNode;
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element?.closest(ZONES) || element.closest(".aside")) return undefined;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  return { text, anchor: { top: rect.top, bottom: rect.bottom, left: rect.left + rect.width / 2 } };
}

/** Below the selection if it fits, else above; never off screen. */
function place(anchor: Anchor, width: number): { top?: number; bottom?: number; left: number } {
  const left = Math.max(12, Math.min(anchor.left - width / 2, window.innerWidth - width - 12));
  const below = window.innerHeight - anchor.bottom;
  return below > 280 || below > anchor.top
    ? { top: anchor.bottom + 8, left }
    : { bottom: window.innerHeight - anchor.top + 8, left };
}

export function Aside({ sessionId, agentName }: { sessionId: string; agentName: string }) {
  const [pick, setPick] = useState<{ text: string; anchor: Anchor }>();
  const [open, setOpen] = useState<{ quote: string; anchor: Anchor }>();
  const [thread, setThread] = useState<Exchange[]>([]);
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState<string>();
  const [error, setError] = useState<string>();
  const abort = useRef<AbortController | undefined>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  /** Where you dropped the bubble; until you drag it, it sits by the passage. */
  const [pos, setPos] = useState<{ left: number; top: number }>();
  const [size, setSize] = useState<Size | undefined>(loadSize);
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const onMoveStart = (e: ReactPointerEvent) => {
    if ((e.target as Element).closest("button") || !box.current) return;
    const rect = box.current.getBoundingClientRect();
    drag(e, (dx, dy) =>
      // The header never leaves the screen entirely: it is how you pull it back.
      setPos({
        left: Math.max(60 - rect.width, Math.min(rect.left + dx, window.innerWidth - 60)),
        top: Math.max(0, Math.min(rect.top + dy, window.innerHeight - 36)),
      }),
    );
  };

  const onResizeStart = (e: ReactPointerEvent) => {
    if (!box.current) return;
    const rect = box.current.getBoundingClientRect();
    // Pinned by the top corner so growing down doesn't push the top.
    setPos({ left: rect.left, top: rect.top });
    drag(
      e,
      (dx, dy) =>
        setSize({
          width: Math.max(MIN_WIDTH, Math.min(rect.width + dx, window.innerWidth - rect.left - 4)),
          height: Math.max(MIN_HEIGHT, Math.min(rect.height + dy, window.innerHeight - rect.top - 4)),
        }),
      () => sizeRef.current && saveSize(sizeRef.current),
    );
  };

  // Read when the gesture ends, so the button doesn't chase the cursor mid-drag.
  useEffect(() => {
    const read = () => setTimeout(() => setPick(selected()), 0);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.shiftKey || e.key === "Shift") read();
    };
    document.addEventListener("mouseup", read);
    document.addEventListener("keyup", onKey);
    return () => {
      document.removeEventListener("mouseup", read);
      document.removeEventListener("keyup", onKey);
    };
  }, []);

  // Scrolling moves the passage away from the button.
  useEffect(() => {
    if (!pick) return;
    const drop = () => setPick(undefined);
    document.addEventListener("scroll", drop, true);
    return () => document.removeEventListener("scroll", drop, true);
  }, [pick]);

  const close = useCallback(() => {
    abort.current?.abort();
    abort.current = undefined;
    setOpen(undefined);
    setPos(undefined);
    setThread([]);
    setDraft("");
    setStreaming(undefined);
    setError(undefined);
  }, []);

  // Switching conversation closes it: the question was about the other one.
  useEffect(() => close, [sessionId, close]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close]);

  useEffect(() => {
    const el = body.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread, streaming]);

  const start = () => {
    if (!pick) return;
    abort.current?.abort();
    setOpen({ quote: pick.text, anchor: pick.anchor });
    setPos(undefined);
    setThread([]);
    setDraft("");
    setStreaming(undefined);
    setError(undefined);
    setPick(undefined);
    window.getSelection()?.removeAllRanges();
    requestAnimationFrame(() => input.current?.focus());
  };

  const send = async () => {
    const question = draft.trim();
    if (!open || !question || streaming !== undefined) return;
    const controller = new AbortController();
    abort.current = controller;
    setDraft("");
    setError(undefined);
    setStreaming("");
    let answer = "";
    try {
      await askAside(
        sessionId,
        { quote: open.quote, question, thread },
        (chunk) => {
          answer += chunk;
          setStreaming(answer);
        },
        controller.signal,
      );
      setThread((t) => [...t, { question, answer: answer.trim() || "(sem resposta)" }]);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : String(e));
      setDraft(question);
    } finally {
      if (abort.current === controller) {
        abort.current = undefined;
        setStreaming(undefined);
      }
    }
    requestAnimationFrame(() => input.current?.focus());
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <>
      {pick && (
        <button
          className="aside-pick"
          style={{ top: pick.anchor.top - 36, left: pick.anchor.left }}
          // Otherwise the click clears the selection before the button reads it.
          onMouseDown={(e) => e.preventDefault()}
          onClick={start}
          title={`Perguntar a ${agentName} sobre o trecho, fora do histórico`}
        >
          💬 Perguntar
        </button>
      )}

      {open && (
        <div
          ref={box}
          className="aside"
          style={{
            ...(pos ?? place(open.anchor, size?.width ?? DEFAULT_WIDTH)),
            width: size?.width ?? DEFAULT_WIDTH,
            ...(size ? { height: size.height, maxHeight: "none" } : {}),
          }}
        >
          <header className="aside-head" onPointerDown={onMoveStart} title="Arraste para mover">
            <span>
              Pergunta lateral · <strong>{agentName}</strong>
            </span>
            <span className="aside-note muted">não fica no histórico</span>
            <button className="aside-close" onClick={close} title="Fechar (Esc)">
              ✕
            </button>
          </header>
          <div className="aside-body" ref={body}>
            <blockquote className="aside-quote">{open.quote}</blockquote>
            {thread.map((t, i) => (
              <div key={i} className="aside-turn">
                <p className="aside-q">{t.question}</p>
                <div className="aside-a">
                  <Markdown>{t.answer}</Markdown>
                </div>
              </div>
            ))}
            {streaming !== undefined && (
              <div className="aside-turn">
                <div className="aside-a">
                  {streaming ? <Markdown>{streaming}</Markdown> : <span className="muted">pensando…</span>}
                </div>
              </div>
            )}
            {error && <p className="error-text">{error}</p>}
          </div>
          <textarea
            ref={input}
            className="aside-input"
            rows={2}
            placeholder={thread.length ? "Mais alguma dúvida sobre o trecho?" : "O que você quer saber sobre esse trecho?"}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="aside-resize" onPointerDown={onResizeStart} title="Arraste para redimensionar" />
        </div>
      )}
    </>
  );
}
