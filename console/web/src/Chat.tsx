import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Avatar } from "./Avatar";
import { CODE_TOOL, FilesCard, FilesView, readFiles, type FilesPayload } from "./CodeFiles";
import { DIFF_TOOL } from "./diff";
import { DiffCard, DiffView, readDiff, type DiffPayload } from "./DiffView";
import { imageSrc } from "./images";
import { Markdown } from "./Markdown";
import { PAGE_TOOL, PageCard, PageView, readPage, type PagePayload } from "./PageView";
import { runOf, runState, type RunProgress, type RunState } from "./run";
import type { StalledNotice, Turn, TurnMeta } from "./turns";
import type { Activity } from "./useSession";
import type { ImageSource } from "./types";
import { speak, useVoiceMode } from "./voice";
import { readableCut } from "./conversation";
import { useFeatures } from "./features";

/**
 * When a seam happened, in full — day and clock.
 *
 * A divider that only says "archived" tells you an agent changed but not when,
 * and in a conversation you come back to over days that is the question you
 * actually have while scrolling past it. Written out rather than relative
 * ("3 dias atrás") because the line is a boundary in the record, and a boundary
 * that reads differently tomorrow is worse than one you have to do arithmetic on.
 */
function seamDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * The console's daily notice about work that stopped moving.
 *
 * A card and not a divider, because a divider is a label and this is a list you
 * are meant to act on. It sits in the thread, attributed to nobody — the agent
 * did not say it, and dressing it as his message would be inventing a quote.
 *
 * The kinds are shown as written rather than folded into one count: `travada em
 * andamento` is an agent that stopped halfway and `esperando seu ok` is you, and
 * a number that averages the two is a number nobody can act on.
 */
function StalledCard({ notice, at }: { notice: StalledNotice; at?: string }) {
  return (
    <div className="stalled-note">
      <div className="stalled-head">
        <strong>
          {notice.tasks.length} {notice.tasks.length === 1 ? "tarefa parada" : "tarefas paradas"} há{" "}
          {notice.days}+ dias
        </strong>
        {at && <span className="stalled-when">{seamDate(at)}</span>}
      </div>
      <ul className="stalled-list">
        {notice.tasks.map((task) => (
          <li key={task.id}>
            <span className="stalled-title">{task.title}</span>
            <span className="stalled-meta">
              {task.kind}
              {task.claimedBy ? ` · ${task.claimedBy}` : ""} · {task.days}d
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Long enough that leaving it open would bury the rest of the conversation. */
function isLong(text: string): boolean {
  return text.length > 400 || text.split("\n").length > 10;
}

function Toggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  return (
    <button
      className="bubble-toggle"
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      {collapsed ? "mostrar mais" : "recolher"}
    </button>
  );
}

/**
 * What the agent is up to, in the shape of WhatsApp's "escrevendo…".
 *
 * The label matters more than the animation: a silent bubble that says
 * "montando Write" is working, and one that says "esperando você" is not — and
 * before this they looked the same.
 */
function label(activity: Activity, alert: boolean): string {
  if (alert) return "esperando você";
  switch (activity.kind) {
    case "thinking":
      return "pensando";
    case "building":
      return activity.name ? `preparando ${activity.name}` : "preparando ferramenta";
    case "running":
      return activity.name ? `rodando ${activity.name}` : "rodando ferramenta";
    default:
      return "escrevendo";
  }
}

export function Typing({ text = "escrevendo" }: { text?: string }) {
  return (
    <span className="typing">
      {text}
      <i />
      <i />
      <i />
    </span>
  );
}

/**
 * Where a long procedure is, on the line above the bill.
 *
 * This is the whole of the run in the thread: one row that says which
 * procedure, which step, and what came out wrong on the way. The step by step
 * is in the drawer, which is what clicking the bubble already opens — so the
 * line carries state and never grows a second way in.
 *
 * Warnings are printed, not counted behind a tooltip. A truncated table is the
 * difference between a reproduction that holds and one that quietly doesn't;
 * making the reader hover for it would be hiding the only thing worth promoting.
 */
function RunLine({ run, state }: { run: RunProgress; state: RunState }) {
  const mark = { running: "⚙", waiting: "⏸", done: "✓", stopped: "⏹" }[state];
  const pct = Math.min(100, Math.round((run.n / Math.max(1, run.total)) * 100));
  const where =
    state === "done"
      ? `${run.n}/${run.total}`
      : state === "stopped"
        ? `parou em ${run.n}/${run.total} · ${run.label}`
        : `${run.n}/${run.total} · ${run.label}`;

  return (
    <span className={`bubble-run ${state}`}>
      <span className="run-top">
        <span className="run-mark">{mark}</span>
        <strong className="run-skill">{run.skill}</strong>
        <span className="run-where">{where}</span>
        {state === "waiting" && <span className="run-wait">aguardando você</span>}
      </span>

      {run.warnings.length > 0 && (
        <span className="run-warns">
          <span className="run-warn">⚠ {run.warnings[0]}</span>
          {run.warnings.length > 1 && (
            <span className="run-more">+{run.warnings.length - 1} aviso(s)</span>
          )}
        </span>
      )}

      {state === "done" && run.artifacts.length > 0 && (
        // Opening what the run produced is not "read the reply again", so the
        // click stops here instead of travelling up to the drawer.
        <span className="run-arts" onClick={(e) => e.stopPropagation()}>
          {run.artifacts.map((artifact, index) =>
            artifact.url ? (
              <a
                key={index}
                className="run-art"
                href={artifact.url}
                target="_blank"
                rel="noreferrer"
              >
                {artifact.label}
              </a>
            ) : (
              <span key={index} className="run-art">
                {artifact.label}
              </span>
            ),
          )}
        </span>
      )}

      <span className="run-bar">
        <span className="run-fill" style={{ width: `${pct}%` }} />
      </span>
    </span>
  );
}

function Thumbs({ images }: { images: ImageSource[] }) {
  if (images.length === 0) return null;
  return (
    <span className={images.length > 1 ? "thumbs many" : "thumbs"}>
      {images.map((source, index) => {
        const src = imageSrc(source);
        return src ? <img key={index} className="thumb" src={src} alt="" /> : null;
      })}
    </span>
  );
}

/**
 * Whose bubble this is, in a group. Above the text, like a name in a WhatsApp
 * group — and only in a group: with one agent in the room the header already
 * says who it is, and a name on every bubble would be noise.
 */
function Who({ agent, name, nonce }: { agent: string; name: string; nonce: number }) {
  return (
    <span className="bubble-who">
      <Avatar name={agent} size={20} nonce={nonce} />
      <strong>{name}</strong>
    </span>
  );
}

/** Your text, with every `@name` picked out so you can see who you called. */
function WithMentions({ text }: { text: string }) {
  const parts = text.split(/((?<![\p{L}\p{N}_@])@[\p{L}\p{N}_-]+)/u);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <span key={index} className="mention">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

function AgentBubble({
  turn,
  live,
  streamingText,
  activity,
  alert,
  open,
  onOpen,
  who,
  onReply,
}: {
  onReply?: (text: string) => void;
  /** Absent while the agent has not said anything yet this turn. */
  turn?: Turn;
  /** Set in a group: who is speaking, drawn above the text. */
  who?: { agent: string; name: string; nonce: number };
  live: boolean;
  streamingText: string;
  activity: Activity;
  alert: boolean;
  open: boolean;
  onOpen: () => void;
}) {
  const voiceOn = useFeatures().on("voz");
  const text = [turn?.text, live ? streamingText : ""].filter(Boolean).join("\n\n");
  const tools = turn?.tools ?? 0;
  const long = isLong(text);
  const [openDiff, setOpenDiff] = useState<DiffPayload>();
  const [openPage, setOpenPage] = useState<PagePayload>();
  const [openFiles, setOpenFiles] = useState<FilesPayload>();

  const run = runOf(turn?.blocks ?? []);

  const diffs = (turn?.blocks ?? [])
    .filter((b) => b.type === "tool_use" && (b as { name?: string }).name === DIFF_TOOL)
    .map((b) => readDiff((b as { input: Record<string, unknown> }).input))
    .filter((d): d is DiffPayload => d !== undefined);

  const shownFiles = (turn?.blocks ?? [])
    .filter((b) => b.type === "tool_use" && (b as { name?: string }).name === CODE_TOOL)
    .map((b) => readFiles((b as { input: Record<string, unknown> }).input))
    .filter((f): f is FilesPayload => f !== undefined);

  const pages = (turn?.blocks ?? [])
    .filter((b) => b.type === "tool_use" && (b as { name?: string }).name === PAGE_TOOL)
    .map((b) => readPage((b as { input: Record<string, unknown> }).input))
    .filter((p): p is PagePayload => p !== undefined);

  // A reply you just watched arrive stays open; long ones fold up on their own
  // when the conversation is opened again later. Either way you can toggle it.
  const [collapsed, setCollapsed] = useState(() => long && Boolean(turn?.done));
  const className = ["bubble", "in", live && "live", alert && "alert", open && "open", !text && "quiet"]
    .filter(Boolean)
    .join(" ");

  // Markdown brings links, lists and code blocks, none of which are legal
  // inside a <button> — so the bubble is a div that behaves like one.
  const activate = () => {
    // Reading a reply usually means selecting some of it; that isn't a click.
    if (window.getSelection()?.toString()) return;
    onOpen();
  };

  return (
    <div className="row in">
      <div
        className={className}
        role="button"
        tabIndex={0}
        onClick={activate}
        onKeyDown={(e) => {
          // Links and the toggle live in here and have their own keys.
          if (e.target !== e.currentTarget) return;
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          onOpen();
        }}
      >
        {who && <Who {...who} />}
        {text ? (
          <div className={collapsed ? "bubble-body clipped" : "bubble-body"}>
            <Markdown>{text}</Markdown>
          </div>
        ) : (
          !live && <span className="bubble-text muted">trabalhou sem dizer nada</span>
        )}
        {/* A comparison the agent published. It rides in the tool call, so it
            is part of the transcript and comes back with the conversation. */}
        {diffs.map((diff, index) => (
          <div key={index} onClick={(e) => e.stopPropagation()}>
            <DiffCard diff={diff} onOpen={() => setOpenDiff(diff)} />
          </div>
        ))}
        {/* Files the agent edited, with its comments; rides in the tool call like a diff. */}
        {shownFiles.map((payload, index) => (
          <div key={index} onClick={(e) => e.stopPropagation()}>
            <FilesCard payload={payload} onOpen={() => setOpenFiles(payload)} />
          </div>
        ))}
        {/* A page the agent published. Only the path rides in the transcript —
            the HTML would be re-sent to the model on every following turn. */}
        {pages.map((page, index) => (
          <div key={index} onClick={(e) => e.stopPropagation()}>
            <PageCard page={page} onOpen={() => setOpenPage(page)} />
          </div>
        ))}
        {live && (
          <span className="bubble-live">
            <Typing text={label(activity, alert)} />
          </span>
        )}
        {run && <RunLine run={run} state={runState(run, live, alert)} />}
        <span className="bubble-foot">
          {alert && !run && <span className="bubble-flag">permission</span>}
          {tools > 0 && (
            <span>
              {tools} tool{tools > 1 ? "s" : ""}
            </span>
          )}
          {turn?.meta && <Cost meta={turn.meta} />}
          {long && <Toggle collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} />}
          {turn?.done && text && voiceOn && (
            <button
              className="bubble-speak"
              title="Ouvir esta resposta"
              onClick={(e) => {
                e.stopPropagation();
                speak(text, turn.agent);
              }}
            >
              🔊 ouvir
            </button>
          )}
          {/* On a run the line above is the way in; two of them would be a
              choice the reader has no reason to make. */}
          {!run && <span className="bubble-more">detalhes ›</span>}
        </span>
      </div>
      {openDiff && <DiffView diff={openDiff} onClose={() => setOpenDiff(undefined)} />}
      {openPage && <PageView page={openPage} onClose={() => setOpenPage(undefined)} />}
      {openFiles && <FilesView payload={openFiles} onClose={() => setOpenFiles(undefined)} onReply={onReply} />}
    </div>
  );
}

const tokenLabel = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : `${n}`;

/**
 * What this one reply cost.
 *
 * Shown as `idas × por ida`, not as the total, because the total on its own
 * misleads: a bubble reading "6.3M tok" next to a window bar reading "38k"
 * looks like a contradiction, and the reader concludes one of them is broken.
 * They measure different things — the bar is what the conversation *holds*, the
 * total is what *travelled* — and traffic is simply the first multiplied by the
 * number of round trips. Printing the multiplication says that without a
 * paragraph: 17 trips carrying 370k each. The total is still in the tooltip,
 * where it is a fact rather than a riddle.
 */
function Cost({ meta }: { meta: TurnMeta }) {
  const perStep =
    meta.tokens != null && meta.steps != null && meta.steps > 0
      ? Math.round(meta.tokens / meta.steps)
      : undefined;

  const parts: string[] = [];
  if (meta.steps != null) parts.push(`${meta.steps} ida${meta.steps > 1 ? "s" : ""} ao modelo`);
  if (perStep != null) parts.push(`~${tokenLabel(perStep)} de contexto por ida`);
  if (meta.tokens != null) parts.push(`${tokenLabel(meta.tokens)} tokens no total`);
  if (meta.cacheRead != null) parts.push(`${tokenLabel(meta.cacheRead)} lidos do cache`);
  if (meta.seconds != null) parts.push(`${meta.seconds.toFixed(1)}s`);
  if (meta.subtype && meta.subtype !== "success") parts.push(meta.subtype);

  return (
    <span
      className="bubble-cost"
      title={
        `${parts.join(" · ")}\n\n` +
        "O total é tráfego, não tamanho: cada ida ao modelo reenvia o contexto " +
        "inteiro, então ele é o contexto multiplicado pelas idas.\n" +
        "(valor de tabela da API — referência, não cobrança)"
      }
    >
      {meta.costUsd != null && (
        <strong>
          ≈{meta.costUsd < 0.01 ? `$${meta.costUsd.toFixed(4)}` : `$${meta.costUsd.toFixed(2)}`}
        </strong>
      )}
      {meta.steps != null && perStep != null ? (
        <span>
          {" "}
          · {meta.steps} ida{meta.steps > 1 ? "s" : ""} × ~{tokenLabel(perStep)}
        </span>
      ) : (
        <>
          {meta.tokens != null && <span> · {tokenLabel(meta.tokens)} tok</span>}
          {meta.steps != null && <span> · {meta.steps} idas</span>}
        </>
      )}
    </span>
  );
}

function FileChips({ files }: { files: Turn["files"] }) {
  if (files.length === 0) return null;
  return (
    <span className="chips">
      {files.map((file, index) => (
        <span key={index} className="chip" title={`${file.text.length} caracteres`}>
          <span className="chip-icon">📄</span>
          {file.name}
        </span>
      ))}
    </span>
  );
}

function MyBubble({ turn, open, onOpen }: { turn: Turn; open: boolean; onOpen: () => void }) {
  const long = isLong(turn.text);
  const [collapsed, setCollapsed] = useState(long);

  // An attachment is only readable in full in the drawer, so it makes the
  // bubble worth opening just like an image does.
  const clickable = turn.images.length > 0 || turn.files.length > 0;

  return (
    <div className="row out">
      <div
        className={clickable && open ? "bubble out open" : "bubble out"}
        {...(clickable
          ? {
              role: "button",
              tabIndex: 0,
              onClick: onOpen,
              onKeyDown: (e: KeyboardEvent) => {
                if (e.target !== e.currentTarget) return;
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                onOpen();
              },
            }
          : {})}
      >
        <Thumbs images={turn.images} />
        <FileChips files={turn.files} />
        {turn.text && (
          <div className={collapsed ? "bubble-body clipped" : "bubble-body"}>
            <span className="bubble-text">
              <WithMentions text={turn.text} />
            </span>
          </div>
        )}
        {long && (
          <span className="bubble-foot">
            <Toggle collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} />
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * The conversation the way a person reads it. Everything the agent actually
 * did — thinking, tool calls, permission prompts — sits behind the bubble and
 * opens in the drawer, so the chat never scrolls away while the agent grinds.
 */
export function Chat({
  turns,
  hasOlder,
  onLoadOlder,
  working,
  streamingText,
  activity,
  alert,
  openKey,
  onOpen,
  group,
  owner,
  speaking,
  nameFor,
  avatarNonce,
  onReply,
}: {
  turns: Turn[];
  /** There is conversation above what is loaded. */
  hasOlder: boolean;
  onLoadOlder: () => Promise<void>;
  working: boolean;
  streamingText: string;
  activity: Activity;
  /** A permission is waiting: the live bubble blinks orange. */
  alert: boolean;
  openKey?: string;
  onOpen: (key: string) => void;
  /** More than one agent has been in this conversation: bubbles carry names. */
  group: boolean;
  /** Who the conversation was opened with — the author of unsigned replies. */
  owner: string;
  /** Whose turn is running, for the bubble that has not said anything yet. */
  speaking?: string;
  nameFor: (slug: string) => string;
  avatarNonce: number;
  /** Replies to a code comment go out as a message in this conversation. */
  onReply?: (text: string) => void;
}) {
  const view = useRef<HTMLDivElement>(null);
  const whoFor = (agent: string | undefined) => {
    if (!group) return undefined;
    const slug = agent ?? owner;
    return { agent: slug, name: nameFor(slug), nonce: avatarNonce };
  };
  const noteText = (turn: Turn) => {
    const name = turn.agent ? nameFor(turn.agent) : "alguém";
    if (turn.text === "joined") return `${name} entrou na conversa`;
    if (turn.text === "hop_limit") {
      return `limite de passagens entre agentes atingido · ${name} não foi chamado (chame com @ se quiser)`;
    }
    return turn.text;
  };
  /** Only follow the conversation while the reader is already at the bottom. */
  const stick = useRef(true);

  /** Drives the jump button; a ref alone would never re-render it. */
  const [atBottom, setAtBottom] = useState(true);
  /** Something arrived while you were reading further up. */
  const [missed, setMissed] = useState(false);
  const track = useRef<HTMLDivElement>(null);
  /** Last element in the list; scrolling to it is immune to height timing. */
  const bottom = useRef<HTMLDivElement>(null);

  /** When we last moved the scroll ourselves — see `onScroll`. */
  const pinnedAt = useRef(0);

  const onScroll = useCallback(() => {
    const el = view.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setAtBottom((prev) => (prev === near ? prev : near));

    if (near) {
      stick.current = true;
      setMissed(false);
      return;
    }

    // Only YOU get to turn following off. Growing content fires scroll events
    // where scrollHeight is already new and scrollTop still old, which reads as
    // "far from the bottom" — and one of those used to strand the conversation
    // at the top for good, because every pin checks this flag.
    if (Date.now() - pinnedAt.current < 250) return;
    stick.current = false;
  }, []);

  /**
   * Two ways to the bottom, because each fails on its own: `scrollTop` misses
   * content that has not been laid out yet, and `scrollIntoView` needs the
   * sentinel to exist. Together they cover both.
   */
  const pin = useCallback((smooth = false) => {
    const el = view.current;
    if (!el) return;
    pinnedAt.current = Date.now();
    el.scrollTop = el.scrollHeight;
    bottom.current?.scrollIntoView({ block: "end", behavior: smooth ? "smooth" : "auto" });
  }, []);

  const toBottom = useCallback(() => {
    stick.current = true;
    setAtBottom(true);
    setMissed(false);
    pin(true);
  }, [pin]);

  const [loadingOlder, setLoadingOlder] = useState(false);

  /**
   * Pull in the previous page, keeping the line you were reading where it is.
   *
   * Content arriving above the viewport pushes everything down by its height,
   * which would throw you into the middle of a conversation you did not ask to
   * be in. Measuring from the *bottom* survives that: the distance from the end
   * of the content to where you are does not change when something is added to
   * the top.
   */
  const loadOlder = useCallback(async () => {
    const el = view.current;
    const fromEnd = el ? el.scrollHeight - el.scrollTop : 0;
    // The new content must not drag the view to the end on its way in.
    stick.current = false;
    setLoadingOlder(true);
    try {
      await onLoadOlder();
    } finally {
      setLoadingOlder(false);
    }
    requestAnimationFrame(() => {
      const current = view.current;
      if (current) current.scrollTop = current.scrollHeight - fromEnd;
    });
  }, [onLoadOlder]);

  // Markdown, images and code blocks settle after they mount, and each change
  // moves the bottom. Following the content itself beats guessing with timers.
  useEffect(() => {
    const content = track.current;
    const el = view.current;
    if (!content || !el) return;
    const observer = new ResizeObserver(() => {
      if (stick.current) pin();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [pin]);

  /**
   * Opening a conversation lands on its last message.
   *
   * The history arrives in pieces — what is on disk first, then the socket
   * replay — and markdown, code blocks and images each change the height after
   * they mount. There is no single moment when "the content is ready", so
   * instead of guessing one, this keeps re-pinning every frame until the layout
   * stops moving or you scroll away yourself.
   */
  useEffect(() => {
    stick.current = true;
    let frames = 0;
    let total = 0;
    let raf = 0;
    let previous = -1;

    const settle = () => {
      const el = view.current;
      // You took over, the height has been stable for a while, or something
      // never stops resizing — none of them are worth another frame.
      if (!el || !stick.current || frames > 90 || total++ > 600) return;
      const height = el.scrollHeight;
      if (height === previous) frames += 1;
      else {
        frames = 0;
        previous = height;
      }
      pin();
      raf = requestAnimationFrame(settle);
    };

    settle();
    return () => cancelAnimationFrame(raf);
  }, [pin]);

  const last = turns[turns.length - 1];
  // While the agent is busy its reply is the last turn — unless it hasn't
  // opened one yet, in which case a bubble with just the dots stands in.
  const liveTurn = working && last?.side === "in" && !last.done ? last : undefined;
  const pending = working && !liveTurn;

  // Resposta em voz: a reply is read sentence by sentence while it streams in,
  // and only replies seen live here: opening an old conversation reads nothing.
  const voiceOn = useFeatures().on("voz");
  const voiceMode = useVoiceMode() && voiceOn;
  const read = useRef<{ key?: string; upTo: number; agent?: string }>({ upTo: 0 });
  const liveText = liveTurn ? [liveTurn.text, streamingText].filter(Boolean).join("\n\n") : "";
  useEffect(() => {
    const r = read.current;
    if (!voiceMode) {
      read.current = { upTo: 0 };
      return;
    }
    const finishPrevious = () => {
      const finished = r.key ? turns.find((t) => t.key === r.key) : undefined;
      if (finished?.done && finished.text && finished.text.length > r.upTo) {
        speak(finished.text.slice(r.upTo), r.agent, true);
      }
    };
    if (liveTurn) {
      if (r.key !== liveTurn.key) {
        // In a group the next agent can start the moment the last one ends.
        finishPrevious();
        read.current = { key: liveTurn.key, upTo: 0, agent: liveTurn.agent };
      }
      const cut = readableCut(liveText);
      if (cut > read.current.upTo) {
        speak(liveText.slice(read.current.upTo, cut), liveTurn.agent, true);
        read.current.upTo = cut;
      }
      return;
    }
    // The turn just finished: read whatever was left after the last full sentence.
    if (r.key) {
      finishPrevious();
      read.current = { upTo: 0 };
    }
  }, [liveTurn, liveText, turns, voiceMode]);

  // A long silence while the agent works sounds like a dropped call: say so, once per turn.
  useEffect(() => {
    if (!voiceMode || !working || liveText) return;
    const timer = setTimeout(() => speak("Um momento, estou verificando.", undefined, true), 6_000);
    return () => clearTimeout(timer);
  }, [voiceMode, working, liveText === "", turns.length]);

  useEffect(() => {
    if (stick.current) pin();
    else if (turns.length) setMissed(true);
  }, [turns.length, streamingText, working, alert]);

  return (
    <div className="chat-wrap">
      <div className="chat-view" ref={view} onScroll={onScroll}>
        <div className="chat-track" ref={track}>
      {/* The conversation opens at its end. What came before is a click away,
          rather than eight megabytes nobody asked to read. */}
      {hasOlder && (
        <div className="older">
          <button className="older-btn" disabled={loadingOlder} onClick={() => void loadOlder()}>
            {loadingOlder ? "carregando…" : "carregar mensagens anteriores"}
          </button>
        </div>
      )}

      {turns.length === 0 && !working && (
        <p className="chat-empty muted">Diga algo para começar.</p>
      )}

      {turns.map((turn) =>
        turn.stalled ? (
          <StalledCard key={turn.key} notice={turn.stalled} at={turn.at} />
        ) : turn.side === "note" ? (
          <div key={turn.key} className="divider">
            <span>
              {noteText(turn)}
              {turn.at && turn.text === "archived" && (
                <span className="divider-when"> · {seamDate(turn.at)}</span>
              )}
            </span>
          </div>
        ) : turn.side === "out" ? (
          <MyBubble
            key={turn.key}
            turn={turn}
            open={turn.key === openKey}
            onOpen={() => onOpen(turn.key)}
          />
        ) : (
          <AgentBubble
            key={turn.key}
            turn={turn}
            live={turn === liveTurn}
            streamingText={streamingText}
            activity={activity}
            alert={alert && turn === liveTurn}
            open={turn.key === openKey}
            onOpen={() => onOpen(turn.key)}
            who={whoFor(turn.agent)}
            onReply={onReply}
          />
        ),
      )}

      {pending && (
        <AgentBubble
          live
          streamingText={streamingText}
          activity={activity}
          alert={alert}
          open={openKey === "live"}
          onOpen={() => onOpen("live")}
          who={whoFor(speaking)}
          onReply={onReply}
        />
      )}
          <div ref={bottom} />
        </div>
      </div>

      {!atBottom && (
        <button
          className={missed ? "to-bottom new" : "to-bottom"}
          title="Ir para a última mensagem"
          onClick={() => toBottom()}
        >
          ↓
        </button>
      )}
    </div>
  );
}
