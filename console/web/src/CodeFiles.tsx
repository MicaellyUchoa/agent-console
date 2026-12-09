import { useEffect, useMemo, useRef, useState } from "react";
import { highlightedLines, languageLabel, languageOfPath, normalizeLanguage } from "./highlight";
import { isPhantom, Listener } from "./conversation";
import { useFeatures } from "./features";
import { MicIcon, MicOffIcon } from "./icons";
import { transcribe, voiceAvailable } from "./voice";

/** As the agent calls it; see server/src/code-tools.ts. */
export const CODE_TOOL = "mcp__code__show_files";

/** Closed set: a colour only informs while it always means the same thing. */
export type CommentKind = "decisão" | "risco" | "atenção" | "nota";

const KIND_CLASS: Record<CommentKind, string> = {
  decisão: "decision",
  risco: "risk",
  atenção: "attention",
  nota: "note",
};

export type LineComment = {
  /** 1-based, relative to the excerpt sent. */
  from?: number;
  to?: number;
  kind: CommentKind;
  text: string;
};

type Change = "editado" | "criado" | "apagado" | "renomeado";

export type ShownFile = {
  path: string;
  code: string;
  language?: string;
  comments: LineComment[];
  change: Change;
};

export type FilesPayload = { summary: string; files: ShownFile[] };

const CHANGES = new Set<string>(["editado", "criado", "apagado", "renomeado"]);

function readComments(f: Record<string, unknown>): LineComment[] {
  const list = Array.isArray(f.comments) ? f.comments : [];
  const read: LineComment[] = [];
  for (const raw of list) {
    if (typeof raw !== "object" || raw === null) continue;
    const c = raw as Record<string, unknown>;
    const text = typeof c.text === "string" ? c.text.trim() : "";
    if (!text) continue;
    const from = typeof c.from_line === "number" && c.from_line > 0 ? Math.floor(c.from_line) : undefined;
    const to = typeof c.to_line === "number" && c.to_line > 0 ? Math.floor(c.to_line) : undefined;
    const kind = typeof c.kind === "string" && c.kind in KIND_CLASS ? (c.kind as CommentKind) : "nota";
    // An inverted range is the caller's slip; swapping beats dropping the comment.
    read.push({ from, to: from !== undefined && to !== undefined ? Math.max(from, to) : (to ?? from), kind, text });
  }
  return read;
}

/** Tolerant like `readDiff`: only path and code are required. */
export function readFiles(input: Record<string, unknown>): FilesPayload | undefined {
  const { summary, files } = input;
  if (!Array.isArray(files)) return undefined;

  const read: ShownFile[] = [];
  for (const raw of files) {
    if (typeof raw !== "object" || raw === null) continue;
    const f = raw as Record<string, unknown>;
    if (typeof f.path !== "string" || typeof f.code !== "string") continue;
    if (!f.path.trim() || !f.code.trim()) continue;
    read.push({
      path: f.path,
      code: f.code.replace(/\n$/, ""),
      language: typeof f.language === "string" ? f.language : undefined,
      comments: readComments(f),
      change: typeof f.change === "string" && CHANGES.has(f.change) ? (f.change as Change) : "editado",
    });
  }
  if (!read.length) return undefined;

  return {
    summary: typeof summary === "string" && summary.trim() ? summary : "Arquivos alterados",
    files: read,
  };
}

const baseName = (path: string) => path.split(/[/\\]/).pop() ?? path;

function fileType(file: ShownFile): string {
  const name = baseName(file.path);
  const dot = name.lastIndexOf(".");
  if (dot > 0) return name.slice(dot + 1).toUpperCase();
  return languageLabel(normalizeLanguage(file.language) || languageOfPath(file.path)).toUpperCase();
}

function range(c: LineComment): string {
  if (c.from === undefined) return "";
  if (c.to === undefined || c.to === c.from) return `L${c.from}`;
  return `L${c.from}–${c.to}`;
}

function Lines({
  file,
  focused,
  onLineClick,
  register,
}: {
  file: ShownFile;
  focused: number | undefined;
  onLineClick: (comment: number) => void;
  register: (line: number, el: HTMLDivElement | null) => void;
}) {
  const id = normalizeLanguage(file.language) || languageOfPath(file.path);
  const lines = useMemo(() => highlightedLines(file.code, id), [file.code, id]);

  const commentAt = (n: number): number | undefined => {
    const i = file.comments.findIndex((c) => c.from !== undefined && n >= c.from && n <= (c.to ?? c.from));
    return i === -1 ? undefined : i;
  };

  return (
    <div className="code-lines">
      {lines.map((html, index) => {
        const n = index + 1;
        const owner = commentAt(n);
        const className = ["code-line", owner !== undefined && "annotated", owner !== undefined && owner === focused && "focused"]
          .filter(Boolean)
          .join(" ");
        return (
          <div
            key={n}
            className={className}
            ref={(el) => register(n, el)}
            onClick={owner === undefined ? undefined : () => onLineClick(owner)}
          >
            <span className={`code-mark ${owner !== undefined ? KIND_CLASS[file.comments[owner].kind] : ""}`}>
              {owner !== undefined ? "•" : ""}
            </span>
            <span className="code-num">{n}</span>
            <code className="code-text hljs" dangerouslySetInnerHTML={{ __html: html || " " }} />
          </div>
        );
      })}
    </div>
  );
}

/** What the agent reads: which comment is being answered, then the answer. */
function replyMessage(file: ShownFile, c: LineComment, answer: string): string {
  const where = [`\`${baseName(file.path)}\``, range(c)].filter(Boolean).join(" ");
  return `Sobre o seu comentário em ${where} (${c.kind}):\n> ${c.text.replace(/\n/g, "\n> ")}\n\n${answer}`;
}

/**
 * Typed or spoken. What the mic hears lands in the box instead of going out on
 * its own, so a misheard word can be fixed before the agent acts on it.
 */
function ReplyBox({ onSend, onCancel }: { onSend: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(0);
  const [micError, setMicError] = useState<string>();
  const [voice, setVoice] = useState(false);
  const voiceOn = useFeatures().on("voz");
  const listener = useRef<Listener | undefined>(undefined);

  useEffect(() => {
    if (voiceOn) void voiceAvailable().then((v) => setVoice(v.available));
  }, [voiceOn]);

  const stop = () => {
    listener.current?.stop(true);
    listener.current = undefined;
    setListening(false);
  };
  useEffect(() => () => listener.current?.stop(), []);

  const start = async () => {
    setMicError(undefined);
    try {
      const l = new Listener({
        onSegment: async (wav) => {
          setTranscribing((n) => n + 1);
          try {
            const said = (await transcribe(wav)).trim();
            if (!isPhantom(said)) setText((t) => (t.trim() ? `${t.trim()} ${said}` : said));
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message !== "áudio vazio") setMicError(message);
          } finally {
            setTranscribing((n) => n - 1);
          }
        },
        onState: () => {},
        isPlaying: () => false,
        onBargeIn: () => {},
      });
      await l.start();
      listener.current = l;
      setListening(true);
    } catch (error) {
      setMicError(`microfone: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const ready = text.trim() !== "" && transcribing === 0;
  const submit = () => {
    if (!ready) return;
    stop();
    onSend(text.trim());
  };

  return (
    <div className="reply-box" onClick={(e) => e.stopPropagation()}>
      <textarea
        autoFocus
        rows={3}
        value={text}
        placeholder={listening ? "Pode falar…" : "Sua resposta"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // Escape here closes the box, not the whole view.
          if (e.key === "Escape") {
            e.stopPropagation();
            stop();
            onCancel();
          }
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      {micError && <p className="reply-error">{micError}</p>}
      <div className="reply-actions">
        {voice && (
          <button
            className={listening ? "icon mic on" : "icon mic"}
            title={listening ? "Parar de ouvir" : "Responder falando: o que você disser aparece aqui para revisar"}
            aria-pressed={listening}
            onClick={() => (listening ? stop() : void start())}
          >
            {listening ? <MicIcon /> : <MicOffIcon />}
          </button>
        )}
        {transcribing > 0 && <span className="muted reply-status">transcrevendo…</span>}
        <span className="reply-spacer" />
        <button
          className="line-note-reply"
          onClick={() => {
            stop();
            onCancel();
          }}
        >
          Cancelar
        </button>
        <button className="primary" disabled={!ready} onClick={submit}>
          Enviar
        </button>
      </div>
    </div>
  );
}

/** Full screen: tabs on top, code on the left, comments on the right. */
export function FilesView({
  payload,
  onClose,
  onReply,
}: {
  payload: FilesPayload;
  onClose: () => void;
  /** Absent where there is no conversation to answer in. */
  onReply?: (text: string) => void;
}) {
  const [tab, setTab] = useState(0);
  const [focused, setFocused] = useState<number>();
  const [replying, setReplying] = useState<number>();
  /** "tab:comment" of what was already answered, so the reader sees it went. */
  const [answered, setAnswered] = useState<Set<string>>(new Set());
  const lineEls = useRef(new Map<number, HTMLDivElement>());

  const file = payload.files[Math.min(tab, payload.files.length - 1)];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    setFocused(undefined);
    setReplying(undefined);
    lineEls.current = new Map();
  }, [tab]);

  const focus = (index: number) => {
    setFocused(index);
    const from = file.comments[index]?.from;
    if (from !== undefined) lineEls.current.get(from)?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="files-modal" onClick={(e) => e.stopPropagation()}>
        <header className="files-head">
          <div>
            <strong>{payload.summary}</strong>
            <span className="muted">
              {` · ${payload.files.length} arquivo${payload.files.length > 1 ? "s" : ""}`}
            </span>
          </div>
          <button className="icon" title="Fechar (Esc)" onClick={onClose}>
            ×
          </button>
        </header>

        <div className="files-tabs" role="tablist">
          {payload.files.map((f, i) => (
            <button
              key={`${f.path}-${i}`}
              role="tab"
              aria-selected={i === tab}
              className={i === tab ? "files-tab active" : "files-tab"}
              onClick={() => setTab(i)}
            >
              {baseName(f.path)}
              {f.comments.length > 0 && <span className="files-tab-count">{f.comments.length}</span>}
            </button>
          ))}
        </div>

        <div className="files-path">
          <span className="muted">{file.path}</span>
          <span className="files-type">{fileType(file)}</span>
          {file.change !== "editado" && <span className={`files-change ${file.change}`}>{file.change}</span>}
        </div>

        <div className="files-body">
          <div className="files-code">
            <Lines
              file={file}
              focused={focused}
              onLineClick={focus}
              register={(line, el) => {
                if (el) lineEls.current.set(line, el);
                else lineEls.current.delete(line);
              }}
            />
          </div>

          <aside className="files-notes">
            <header className="files-notes-head">
              <strong>Comentários</strong>
              <span className="muted">{file.comments.length}</span>
            </header>
            {file.comments.length === 0 && <p className="muted files-empty">Nenhum comentário neste arquivo.</p>}
            {file.comments.map((c, i) => (
              <div key={i} className={`line-note ${KIND_CLASS[c.kind]}${i === focused ? " focused" : ""}`}>
                <button className="line-note-main" onClick={() => focus(i)}>
                  <span className="line-note-head">
                    <span className="line-note-range">{range(c)}</span>
                    <span className="line-note-kind">{c.kind}</span>
                  </span>
                  <span className="line-note-text">{c.text}</span>
                </button>
                {onReply && replying === i && (
                  <ReplyBox
                    onCancel={() => setReplying(undefined)}
                    onSend={(answer) => {
                      onReply(replyMessage(file, c, answer));
                      setAnswered((done) => new Set(done).add(`${tab}:${i}`));
                      setReplying(undefined);
                    }}
                  />
                )}
                {onReply && replying !== i && (
                  <span className="line-note-foot">
                    {answered.has(`${tab}:${i}`) && <span className="muted">✓ enviado na conversa</span>}
                    <button
                      className="line-note-reply"
                      onClick={() => {
                        focus(i);
                        setReplying(i);
                      }}
                    >
                      {answered.has(`${tab}:${i}`) ? "Responder de novo" : "Responder"}
                    </button>
                  </span>
                )}
              </div>
            ))}
          </aside>
        </div>
      </div>
    </div>
  );
}

/** The card in the conversation that opens the files. */
export function FilesCard({ payload, onOpen }: { payload: FilesPayload; onOpen: () => void }) {
  const names = payload.files.map((f) => baseName(f.path));
  const notes = payload.files.reduce((total, f) => total + f.comments.length, 0);
  return (
    <button className="diff-card" onClick={onOpen}>
      <span className="diff-card-title">✎ {payload.summary}</span>
      <span className="diff-card-meta muted">
        {names.slice(0, 3).join(", ")}
        {names.length > 3 ? ` +${names.length - 3}` : ""}
        {notes > 0 ? ` · ${notes} comentário${notes > 1 ? "s" : ""}` : ""} · ver o código
      </span>
    </button>
  );
}
