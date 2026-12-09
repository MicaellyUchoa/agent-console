import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createSession,
  deleteHistory,
  deleteSession,
  fetchAgents,
  fetchBoard,
  fetchContext,
  fetchHistory,
  fetchSessions,
  fetchLimits,
  fetchStoredMessages,
  fetchUsage,
  deleteMessages,
  recomputeSubject,
  searchConversations,
  renameSession,
  setTopicStatus,
  fetchPins,
  setPinned,
  smartSearch,
  wakeConversation,
} from "./api";
import { Aside } from "./Aside";
import { Avatar, AvatarEditor } from "./Avatar";
import { PendingOk } from "./Board";
import { registerVoices, setVoiceMode, stopSpeaking, transcribe, useVoiceMode, voiceAvailable } from "./voice";
import { isPhantom, Listener, type ListenState } from "./conversation";
import { Kanban } from "./Kanban";
import { AutonomosView, useAutonomousPending } from "./Autonomos";
import { Settings, ShareAsk, useShare } from "./Settings";
import { Onboarding } from "./Onboarding";
import { suggestAgents, useProfile } from "./profile";
import { useFeatures } from "./features";
import { Chat } from "./Chat";
import { MicIcon, MicOffIcon } from "./icons";
import { Drawer } from "./Drawer";
import { formatBytes, allFiles, looksTextual, toTextAttachment } from "./files";
import { imageSrc, toAttachment } from "./images";
import { toTurns, type Turn } from "./turns";
import type {
  Agent,
  Attachment,
  Board as BoardData,
  ContextUsage,
  EffortLevel,
  PermissionMode,
  PlanLimits,
  SdkMessage,
  SessionHit,
  SessionSummary,
  SmartHit,
  TopicStatus,
  Usage,
  Window,
} from "./types";
import { useSession } from "./useSession";

/**
 * What you have typed but not sent, in one conversation.
 *
 * It belongs to the conversation, not to the box. The composer used to keep the
 * text in its own state and is never remounted when you switch — only `Chat`
 * is keyed — so a half-written message to gus followed you into the next chat
 * and could be sent to the wrong agent.
 */
type Draft = { text: string; attachments: Attachment[] };

const EMPTY_DRAFT: Draft = { text: "", attachments: [] };

const PERMISSION_MODES: PermissionMode[] = ["default", "plan", "dontAsk", "bypassPermissions"];
const EFFORT_LEVELS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

const PERMISSION_LABELS: Record<string, { label: string; hint: string }> = {
  default: { label: "Pede permissão", hint: "Pergunta antes de editar arquivo ou rodar comando" },
  plan: { label: "Só planeja", hint: "Lê e propõe um plano, sem mudar nada" },
  dontAsk: { label: "Não pergunta", hint: "Faz só o que já está liberado; o resto é recusado sem perguntar" },
  bypassPermissions: { label: "Liberado", hint: "Faz tudo sem pedir permissão" },
};

const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: "Baixo",
  medium: "Médio",
  high: "Alto",
  xhigh: "Muito alto",
  max: "Máximo",
};

const EFFORT_HINTS: Record<EffortLevel, string> = {
  low: "Resposta rápida e barata, explora pouco",
  medium: "Equilíbrio entre velocidade e cuidado",
  high: "Investiga mais antes de responder",
  xhigh: "Para problema difícil, demora mais",
  max: "Tudo o que puder, o mais caro",
};

/** `?` que abre, no hover ou no foco, a explicação de cada opção de um seletor. */
function InfoTip({ sections }: { sections: { title: string; items: { label: string; hint: string }[] }[] }) {
  return (
    <span className="info-tip" tabIndex={0} aria-label="O que significam essas opções">
      ?
      <span className="info-tip-body" role="tooltip">
        {sections.map((section) => (
          <span key={section.title} className="info-tip-section">
            <strong>{section.title}</strong>
            {section.items.map((item) => (
              <span key={item.label} className="info-tip-item">
                <b>{item.label}</b> {item.hint}
              </span>
            ))}
          </span>
        ))}
      </span>
    </span>
  );
}

const PERMISSION_TIP = {
  title: "Permissões",
  items: PERMISSION_MODES.map((m) => PERMISSION_LABELS[m]),
};
const EFFORT_TIP = {
  title: "Esforço",
  items: EFFORT_LEVELS.map((e) => ({ label: EFFORT_LABELS[e], hint: EFFORT_HINTS[e] })),
};
const MAX_ATTACHMENTS = 8;

/** Everyone in a conversation, opener first — older rows only know the opener. */
function participantsOf(session: SessionSummary): string[] {
  return session.participants?.length ? session.participants : [session.agent];
}

/** Lowercase, no accents, no spaces: how `@` matches a name as you type it. */
function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, "");
}

/**
 * The `@name` being typed right before the caret, if any. `start` is where the
 * `@` sits, so picking a name replaces exactly what was typed.
 */
function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const match = /(?:^|\s)@([\p{L}\p{N}_-]*)$/u.exec(text.slice(0, caret));
  return match ? { start: caret - match[1].length - 1, query: match[1] } : null;
}

/** Same shape WhatsApp uses in the list: time today, "Yesterday", then a date. */
function listTime(iso: string): string {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);

  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { day: "2-digit", month: "2-digit" });
}

/** The suggested agents at the top, in the order suggested; the rest as they were. */
function suggestedFirst(list: Agent[], suggested: string[]): Agent[] {
  const rank = (a: Agent) => (suggested.includes(a.name) ? suggested.indexOf(a.name) : suggested.length);
  return [...list].sort((x, y) => rank(x) - rank(y));
}

/** What the new-conversation form decided, beyond the session itself. */
type NewConversation = { session: SessionSummary; subject?: string; invite: string[] };

function NewSession({
  agents,
  onCreated,
  onClose,
}: {
  agents: Agent[];
  onCreated: (created: NewConversation) => void;
  onClose: () => void;
}) {
  /** In the order you picked them: the first opens the conversation and answers first. */
  const [picked, setPicked] = useState<string[]>([]);
  const [subject, setSubject] = useState("");
  const [cwd, setCwd] = useState("");
  const [mode, setMode] = useState<PermissionMode>("default");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [suggesting, setSuggesting] = useState(false);
  /** Why each suggested agent fits, shown on its card. */
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const suggestedFor = useRef("");

  // `displayName` is written by the skills that create a character
  // (`criar-agente`, `agentito`) and by nothing else — a utility agent like
  // `gsd-planner` has none. So its presence, not a naming convention, is what
  // separates "a personality you chose" from "a role the toolkit ships".
  const customAgents = agents.filter((a) => a.displayName);
  const standardAgents = agents.filter((a) => !a.displayName);
  const [kindTab, setKindTab] = useState<"custom" | "standard">(
    customAgents.length > 0 ? "custom" : "standard",
  );
  const shown = kindTab === "custom" ? customAgents : standardAgents;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const toggle = (name: string) =>
    setPicked((prev) => (prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]));

  const submit = async () => {
    if (picked.length === 0) return;
    setBusy(true);
    setError(undefined);
    try {
      const session = await createSession({ agent: picked[0], cwd, permissionMode: mode });
      onCreated({ session, subject: subject.trim() || undefined, invite: picked.slice(1) });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const nameOf = (slug: string) => agents.find((a) => a.name === slug)?.displayName ?? slug;

  const suggest = async () => {
    const wanted = subject.trim();
    if (!wanted || suggesting || suggestedFor.current === wanted) return;
    setSuggesting(true);
    setError(undefined);
    try {
      const picks = (await suggestAgents(wanted)).filter((p) => agents.some((a) => a.name === p.name));
      suggestedFor.current = wanted;
      if (!picks.length) {
        setError("Nenhum personagem combina com esse assunto. Escolha na lista.");
        return;
      }
      setPicked(picks.map((p) => p.name));
      setReasons(Object.fromEntries(picks.map((p) => [p.name, p.motivo])));
      setKindTab("custom");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSuggesting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="new-session" onClick={(e) => e.stopPropagation()}>
        <h2>Nova conversa</h2>
        <label>
          Assunto
          <span className="subject-row">
            <input
              value={subject}
              autoFocus
              placeholder="O que você quer tocar? Ex.: alinhar prazo do contrato com produto"
              onChange={(e) => setSubject(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void suggest();
                }
              }}
            />
            <button
              type="button"
              className="btn"
              disabled={!subject.trim() || suggesting}
              title="O modelo mais barato lê a especialidade de cada personagem e marca os mais indicados"
              onClick={() => void suggest()}
            >
              {suggesting ? "Escolhendo…" : "✨ Sugerir agentes"}
            </button>
          </span>
        </label>
        <label>Agentes {picked.length > 0 && <span className="muted">· {picked.map(nameOf).join(", ")}</span>}</label>
        <div className="kind-tabs">
          <button
            type="button"
            className={kindTab === "custom" ? "kind-tab active" : "kind-tab"}
            disabled={customAgents.length === 0}
            onClick={() => setKindTab("custom")}
          >
            Personalizados{customAgents.length > 0 ? ` (${customAgents.length})` : ""}
          </button>
          <button
            type="button"
            className={kindTab === "standard" ? "kind-tab active" : "kind-tab"}
            disabled={standardAgents.length === 0}
            onClick={() => setKindTab("standard")}
          >
            Padrão{standardAgents.length > 0 ? ` (${standardAgents.length})` : ""}
          </button>
        </div>
        <div className="agent-options">
          {suggestedFirst(shown, Object.keys(reasons)).map((a) => {
            const order = picked.indexOf(a.name);
            return (
              <button
                key={a.name}
                type="button"
                className={order >= 0 ? "agent-option selected" : "agent-option"}
                onClick={() => toggle(a.name)}
              >
                <span className="agent-option-head">
                  <Avatar name={a.name} size={26} />
                  <span className="agent-option-name">{a.displayName ?? a.name}</span>
                  {order >= 0 && <span className="agent-option-order">{order + 1}</span>}
                </span>
                {reasons[a.name] && order >= 0 ? (
                  <span className="agent-option-why">✨ {reasons[a.name]}</span>
                ) : (
                  (a.why || a.description) && <span className="agent-option-desc">{a.why || a.description}</span>
                )}
              </button>
            );
          })}
        </div>
        <p className="muted new-session-hint">
          O primeiro escolhido abre a conversa. Os outros já ficam chamados com @ na sua primeira
          mensagem, e você pode chamar mais gente depois.
        </p>
        <label>
          Pasta de trabalho
          <input
            value={cwd}
            placeholder="~ (sua pasta pessoal)"
            onChange={(e) => setCwd(e.target.value)}
          />
        </label>
        <label>
          <span className="label-with-tip">
            Permissões <InfoTip sections={[PERMISSION_TIP]} />
          </span>
          <select value={mode} onChange={(e) => setMode(e.target.value as PermissionMode)}>
            {PERMISSION_MODES.map((m) => (
              <option key={m} value={m}>
                {PERMISSION_LABELS[m].label}
              </option>
            ))}
          </select>
        </label>
        <div className="modal-actions">
          <button onClick={onClose}>Cancelar</button>
          <button className="primary" disabled={picked.length === 0 || busy} onClick={submit}>
            {busy ? "Abrindo…" : "Abrir conversa"}
          </button>
        </div>
        {error && <p className="error-text">{error}</p>}
      </div>
    </div>
  );
}

function ChatList({
  sessions,
  activeId,
  avatarNonce,
  onSelect,
  onToggleStatus,
  pinned,
  onTogglePin,
  displayName,
  compact,
}: {
  sessions: SessionSummary[];
  activeId?: string;
  avatarNonce: number;
  onSelect: (id: string) => void;
  onToggleStatus: (session: SessionSummary) => void;
  pinned: Set<string>;
  /** Absent when pinning is switched off in Ajustes. */
  onTogglePin?: (session: SessionSummary) => void;
  displayName: (agent: string) => string;
  /** Sized to its rows instead of filling the sidebar: the pinned list sits above another. */
  compact?: boolean;
}) {
  return (
    <ul className={compact ? "chat-list compact" : "chat-list"}>
      {sessions.map((session) => {
        const waiting = session.topicStatus === "waiting";
        return (
          <li key={session.id} className={session.id === activeId ? "chat active" : "chat"}>
            <button className="chat-open" onClick={() => onSelect(session.id)}>
              <span className="chat-body">
                <span className="chat-row">
                  <span className="chat-name">{session.preview ?? session.title ?? "Nova conversa"}</span>
                  <span className="chat-time">{listTime(session.createdAt)}</span>
                </span>
                <span className="chat-row">
                  <span className="chat-people">
                    <span className="faces">
                      {participantsOf(session)
                        .slice(0, 4)
                        .map((slug) => (
                          <Avatar key={slug} name={slug} size={20} nonce={avatarNonce} />
                        ))}
                    </span>
                    <span className="chat-preview">{participantsOf(session).map(displayName).join(", ")}</span>
                  </span>
                  <span className="chat-marks">
                    {!!session.queuedTurns && (
                      <span
                        className="chat-queue"
                        title={`${session.queuedTurns} pedido(s) esperando este terminar`}
                      >
                        {session.queuedTurns}
                      </span>
                    )}
                    {session.state === "running" && <span className="chat-dot" title="alguém está respondendo" />}
                  </span>
                </span>
              </span>
            </button>
            {onTogglePin && (
              <button
                className={pinned.has(session.id) ? "chat-status chat-pin pinned" : "chat-status chat-pin"}
                title={pinned.has(session.id) ? "Desafixar" : "Fixar no topo"}
                onClick={(e) => {
                  e.stopPropagation();
                  onTogglePin(session);
                }}
              >
                📌
              </button>
            )}
            <button
              className={waiting ? "chat-status waiting" : "chat-status"}
              title={waiting ? "Marcar como ativo" : "Marcar como em espera"}
              onClick={(e) => {
                e.stopPropagation();
                onToggleStatus(session);
              }}
            >
              {waiting ? "▶" : "⏸"}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The window's size, not the time left in it — the label is identity, and
 * `resetLabel` carries the countdown. An unmapped name says so rather than
 * printing its key: the usage API is experimental and coins window names we
 * don't know (`nimbus_quill` arrives today), so a leak here is a matter of when.
 */
const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5h",
  seven_day: "7d",
  seven_day_opus: "7d Opus",
  seven_day_sonnet: "7d Sonnet",
  seven_day_oauth_apps: "7d apps",
  overage: "excedente",
};

/**
 * When the window comes back, as a distance rather than a clock reading —
 * "em 1h20" is the question actually being asked. Past a day, the weekday is
 * easier to place than a count of hours.
 */
function resetLabel(resetsAt: string, now: number): string {
  const ms = new Date(resetsAt).getTime() - now;
  if (!Number.isFinite(ms)) return "";
  if (ms <= 60_000) return "volta agora";

  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `volta em ${minutes}min`;
  if (ms < 24 * 3_600_000) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest === 0 ? `volta em ${hours}h` : `volta em ${hours}h${String(rest).padStart(2, "0")}`;
  }

  const when = new Date(resetsAt);
  const day = when.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "");
  const clock = when.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  return `volta ${day} ${clock}`;
}

/**
 * How much of the plan's quota is spent, and when it comes back.
 *
 * On a subscription this is the limit that actually bites — not the dollar
 * figures elsewhere in the UI, which are list-price references. Only readable
 * while an agent is running, since it comes from the live query.
 *
 * The countdown ticks on its own because a window rolls over on the clock, not
 * on a turn: without it, the percentage sits on screen as a leftover of a
 * window that already reset. `onExpired` refetches at that moment.
 */
function Quota({ limits, onExpired }: { limits: PlanLimits; onExpired: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // A window at zero with no reset time is noise, not information.
  const shown = limits.available
    ? limits.windows.filter((w) => w.utilization > 0 || w.resetsAt)
    : [];

  const nextReset = useMemo(() => {
    const times = shown
      .map((w) => (w.resetsAt ? new Date(w.resetsAt).getTime() : Number.NaN))
      .filter((t) => Number.isFinite(t) && t > Date.now());
    return times.length > 0 ? Math.min(...times) : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown.map((w) => w.resetsAt).join("|")]);

  useEffect(() => {
    if (nextReset === undefined) return;
    // A couple of seconds of slack, so the server has certainly rolled over.
    const timer = setTimeout(onExpired, Math.max(0, nextReset - Date.now()) + 2_000);
    return () => clearTimeout(timer);
  }, [nextReset, onExpired]);

  if (!limits.available || shown.length === 0) return null;

  return (
    <div className="quota">
      <p className="quota-head muted">
        Cota do plano{limits.subscription ? ` · ${limits.subscription}` : ""}
      </p>
      {shown.map((w) => (
        <div key={w.name} className="quota-row">
          <span className="quota-name">{WINDOW_LABELS[w.name] ?? "outra janela"}</span>
          <span className="quota-bar">
            <span
              className={w.utilization >= 80 ? "quota-fill hot" : "quota-fill"}
              style={{ width: `${Math.min(100, w.utilization)}%` }}
            />
          </span>
          <span className="quota-pct">{Math.round(w.utilization)}%</span>
          <span className="quota-reset muted">
            {w.resetsAt ? resetLabel(w.resetsAt, now) : ""}
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * How full the window is, and what is taking the room.
 *
 * Not really a warning light: auto-compact only fires at 96.7% of a million and
 * nothing here has come near it. What this is for is the other cost of a fat
 * context — every turn re-sends all of it, so a bar creeping up is a bar saying
 * each further reply is slower and dearer than the last. That is the moment to
 * start a fresh conversation, and it arrives long before any limit does.
 */
function ContextBar({ context }: { context: ContextUsage }) {
  const pct = Math.min(100, (context.used / context.max) * 100);
  const compactPct = context.compactAt ? (context.compactAt / context.max) * 100 : undefined;

  return (
    <span
      className="ctx"
      title={
        `Janela: ${compact(context.used)} de ${compact(context.max)} (${Math.round(pct)}%).\n` +
        (context.compactAt
          ? `O Claude resume sozinho ao chegar em ${compact(context.compactAt)}.\n`
          : "Compactação automática desligada.\n") +
        "\nO que ocupa:\n" +
        context.categories.map((c) => `  ${c.name}: ${compact(c.tokens)}`).join("\n") +
        "\n\nCada turno reenvia tudo isso — é por aqui que uma conversa longa " +
        "fica cara e lenta, muito antes de encher."
      }
    >
      <span className="ctx-bar">
        <span
          className={pct >= 70 ? "ctx-fill hot" : "ctx-fill"}
          style={{ width: `${pct}%` }}
        />
        {compactPct !== undefined && (
          <span className="ctx-mark" style={{ left: `${compactPct}%` }} />
        )}
      </span>
      <span className="ctx-label">
        janela {Math.round(pct)}% · {compact(context.used)}
      </span>
    </span>
  );
}

const money = (n: number) => `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`;
const compact = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : `${n}`;

/**
 * What this conversation cost, and what caching saved on it.
 *
 * Both numbers are measured, not modelled: the cost is what the SDK billed,
 * and the saving is the cached tokens repriced at what they would have cost
 * had they been read fresh. Nothing here is a hypothetical baseline.
 */
function UsageBar({ usage }: { usage: Usage }) {
  const total = usage.costUsd + usage.savedByCacheUsd;
  const pct = total > 0 ? Math.round((usage.savedByCacheUsd / total) * 100) : 0;

  return (
    <div
      className="usage"
      title={
        "Valor de tabela da API. Numa conta por assinatura nada disso é cobrado " +
        "por token — serve para comparar conversas, não como fatura.\n\n" +
        `${usage.turns} turno(s) · ${compact(usage.inputTokens)} entrada · ` +
        `${compact(usage.outputTokens)} saída · ${compact(usage.cacheReadTokens)} lidos do cache · ` +
        `${compact(usage.cacheWriteTokens)} gravados\n` +
        `Modelos: ${usage.models.join(", ") || "?"}` +
        (usage.caveat ? `\nRessalva: ${usage.caveat}.` : "")
      }
    >
      <span className="usage-cost">≈{money(usage.costUsd)}</span>
      {usage.savedByCacheUsd > 0 && (
        <span className="usage-saved">
          cache poupou {usage.caveat ? "~" : ""}
          {money(usage.savedByCacheUsd)}
          {pct > 0 && <span className="muted"> ({pct}%)</span>}
        </span>
      )}
      <span className="usage-tokens muted">{compact(usage.cacheReadTokens)} do cache</span>
      {usage.history.calls > 0 && (
        <span
          className="usage-history"
          title={
            `O agente consultou o arquivo de conversas ${usage.history.calls} vez(es) e trouxe ` +
            `~${compact(usage.history.tokens)} tokens — só o que foi pedido, em vez do histórico inteiro.`
          }
        >
          histórico: {compact(usage.history.tokens)} em {usage.history.calls} consulta
          {usage.history.calls > 1 ? "s" : ""}
        </span>
      )}
    </div>
  );
}

export function App() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [history, setHistory] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [search, setSearch] = useState("");
  /** Which topics the list shows — separate from whether an agent is attached. */
  const [topicTab, setTopicTab] = useState<TopicStatus>("active");
  const [composing, setComposing] = useState(false);
  /** Which bubble the drawer is showing; `"live"` is the reply in progress. */
  const [openKey, setOpenKey] = useState<string>();
  /** Bumped on every avatar edit, to get past the browser's image cache. */
  const [avatarNonce, setAvatarNonce] = useState(0);
  /** The tail read from disk. The socket's own replay supersedes it. */
  const [stored, setStored] = useState<Window>({ messages: [], offset: 0, total: 0 });
  /** Older pages, pulled in by asking. Sits immediately before the window. */
  const [older, setOlder] = useState<SdkMessage[]>([]);
  const [olderOffset, setOlderOffset] = useState(0);
  /** Conversations whose *content* matches the search, not just their title. */
  const [hits, setHits] = useState<SessionHit[]>([]);
  /**
   * The smart search, for the description it was asked with. Only on Enter:
   * each one is a model call, and a search per keystroke would be a dozen
   * calls for one sentence.
   */
  const [smart, setSmart] = useState<{
    query: string;
    hits?: SmartHit[];
    error?: string;
  }>();
  const [usage, setUsage] = useState<Usage>();
  const [limits, setLimits] = useState<PlanLimits>();
  /** Bumped when a quota window resets, to reread it off the clock. */
  const [limitsNonce, setLimitsNonce] = useState(0);
  /** The task list. Belongs to no conversation, so it lives up here. */
  const [board, setBoard] = useState<BoardData | null>(null);
  /** How full the live agent's window is. Null when nobody is behind it. */
  const [context, setContext] = useState<ContextUsage | null>(null);
  /** The task list, in the drawer. Shares the slot with the activity drawer. */
  /** Which of the two workspaces is on screen. Remembered per browser. */
  const [view, setView] = useState<"board" | "chats" | "autonomos" | "settings">(() => {
    try {
      const saved = localStorage.getItem("console.view");
      return saved === "board" || saved === "autonomos" || saved === "settings" ? saved : "chats";
    } catch {
      return "chats";
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("console.view", view);
    } catch {
      /* a private window: the view just isn't remembered */
    }
  }, [view]);
  /** Unsent text, per conversation. Kept here so switching away keeps it there. */
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  /** Recomputing every row's subject label at once — see `recomputeSubjects`. */
  const [recomputingSubjects, setRecomputingSubjects] = useState(false);

  const all = useMemo(() => [...sessions, ...history], [sessions, history]);
  const active = all.find((s) => s.id === activeId);
  const listed = useMemo(() => all.filter((s) => !s.autonomous), [all]);
  /** The conversation is still here; the agent that served it is not. */
  const asleep = !!active?.archived;

  // Everywhere a session only carries the agent's slug (avatar lookups,
  // session creation, the Task-tool identifier), showing it as-is is fine.
  // Everywhere a person reads it, the persona's own `displayName` — set once
  // in the agent's frontmatter — should win.
  const nameFor = useCallback(
    (slug: string) => agents.find((a) => a.name === slug)?.displayName ?? slug,
    [agents],
  );

  // Nothing to connect to while it sleeps — the first message wakes it.
  const connection = useSession(activeId, !asleep);

  const refresh = useCallback(async () => {
    const [live, past] = await Promise.all([fetchSessions(), fetchHistory()]);
    setSessions(live);
    setHistory(past);
  }, []);

  /**
   * Backfill for conversations from before the subject label existed (or
   * whose first attempt never landed): asks again, one at a time so as not
   * to fire a dozen model calls at once, then reloads the list.
   */
  const recomputeSubjects = useCallback(async () => {
    setRecomputingSubjects(true);
    try {
      for (const session of all) {
        await recomputeSubject(session.id).catch(() => undefined);
      }
      await refresh();
    } finally {
      setRecomputingSubjects(false);
    }
  }, [all, refresh]);

  const reloadAgents = useCallback(
    () => fetchAgents().then((list) => (registerVoices(list), setAgents(list))),
    [],
  );
  useEffect(() => {
    Promise.all([reloadAgents(), refresh()]).catch((err) =>
      setLoadError(err instanceof Error ? err.message : String(err)),
    );
  }, [refresh, reloadAgents]);
  const profile = useProfile();
  const hidden = profile?.ocultos ?? [];
  const { share, reload: reloadShare } = useShare();

  useEffect(() => setOpenKey(undefined), [activeId]);

  useEffect(() => setStored({ messages: [], offset: 0, total: 0 }), [activeId]);

  // What's on disk for this conversation, shown until (or unless) a socket
  // replays it: while an agent wakes up, and again once one goes away and the
  // socket takes its messages with it. Only the last few turns — the rest is a
  // click away, and shipping all of it is what made opening a chat crawl.
  useEffect(() => {
    if (!activeId) return;
    let live = true;
    fetchStoredMessages(activeId)
      .then((window) => live && setStored(window))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [activeId, asleep]);

  // The socket carries the authoritative summary (title, state) for whichever
  // session is open; fold it back into the list so the row stays in sync.
  useEffect(() => {
    const fresh = connection.session;
    if (!fresh) return;
    setSessions((prev) => prev.map((s) => (s.id === fresh.id ? { ...s, ...fresh } : s)));
  }, [connection.session]);

  // Two sources for the same window — the socket while an agent is behind the
  // conversation, the disk otherwise — plus whatever older pages were asked
  // for, which always sit immediately before it.
  const socketed = connection.messages.length > 0;
  const windowMessages = socketed ? connection.messages : stored.messages;
  const windowOffset = socketed ? connection.offset : stored.offset;

  const messages = useMemo(
    () => (older.length ? [...older, ...windowMessages] : windowMessages),
    [older, windowMessages],
  );
  /** Where `messages[0]` sits in the stored transcript. */
  const offset = older.length ? olderOffset : windowOffset;
  const turns = useMemo(() => toTurns(messages), [messages]);

  // Pages belong to the window they were loaded against: switching conversation
  // drops them, and so does the socket taking over with a window of its own.
  useEffect(() => {
    setOlder([]);
    setOlderOffset(0);
  }, [activeId, windowOffset]);

  const loadOlder = useCallback(async () => {
    if (!activeId || offset === 0) return;
    try {
      const page = await fetchStoredMessages(activeId, offset);
      if (page.messages.length === 0) return;
      setOlder((prev) => [...page.messages, ...prev]);
      setOlderOffset(page.offset);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [activeId, offset]);

  /** Patch one conversation wherever it is listed — live or stored. */
  const patchRow = useCallback((next: SessionSummary) => {
    const apply = (list: SessionSummary[]) => list.map((s) => (s.id === next.id ? { ...s, ...next } : s));
    setSessions(apply);
    setHistory(apply);
  }, []);

  const rename = useCallback(
    async (id: string, subject: string) => {
      try {
        patchRow(await renameSession(id, subject));
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [patchRow],
  );

  const onCreated = useCallback(
    async ({ session, subject, invite }: NewConversation) => {
      setSessions((prev) => [...prev, session]);
      setActiveId(session.id);
      setComposing(false);
      setView("chats");
      // The others you picked are already called in your first message; you
      // write the rest of it.
      if (invite.length) {
        setDrafts((all) => ({
          ...all,
          [session.id]: { text: `${invite.map((n) => `@${n}`).join(" ")} `, attachments: [] },
        }));
      }
      if (subject) await rename(session.id, subject);
    },
    [rename],
  );

  /** From a card on the board into its conversation. */
  const openChat = useCallback(
    async (id: string) => {
      setView("chats");
      setActiveId(id);
      await refresh().catch(() => undefined);
    },
    [refresh],
  );

  /** Forget a conversation's unsent text — on send, and on delete. */
  const dropDraft = useCallback((id: string) => {
    setDrafts((all) => {
      if (!(id in all)) return all;
      const { [id]: gone, ...rest } = all;
      return rest;
    });
  }, []);

  // Closing ends the agent but keeps the transcript: the row comes back as
  // archived on the next refresh, and stays readable.
  const closeRow = useCallback(
    async (session: SessionSummary) => {
      try {
        if (session.archived) {
          if (!window.confirm(`Apagar a conversa "${session.preview ?? session.title ?? "sem título"}" para sempre?`)) return;
          await deleteHistory(session.id);
          // The conversation is gone; what you were writing to it has nowhere
          // left to belong.
          dropDraft(session.id);
          setActiveId((current) => (current === session.id ? undefined : current));
        } else {
          await deleteSession(session.id);
        }
        await refresh();
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [refresh, dropDraft, nameFor],
  );

  // The server titles a session from its first prompt; mirror that locally so
  // the row shows a preview without waiting for a reconnect.
  /**
   * Edit the open conversation's draft. Takes an updater rather than a value
   * because attaching files loops one at a time, and a captured draft would go
   * stale between iterations — the second file would land on top of the first.
   */
  const editDraft = useCallback(
    (update: (prev: Draft) => Draft) => {
      if (!activeId) return;
      setDrafts((all) => ({ ...all, [activeId]: update(all[activeId] ?? EMPTY_DRAFT) }));
    },
    [activeId],
  );

  const send = useCallback(
    async (text: string, attachments: Attachment[]) => {
      // Sent is no longer a draft. Cleared here rather than in the composer so
      // the conversation it belonged to is the one that forgets it.
      if (activeId) dropDraft(activeId);

      // Held in the socket's outbox if there is no agent yet; the wake below
      // opens the connection and flushes it.
      connection.send(
        text,
        attachments
          .filter((a) => a.kind === "image")
          .map(({ mediaType, data }) => ({ mediaType, data })),
        attachments.filter((a) => a.kind === "text").map(({ name, text }) => ({ name, text })),
      );

      if (asleep && activeId) {
        try {
          await wakeConversation(activeId);
          await refresh();
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }

      const preview =
        text.slice(0, 80) ||
        attachments.find((a) => a.kind === "text")?.name ||
        `📷 ${attachments.length} image${attachments.length > 1 ? "s" : ""}`;
      setSessions((prev) =>
        prev.map((s) => (s.id === activeId && !s.title ? { ...s, title: preview } : s)),
      );
    },
    [connection, activeId, asleep, refresh, dropDraft],
  );

  // Deleting is the console forgetting, not the agent forgetting. Both copies
  // have to go: the browser's, or the bubble stays until a reload, and the
  // server's, or a reconnect replays it straight back.
  //
  // A turn's indices are positions in what is on screen, and the screen holds a
  // window — so they only mean a line on disk once `offset` is added back.
  // Every local copy then subtracts its own origin, because the three arrays
  // start in three different places.
  const forgetTurn = useCallback(
    async (turn: Turn) => {
      if (!activeId) return;
      const what = turn.side === "out" ? "sua mensagem" : "esta resposta";
      if (!window.confirm(`Apagar ${what} da conversa? Isso não tem volta.`)) return;

      const absolute = turn.indices.map((index) => index + offset);
      const localTo = (origin: number) =>
        new Set(absolute.map((index) => index - origin).filter((index) => index >= 0));

      try {
        const { freed } = await deleteMessages(activeId, absolute);
        connection.forget([...localTo(windowOffset)]);
        setStored((prev) => {
          const doomed = localTo(prev.offset);
          return { ...prev, messages: prev.messages.filter((_, index) => !doomed.has(index)) };
        });
        setOlder((prev) => {
          const doomed = localTo(olderOffset);
          return prev.filter((_, index) => !doomed.has(index));
        });
        setOpenKey(undefined);
        setLoadError(freed > 0 ? `Liberado ${(freed / 1024).toFixed(0)} KB.` : undefined);
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeId, connection, offset, windowOffset, olderOffset],
  );

  const [pins, setPins] = useState<string[]>([]);
  useEffect(() => {
    fetchPins().then(setPins).catch(() => undefined);
  }, []);
  const features = useFeatures();
  const pinning = features.on("fixar");
  const pinnedSet = useMemo(() => new Set(pinning ? pins : []), [pins, pinning]);

  const togglePin = useCallback(
    async (session: SessionSummary) => {
      const next = !pinnedSet.has(session.id);
      setPins((list) => (next ? [...list, session.id] : list.filter((id) => id !== session.id)));
      try {
        setPins(await setPinned(session.id, next));
      } catch (err) {
        setPins((list) => (next ? list.filter((id) => id !== session.id) : [...list, session.id]));
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [pinnedSet],
  );

  const matches = useCallback(
    (s: SessionSummary) => {
      const term = search.trim().toLowerCase();
      return term
        ? `${participantsOf(s).map(nameFor).join(" ")} ${participantsOf(s).join(" ")} ${s.preview ?? ""} ${s.title ?? ""} ${s.cwd}`
            .toLowerCase()
            .includes(term)
        : true;
    },
    [search, nameFor],
  );

  // Pinned rows show in both tabs: pinning says "keep this in reach", whatever its status.
  const pinnedVisible = useMemo(() => {
    const byId = new Map(listed.map((s) => [s.id, s]));
    return [...pinnedSet].map((id) => byId.get(id)).filter((s): s is SessionSummary => !!s && matches(s));
  }, [listed, pinnedSet, matches]);

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return listed
      .filter((s) => !pinnedSet.has(s.id))
      .filter((s) => (topicTab === "waiting" ? s.topicStatus === "waiting" : s.topicStatus !== "waiting"))
      .filter((s) =>
        term
          ? `${participantsOf(s).map(nameFor).join(" ")} ${participantsOf(s).join(" ")} ${s.preview ?? ""} ${s.title ?? ""} ${s.cwd}`
              .toLowerCase()
              .includes(term)
          : true,
      )
      .slice()
      .sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt));
  }, [listed, search, topicTab, nameFor, pinnedSet]);

  const waitingCount = useMemo(() => listed.filter((s) => s.topicStatus === "waiting").length, [listed]);
  const activeCount = listed.length - waitingCount;

  /**
   * Flip a topic between active and waiting. Updates both lists locally right
   * away — the row can be live or archived, so it might live in either — and
   * asks the server, which is the same call whether or not an agent answers.
   */
  const toggleTopicStatus = useCallback(async (session: SessionSummary) => {
    const next: TopicStatus = session.topicStatus === "waiting" ? "active" : "waiting";
    const patch = (list: SessionSummary[]) =>
      list.map((s) => (s.id === session.id ? { ...s, topicStatus: next } : s));
    setSessions(patch);
    setHistory(patch);
    try {
      await setTopicStatus(session.id, next);
    } catch (err) {
      const revert = (list: SessionSummary[]) =>
        list.map((s) => (s.id === session.id ? { ...s, topicStatus: session.topicStatus } : s));
      setSessions(revert);
      setHistory(revert);
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Titles filter locally and instantly; content is a round trip, so it waits
  // for a pause in typing and drops any answer that a newer keystroke outran.
  useEffect(() => {
    const term = search.trim();
    if (term.length < 2) {
      setHits([]);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchConversations(term, controller.signal)
        .then(setHits)
        .catch(() => {
          /* aborted, or the server is down — the local filter still works */
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search]);

  const runSmartSearch = useCallback(async () => {
    const query = search.trim();
    if (query.length < 3) return;
    setSmart({ query });
    try {
      const found = await smartSearch(query);
      setSmart((prev) => (prev?.query === query ? { query, hits: found } : prev));
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      setSmart((prev) => (prev?.query === query ? { query, error } : prev));
    }
  }, [search]);

  // Results belong to the description that produced them; editing it puts
  // them away instead of leaving answers to a question no longer asked.
  useEffect(() => {
    setSmart((prev) => (prev && prev.query !== search.trim() ? undefined : prev));
  }, [search]);

  // A conversation already listed above doesn't need to appear twice.
  const contentOnly = useMemo(() => {
    const shown = new Set(visible.map((s) => s.id));
    return hits.filter((h) => !shown.has(h.sessionId));
  }, [hits, visible]);

  // Usage is written when a turn ends, so refetch on open and whenever the
  // agent goes back to idle — that is exactly when a new `result` landed.
  const busy = connection.session?.state === "running";
  useEffect(() => {
    if (!activeId) {
      setUsage(undefined);
      return;
    }
    if (busy) return;
    let alive = true;
    fetchUsage(activeId)
      .then((u) => alive && setUsage(u))
      .catch(() => alive && setUsage(undefined));
    // The window only grows when a turn lands, so this rides the same signal.
    fetchContext(activeId)
      .then((c) => alive && setContext(c))
      .catch(() => alive && setContext(null));
    return () => {
      alive = false;
    };
  }, [activeId, busy]);

  // Quota moves with every turn anywhere, so it refreshes on the same signal
  // rather than per conversation — plus whenever a window rolls over on the
  // clock, which happens with nobody taking a turn at all.
  const rereadLimits = useCallback(() => setLimitsNonce((n) => n + 1), []);
  useEffect(() => {
    if (busy) return;
    let alive = true;
    fetchLimits()
      .then((l) => alive && setLimits(l))
      .catch(() => alive && setLimits(undefined));
    return () => {
      alive = false;
    };
  }, [busy, activeId, limitsNonce]);

  // The socket announces board changes without a payload, so this is the one
  // place that reads what the board is. `busy` is the safety net: with no
  // conversation open there is no socket to announce anything, and a turn
  // ending is the moment a task most likely moved.
  useEffect(() => {
    let alive = true;
    fetchBoard()
      .then((next) => alive && setBoard(next))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [connection.boardNonce, busy]);

  // The board view has no conversation socket telling it what moved, so it
  // asks every few seconds — a local read, no model involved.
  useEffect(() => {
    if (view !== "board") return;
    const tick = () => {
      fetchBoard().then(setBoard).catch(() => undefined);
      refresh().catch(() => undefined);
    };
    tick();
    const timer = setInterval(tick, 10_000);
    return () => clearInterval(timer);
  }, [view, refresh]);

  const boardOn = features.on("quadro");
  const autonomosOn = features.on("autonomos");
  const reviews = useAutonomousPending(autonomosOn, () => setView("autonomos"));
  // Opening the tab is seeing it: the badge clears, the runs keep their count.
  useEffect(() => {
    if (view === "autonomos" && reviews.count > 0) void reviews.seen();
  }, [view, reviews.count, reviews.seen]);
  // A tab whose feature was switched off falls back to the conversations.
  useEffect(() => {
    if ((view === "board" && !boardOn) || (view === "autonomos" && !autonomosOn)) {
      setView("chats");
    }
  }, [view, boardOn, autonomosOn]);

  const live = connection.session ?? active;
  const running = !asleep && live?.state === "running";
  const drawerOpen = openKey !== undefined;
  const selectedTurn = turns.find((t) => t.key === openKey);

  return (
    <div className={view === "chats" ? "app" : "app board-view"}>
      <nav className="rail">
        <img className="rail-mark" src="/favicon.svg" alt="Agent Console" title="Agent Console" />
        {boardOn && (
          <button
            className={view === "board" ? "rail-btn active" : "rail-btn"}
            title="Quadro de tarefas"
            onClick={() => setView("board")}
          >
            <span className="rail-icon">▦</span>
            <span className="rail-label">Quadro</span>
          </button>
        )}
        <button
          className={view === "chats" ? "rail-btn active" : "rail-btn"}
          title="Conversas"
          onClick={() => setView("chats")}
        >
          <span className="rail-icon">💬</span>
          <span className="rail-label">Conversas</span>
        </button>
        {autonomosOn && (
          <button
            className={view === "autonomos" ? "rail-btn active" : "rail-btn"}
            title="Agentes que rodam sozinhos num horário"
            onClick={() => setView("autonomos")}
          >
            <span className="rail-icon">⏱</span>
            <span className="rail-label">Autônomos</span>
            {reviews.count > 0 && <span className="rail-badge">{reviews.count}</span>}
          </button>
        )}
        <span className="rail-spacer" />
        <button
          className={view === "settings" ? "rail-btn active" : "rail-btn"}
          title="Ajustes: ligar e desligar funcionalidades"
          onClick={() => setView("settings")}
        >
          <span className="rail-icon">⚙</span>
          <span className="rail-label">Ajustes</span>
        </button>
        <button className="rail-btn" title="Nova conversa" onClick={() => setComposing(true)}>
          <span className="rail-icon">＋</span>
          <span className="rail-label">Nova</span>
        </button>
      </nav>

      {view === "board" && (
        <main className="main board-main">
          {loadError && <p className="error-text">{loadError}</p>}
          <Kanban
            board={board}
            agents={agents}
            sessions={all}
            avatarNonce={avatarNonce}
            nameFor={nameFor}
            onChanged={setBoard}
            onError={setLoadError}
            onOpenChat={(id) => void openChat(id)}
          />
        </main>
      )}

      {view === "settings" && (
        <main className="main board-main">
          <Settings
            agents={agents}
            share={share}
            reloadShare={reloadShare}
            onAgentsChanged={() => void reloadAgents()}
            onOpenSession={(session) => void onCreated({ session, invite: [] })}
          />
        </main>
      )}

      {view === "autonomos" && (
        <main className="main board-main">
          <AutonomosView nameFor={nameFor} onOpenChat={(id) => void openChat(id)} />
        </main>
      )}

      {view === "chats" && (
      <>
      <aside className="sidebar">
        <header className="sidebar-head">
          <h1>Conversas</h1>
          <div className="sidebar-head-actions">
            <button
              className="icon"
              title="Recalcular o assunto de cada conversa"
              disabled={recomputingSubjects || all.length === 0}
              onClick={recomputeSubjects}
            >
              {recomputingSubjects ? "…" : "↻"}
            </button>
            <button className="icon" title="Nova conversa" onClick={() => setComposing(true)}>
              +
            </button>
          </div>
        </header>

        <div className="topic-tabs">
          <button
            className={topicTab === "active" ? "topic-tab active" : "topic-tab"}
            onClick={() => setTopicTab("active")}
          >
            Ativos{activeCount > 0 ? ` (${activeCount})` : ""}
          </button>
          <button
            className={topicTab === "waiting" ? "topic-tab active" : "topic-tab"}
            onClick={() => setTopicTab("waiting")}
          >
            Em espera{waitingCount > 0 ? ` (${waitingCount})` : ""}
          </button>
        </div>

        <div className="sidebar-search">
          <input
            value={search}
            placeholder="Buscar, ou descrever a conversa e dar Enter"
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && features.on("busca-inteligente")) {
                e.preventDefault();
                void runSmartSearch();
              }
            }}
          />
          {search.trim().length >= 3 && !smart && features.on("busca-inteligente") && (
            <p className="smart-hint muted">Enter: busca inteligente pelo assunto</p>
          )}
        </div>

        {smart && (
          <div className="hits smart">
            <p className="hits-head muted">Busca inteligente</p>
            {!smart.hits && !smart.error && <p className="smart-status muted">procurando pelo assunto…</p>}
            {smart.error && <p className="error-text">{smart.error}</p>}
            {smart.hits?.length === 0 && (
              <p className="smart-status muted">Nenhuma conversa parece com isso.</p>
            )}
            {smart.hits?.map((hit) => (
              <button
                key={hit.sessionId}
                className="hit"
                onClick={() => {
                  setActiveId(hit.sessionId);
                  setSearch("");
                }}
              >
                <span className="hit-top">
                  <strong>{hit.preview ?? hit.title ?? hit.sessionId.slice(0, 8)}</strong>
                  <span className="muted">{listTime(hit.createdAt)}</span>
                </span>
                <span className="smart-who muted">
                  {(hit.participants?.length ? hit.participants : [hit.agent]).map(nameFor).join(", ")}
                </span>
                <span className="hit-snippet">{hit.why}</span>
              </button>
            ))}
          </div>
        )}

        {limits && features.on("cota") && <Quota limits={limits} onExpired={rereadLimits} />}

        {loadError && <p className="error-text">{loadError}</p>}

        {pinnedVisible.length > 0 && (
          <>
            <p className="chat-section muted">Fixadas</p>
            <ChatList
              sessions={pinnedVisible}
              activeId={activeId}
              avatarNonce={avatarNonce}
              onSelect={setActiveId}
              onToggleStatus={toggleTopicStatus}
              pinned={pinnedSet}
              onTogglePin={pinning ? togglePin : undefined}
              displayName={nameFor}
              compact
            />
            {visible.length > 0 && <p className="chat-section muted">Demais</p>}
          </>
        )}

        {visible.length === 0 && contentOnly.length === 0 ? (
          pinnedVisible.length > 0 ? null :
          // The smart search above is answering this; "nothing matches" right
          // under it would read as its verdict.
          !smart && <p className="sidebar-empty muted">
            {all.length === 0
              ? "No conversations yet."
              : topicTab === "waiting"
                ? "Nada em espera."
                : "Nothing matches that search."}
          </p>
        ) : (
          <ChatList
            sessions={visible}
            activeId={activeId}
            avatarNonce={avatarNonce}
            onSelect={setActiveId}
            onToggleStatus={toggleTopicStatus}
            pinned={pinnedSet}
            onTogglePin={pinning ? togglePin : undefined}
            displayName={nameFor}
          />
        )}

        {/* Matches on what was said rather than on the title — the reason the
            transcripts went into a database in the first place. */}
        {contentOnly.length > 0 && (
          <div className="hits">
            <p className="hits-head muted">No conteúdo das conversas</p>
            {contentOnly.map((hit) => (
              <button
                key={hit.sessionId}
                className="hit"
                onClick={() => {
                  setActiveId(hit.sessionId);
                  setSearch("");
                }}
              >
                <span className="hit-top">
                  <strong>{hit.title ?? hit.sessionId.slice(0, 8)}</strong>
                  <span className="muted">
                    {hit.agent ? nameFor(hit.agent) : hit.agent} · {hit.hits} trecho
                    {hit.hits > 1 ? "s" : ""}
                  </span>
                </span>
                <span className="hit-snippet">{hit.snippet}</span>
              </button>
            ))}
          </div>
        )}
      </aside>

      <main className="main">
        {!activeId && (
          <div className="empty">
            Escolha uma conversa, abra uma nova com +, ou peça ajuda aos agentes a partir de uma
            tarefa no Quadro.
          </div>
        )}

        {activeId && live && (
          <>
            <header className="header">
              <div className="header-who">
                <SubjectTitle
                  key={live.id}
                  subject={live.preview ?? live.title ?? "Nova conversa"}
                  onRename={(subject) => void rename(live.id, subject)}
                />
                {((usage && usage.turns > 0) || context) && (
                  <div className="header-sub">
                    {usage && usage.turns > 0 && <UsageBar usage={usage} />}
                    {context && <ContextBar context={context} />}
                  </div>
                )}
              </div>
              <div className="header-right">
                {/* Lower effort means fewer, more consolidated tool calls —
                    and each tool call is a round trip carrying the whole
                    conversation, so this is the dial on cost per reply. */}
                <select
                  value={live.effort ?? "high"}
                  disabled={asleep}
                  title="Esforço por turno. Menor = menos idas ao modelo, respostas mais rápidas e baratas; maior = mais exploração."
                  onChange={(e) => connection.setEffort(e.target.value as EffortLevel)}
                >
                  {EFFORT_LEVELS.map((e) => (
                    <option key={e} value={e}>
                      Esforço: {EFFORT_LABELS[e]}
                    </option>
                  ))}
                </select>
                <select
                  value={live.permissionMode}
                  disabled={asleep}
                  title={PERMISSION_LABELS[live.permissionMode]?.hint}
                  onChange={(e) => connection.setPermissionMode(e.target.value as PermissionMode)}
                >
                  {PERMISSION_MODES.map((m) => (
                    <option key={m} value={m} title={PERMISSION_LABELS[m]?.hint}>
                      {PERMISSION_LABELS[m]?.label ?? m}
                    </option>
                  ))}
                </select>
                <InfoTip sections={[EFFORT_TIP, PERMISSION_TIP]} />
                {!asleep && (
                  <span className={`status ${!connection.connected ? "offline" : running ? "running" : "idle"}`}>
                    {connection.connected ? (running ? "Respondendo" : "Pronto") : "Desconectado"}
                  </span>
                )}
                <button
                  className="danger quiet"
                  title={
                    asleep
                      ? "Apagar esta conversa e tudo o que tem nela"
                      : "Encerrar os agentes. A conversa e o histórico ficam, e ela acorda na próxima mensagem"
                  }
                  onClick={() => closeRow(active ?? live)}
                >
                  {asleep ? "Apagar conversa" : "Encerrar"}
                </button>
              </div>
            </header>

            <Participants
              participants={participantsOf(live)}
              owner={live.agent}
              answering={live.lastSpeaker ?? live.agent}
              speaking={running ? (live.speaking ?? connection.streamingAgent) : undefined}
              agents={agents}
              nameFor={nameFor}
              avatarNonce={avatarNonce}
              onAvatarChanged={() => setAvatarNonce((n) => n + 1)}
              onError={setLoadError}
              onInvite={(slug) =>
                editDraft((prev) =>
                  prev.text.includes(`@${slug}`)
                    ? prev
                    : { ...prev, text: `@${slug} ${prev.text.replace(/^\s+/, "")}` },
                )
              }
            />

            <Chat
              // Remount per conversation: scroll position, and which replies are
              // folded, belong to the conversation you are reading — not to the
              // last one you had open.
              key={activeId}
              turns={turns}
              hasOlder={offset > 0}
              onLoadOlder={loadOlder}
              working={running}
              streamingText={connection.streamingText}
              activity={connection.activity}
              alert={connection.permissions.length > 0}
              openKey={openKey}
              onOpen={(key) => setOpenKey(key)}
              group
              owner={live.agent}
              speaking={live.speaking ?? connection.streamingAgent}
              nameFor={nameFor}
              avatarNonce={avatarNonce}
              onReply={(text) => void send(text, [])}
            />

            {activeId && features.on("pergunta-lateral") && (
              <Aside sessionId={activeId} agentName={nameFor(live.agent)} />
            )}

            {connection.errors.map((error, index) => (
              <p key={index} className="error-text">
                {error}
              </p>
            ))}

            {/* Just above the composer: a task an agent says is finished is a
                decision waiting on you, and it belongs where you are reading
                rather than in a corner of the sidebar. */}
            {board && (
              <PendingOk
                board={board}
                avatarNonce={avatarNonce}
                onChanged={setBoard}
                onError={setLoadError}
              />
            )}

            <Composer
              draft={drafts[activeId] ?? EMPTY_DRAFT}
              onEdit={editDraft}
              disabled={!asleep && !connection.connected}
              running={running}
              queued={live?.queuedTurns ?? 0}
              onSend={send}
              onInterrupt={connection.interrupt}
              onError={setLoadError}
              agents={agents}
              participants={participantsOf(live)}
              answering={live.lastSpeaker ?? live.agent}
              nameFor={nameFor}
              avatarNonce={avatarNonce}
            />
          </>
        )}
      </main>
      </>
      )}

      {view === "chats" && activeId && drawerOpen && (
        <Drawer
          turn={selectedTurn}
          permissions={connection.permissions}
          onRespond={connection.respondToPermission}
          onDelete={forgetTurn}
          onClose={() => setOpenKey(undefined)}
        />
      )}

      {composing && (
        <NewSession
          agents={agents.filter((a) => !hidden.includes(a.name))}
          onCreated={onCreated}
          onClose={() => setComposing(false)}
        />
      )}

      {view !== "settings" && (
        <ShareAsk
          share={share}
          reload={reloadShare}
          onReview={() => {
            setView("settings");
            setTimeout(() => document.getElementById("ajustes-github")?.scrollIntoView({ behavior: "smooth" }), 100);
          }}
        />
      )}

      {profile && !profile.onboarded && (
        <Onboarding
          profile={profile}
          agents={agents}
          onAgentsChanged={() => void reloadAgents()}
          onOpenSession={(session) => void onCreated({ session, invite: [] })}
        />
      )}
    </div>
  );
}

/**
 * The conversation's subject, as the header's title. Click to rename: the
 * label a side model wrote is a guess, and the person's own name for the
 * topic is the one the list should carry from then on.
 */
function SubjectTitle({ subject, onRename }: { subject: string; onRename: (subject: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(subject);
  useEffect(() => setValue(subject), [subject]);

  const commit = () => {
    setEditing(false);
    const next = value.trim();
    if (next && next !== subject) onRename(next);
    else setValue(subject);
  };

  return editing ? (
    <input
      className="subject-input"
      autoFocus
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") {
          setValue(subject);
          setEditing(false);
        }
      }}
    />
  ) : (
    <button className="subject" title="Renomear o assunto" onClick={() => setEditing(true)}>
      <strong>{subject}</strong>
      <span className="subject-edit">✎</span>
    </button>
  );
}

/**
 * Who is in the room, under the subject — the part of a group chat that tells
 * you it is one. Every participant as a chip, the one speaking marked, the one
 * your next untagged message goes to marked, and a way to call somebody new:
 * it writes their `@` into the box, so inviting costs nothing until you send.
 */
function Participants({
  participants,
  owner,
  answering,
  speaking,
  agents,
  nameFor,
  avatarNonce,
  onAvatarChanged,
  onError,
  onInvite,
}: {
  participants: string[];
  owner: string;
  answering: string;
  speaking?: string;
  agents: Agent[];
  nameFor: (slug: string) => string;
  avatarNonce: number;
  onAvatarChanged: () => void;
  onError: (message: string) => void;
  onInvite: (slug: string) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const outside = agents.filter((a) => !participants.includes(a.name) && (showAll || a.displayName));

  return (
    <div className="participants">
      {participants.map((slug) => (
        <span
          key={slug}
          className={["participant", slug === speaking && "speaking"].filter(Boolean).join(" ")}
          title={slug === owner ? "abriu a conversa" : undefined}
        >
          {/* Every face here is where its picture is edited. */}
          <AvatarEditor agent={slug} nonce={avatarNonce} size={22} onChanged={onAvatarChanged} onError={onError} />
          {nameFor(slug)}
          {slug === speaking ? (
            <span className="participant-tag live">falando</span>
          ) : (
            slug === answering && <span className="participant-tag">responde sem @</span>
          )}
        </span>
      ))}
      <span className="participants-add">
        <button className="participant add" onClick={() => setPicking((v) => !v)}>
          + agente
        </button>
        {picking && (
          <div className="mention-menu participants-menu">
            {outside.map((a) => (
              <button
                key={a.name}
                className="mention-option"
                onClick={() => {
                  onInvite(a.name);
                  setPicking(false);
                }}
              >
                <Avatar name={a.name} size={22} nonce={avatarNonce} />
                <span className="mention-name">{a.displayName ?? a.name}</span>
                <span className="mention-slug">@{a.name}</span>
              </button>
            ))}
            <button className="mention-option ghost" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "só personagens" : "mostrar todos os agentes"}
            </button>
          </div>
        )}
      </span>
    </div>
  );
}

/**
 * The box you type in. It holds no text of its own: the draft belongs to the
 * conversation above it, so switching chats swaps what is in the box instead of
 * carrying it along.
 */
function Composer({
  draft,
  onEdit,
  disabled,
  running,
  queued,
  onSend,
  onInterrupt,
  onError,
  agents,
  participants,
  answering,
  nameFor,
  avatarNonce,
}: {
  draft: Draft;
  onEdit: (update: (prev: Draft) => Draft) => void;
  disabled: boolean;
  running: boolean;
  /** Prompts sent while this one was running, waiting their turn. */
  queued: number;
  onSend: (text: string, attachments: Attachment[]) => void;
  onInterrupt: () => void;
  onError: (message: string) => void;
  /** Who can be called with `@`. */
  agents: Agent[];
  /** Who is already in the conversation — listed first when you type `@`. */
  participants: string[];
  /** Who a message without `@` goes to. */
  answering: string;
  nameFor: (slug: string) => string;
  avatarNonce: number;
}) {
  const { text, attachments } = draft;
  const box = useRef<HTMLTextAreaElement>(null);
  /** The `@name` being typed, while there is one. */
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [pick, setPick] = useState(0);

  /**
   * Who the `@` being typed could mean. People already in the conversation
   * first, then the named characters, then everything else — the stock agents
   * work too, but nobody should have to scroll past them to find Tony.
   */
  const options = useMemo(() => {
    if (!mention) return [];
    const query = fold(mention.query);
    const rank = (agent: Agent) =>
      (participants.includes(agent.name) ? 0 : agent.displayName ? 1 : 2) * 10 +
      (fold(agent.name).startsWith(query) || fold(agent.displayName ?? "").startsWith(query) ? 0 : 1);
    // Short queries match the start of a name only; "@t" meaning everyone with a
    // t somewhere in it is a list, not a suggestion. The stock agents stay out
    // until you type enough of one to mean it.
    const words = (agent: Agent) => [agent.name, ...(agent.displayName ?? "").split(/\s+/)].map(fold);
    const matches = (agent: Agent) =>
      !query
        ? true
        : words(agent).some((w) => w.startsWith(query)) ||
          (query.length >= 3 && fold(`${agent.name} ${agent.displayName ?? ""}`).includes(query));
    return agents
      .filter((agent) => matches(agent) && (agent.displayName || participants.includes(agent.name) || query.length >= 2))
      .sort((a, b) => rank(a) - rank(b) || (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name))
      .slice(0, 8);
  }, [agents, mention, participants]);

  const menuOpen = options.length > 0;

  /** Re-read the `@` under the caret after any edit or caret move. */
  const track = useCallback((el: HTMLTextAreaElement) => {
    const next = mentionAt(el.value, el.selectionStart ?? el.value.length);
    setMention((prev) =>
      prev?.start === next?.start && prev?.query === next?.query ? prev : next,
    );
    setPick(0);
  }, []);

  /** Swap the half-typed `@...` for the full name, and put the caret after it. */
  const choose = useCallback(
    (agent: Agent) => {
      const el = box.current;
      if (!mention || !el) return;
      const caret = el.selectionStart ?? text.length;
      const inserted = `@${agent.name} `;
      const next = text.slice(0, mention.start) + inserted + text.slice(caret);
      onEdit((prev) => ({ ...prev, text: next }));
      setMention(null);
      const at = mention.start + inserted.length;
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(at, at);
      });
    },
    [mention, text, onEdit],
  );
  // Dragging is about this box right now, not about the message being written,
  // so it is the one piece of state that stays here.
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const setText = useCallback(
    (next: string) => onEdit((prev) => ({ ...prev, text: next })),
    [onEdit],
  );

  const add = useCallback(
    async (picked: File[]) => {
      for (const file of picked) {
        try {
          // Images travel as bytes, text files as their content. Anything that
          // is neither is refused here rather than silently mangled.
          const attachment = file.type.startsWith("image/")
            ? await toAttachment(file)
            : looksTextual(file)
              ? await toTextAttachment(file)
              : (() => {
                  throw new Error(`${file.name || "esse arquivo"}: só imagem ou arquivo de texto`);
                })();
          // One file at a time, each on top of the last — hence the updater:
          // reading `draft` here would give every file in the batch the same
          // starting list, and only the last one would survive.
          onEdit((prev) =>
            prev.attachments.length >= MAX_ATTACHMENTS
              ? prev
              : { ...prev, attachments: [...prev.attachments, attachment] },
          );
        } catch (error) {
          onError(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [onEdit, onError],
  );

  const voiceMode = useVoiceMode();
  const [voice, setVoice] = useState<{ available: boolean; reason?: string }>();
  const voiceOn = useFeatures().on("voz");
  useEffect(() => {
    void voiceAvailable().then(setVoice);
  }, [voiceOn]);

  /** "arroba Tony" said out loud becomes `@tony`, the way it would have been typed. */
  const withMentions = useCallback(
    (said: string) =>
      said.replace(/\barroba\s+([\p{L}-]+)/giu, (whole, word: string) => {
        const w = word.toLowerCase();
        const agent = agents.find(
          (a) => a.name.toLowerCase() === w || (a.displayName ?? "").toLowerCase().split(/\s+/)[0] === w,
        );
        return agent ? `@${agent.name}` : whole;
      }),
    [agents],
  );

  /*
   * Conversa por voz. Each pause sends what was said; recordings that arrive
   * while one is still being transcribed go out together, as one message.
   */
  const [talk, setTalk] = useState<"off" | ListenState>("off");
  const [transcribing, setTranscribing] = useState(0);
  const listener = useRef<Listener | undefined>(undefined);
  const latest = useRef({ onSend, withMentions, onError });
  latest.current = { onSend, withMentions, onError };
  const waiting = useRef<Blob[]>([]);
  const draining = useRef(false);

  const drain = useCallback(async () => {
    if (draining.current) return;
    draining.current = true;
    try {
      while (waiting.current.length) {
        const batch = waiting.current.splice(0);
        setTranscribing(batch.length);
        const said: string[] = [];
        for (const wav of batch) {
          try {
            const text = (await transcribe(wav)).trim();
            if (!isPhantom(text)) said.push(text);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message !== "áudio vazio") latest.current.onError(message);
          }
        }
        if (said.length) latest.current.onSend(`🎙 ${latest.current.withMentions(said.join(" "))}`, []);
      }
    } finally {
      setTranscribing(0);
      draining.current = false;
    }
  }, []);

  const stopTalk = useCallback((send = false) => {
    listener.current?.stop(send);
    listener.current = undefined;
    setTalk("off");
  }, []);

  const startTalk = async () => {
    try {
      const l = new Listener({
        onSegment: (wav) => {
          waiting.current.push(wav);
          void drain();
        },
        onState: setTalk,
        isPlaying: () => typeof speechSynthesis !== "undefined" && speechSynthesis.speaking,
        onBargeIn: stopSpeaking,
      });
      await l.start();
      listener.current = l;
    } catch (error) {
      onError(`microfone: ${error instanceof Error ? error.message : String(error)}`);
      stopTalk();
    }
  };

  useEffect(() => stopTalk, [stopTalk]);
  useEffect(() => {
    if (!voiceOn || disabled) stopTalk();
  }, [voiceOn, disabled, stopTalk]);

  // The draft is cleared by whoever owns it, once the send is on its way.
  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    onSend(trimmed, attachments);
  };

  return (
    <div
      className={dragging ? "composer dragging" : "composer"}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void add(allFiles(e.dataTransfer.files));
      }}
    >
      {attachments.length > 0 && (
        <div className="attachments">
          {attachments.map((attachment) => (
            <div
              key={attachment.id}
              className={attachment.kind === "text" ? "attachment file" : "attachment"}
              title={attachment.name}
            >
              {attachment.kind === "image" ? (
                <img
                  src={imageSrc({
                    type: "base64",
                    media_type: attachment.mediaType,
                    data: attachment.data,
                  })}
                  alt=""
                />
              ) : (
                <span className="attachment-file">
                  <span className="attachment-icon">📄</span>
                  <span className="attachment-name">{attachment.name}</span>
                  <span className="attachment-size">{formatBytes(attachment.bytes)}</span>
                </span>
              )}
              <button
                className="attachment-drop"
                title="Remove"
                onClick={() =>
                  onEdit((prev) => ({
                    ...prev,
                    attachments: prev.attachments.filter((a) => a.id !== attachment.id),
                  }))
                }
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {menuOpen && (
        <div className="mention-menu" role="listbox">
          {options.map((agent, index) => (
            <button
              key={agent.name}
              role="option"
              aria-selected={index === pick}
              className={index === pick ? "mention-option picked" : "mention-option"}
              // Keep the caret in the box: a click that steals focus would lose
              // where the name is supposed to go.
              onMouseDown={(e) => {
                e.preventDefault();
                choose(agent);
              }}
              onMouseEnter={() => setPick(index)}
            >
              <Avatar name={agent.name} size={22} nonce={avatarNonce} />
              <span className="mention-name">{agent.displayName ?? agent.name}</span>
              <span className="mention-slug">@{agent.name}</span>
              {participants.includes(agent.name) && <span className="mention-tag">na conversa</span>}
            </button>
          ))}
        </div>
      )}

      <textarea
        ref={box}
        value={text}
        disabled={disabled}
        placeholder={
          running
            ? `Mensagem…  (entra na fila e roda assim que a atual terminar)`
            : `Mensagem para ${nameFor(answering)}…  (@ chama outro agente · Enter envia · Shift+Enter quebra linha)`
        }
        onChange={(e) => {
          setText(e.target.value);
          track(e.target);
        }}
        onSelect={(e) => track(e.currentTarget)}
        onBlur={() => setMention(null)}
        onPaste={(e) => {
          const files = allFiles(e.clipboardData.items);
          if (files.length === 0) return;
          e.preventDefault();
          void add(files);
        }}
        onKeyDown={(e) => {
          if (menuOpen) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const step = e.key === "ArrowDown" ? 1 : -1;
              setPick((p) => (p + step + options.length) % options.length);
              return;
            }
            if (e.key === "Enter" || e.key === "Tab") {
              e.preventDefault();
              choose(options[Math.min(pick, options.length - 1)]);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setMention(null);
              return;
            }
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
        }}
      />

      <div className="composer-actions">
        <button
          className="icon"
          title="Anexar imagem ou arquivo de texto"
          disabled={disabled || attachments.length >= MAX_ATTACHMENTS}
          onClick={() => picker.current?.click()}
        >
          📎
        </button>
        {voice?.available && (
          <>
            <button
              className={talk !== "off" ? "icon mic on" : "icon mic"}
              title={
                talk === "off"
                  ? "Ativar o microfone: fale e pare; o que você disse vai sozinho, sem Enter"
                  : "Desativar o microfone"
              }
              aria-pressed={talk !== "off"}
              disabled={disabled}
              onClick={() => (talk === "off" ? void startTalk() : stopTalk(true))}
            >
              {talk === "off" ? <MicOffIcon /> : <MicIcon />}
            </button>
            <button
              className={voiceMode ? "voice-mode on" : "voice-mode"}
              title={voiceMode ? "As respostas são lidas em voz alta enquanto chegam" : "As respostas ficam só na tela"}
              onClick={() => setVoiceMode(!voiceMode)}
            >
              {voiceMode ? "🔊 leitor de acessibilidade" : "💬 resposta em texto"}
            </button>
          </>
        )}
        {talk !== "off" && (
          <span className={`talk-state ${transcribing ? "transcrevendo" : talk}`} aria-live="polite">
            <span className="talk-dot" />
            {transcribing ? "entendendo…" : talk === "falando" ? "ouvindo você" : "pode falar"}
          </span>
        )}
        <span className="composer-spacer" />
        {queued > 0 && (
          <span className="composer-queue" title="Pedidos esperando o atual terminar, na ordem em que chegaram">
            {queued} na fila
          </span>
        )}
        {running && (
          <button className="danger" onClick={onInterrupt}>
            Interromper
          </button>
        )}
        <button
          className="primary"
          disabled={disabled || (!text.trim() && attachments.length === 0)}
          onClick={submit}
        >
          Enviar
        </button>
      </div>

      <input
        ref={picker}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,text/*,.md,.log,.sql,.json,.csv,.yaml,.yml,.ts,.tsx,.js,.py,.sh,.env,.txt"
        multiple
        hidden
        onChange={(e) => {
          void add(allFiles(e.target.files));
          e.target.value = "";
        }}
      />
    </div>
  );
}
