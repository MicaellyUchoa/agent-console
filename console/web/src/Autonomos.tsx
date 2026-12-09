import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchAutonomous,
  fetchPendingReviews,
  fetchRunTimeline,
  markReviewsSeen,
  runAutonomousNow,
  setAutonomousEnabled,
} from "./api";
import { Avatar } from "./Avatar";
import type { AutonomousEntry, AutonomousRun, TimelineItem } from "./types";

/**
 * Agents that run on their own, next to the board and the conversations.
 *
 * Configuration stays in `~/.agent-console/autonomos.json`; here you switch an
 * agent on or off, run it now, and open any past run as the conversation it was.
 */

const STATUS: Record<AutonomousRun["status"], string> = {
  rodando: "rodando",
  ok: "ok",
  erro: "erro",
  interrompida: "interrompida",
};

const DAY_NAMES = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

function when(iso: string | undefined): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function days(list: number[] | undefined): string {
  return (list?.length ? list : [1, 2, 3, 4, 5]).map((d) => DAY_NAMES[d]).join(", ");
}

function hour(iso: string | undefined): string {
  return iso ? new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : "";
}

type AgentStatus = { label: string; tone: "ativo" | "voce" | "erro" | "espera" | "off"; detail: string };

/** One glance per agent in the list: what it is doing, or what it needs from you. */
function agentStatus({ config, runs, next, waiting }: AutonomousEntry): AgentStatus {
  const last = runs[0];
  const toReview = runs.filter((r) => r.review && !r.seenAt).reduce((sum, r) => sum + (r.review ?? 0), 0);
  const lastLine = last ? `última ${when(last.startedAt)}` : "ainda não rodou";
  if (waiting) return { label: "esperando você", tone: "voce", detail: "aprovar uma ferramenta" };
  if (last?.status === "rodando") return { label: "trabalhando", tone: "ativo", detail: `desde ${hour(last.startedAt)}` };
  if (toReview > 0) return { label: `${toReview} para revisar`, tone: "voce", detail: lastLine };
  if (last && (last.status === "erro" || last.status === "interrompida")) {
    return { label: last.status, tone: "erro", detail: lastLine };
  }
  if (!config.enabled) return { label: "desligado", tone: "off", detail: lastLine };
  return { label: "em espera", tone: "espera", detail: next ? `próxima ${when(next)}` : lastLine };
}

const describe = (config: AutonomousEntry["config"]) => config.description?.trim() || config.prompt;

/** Polls while the run is going, once when it is over. */
function Timeline({
  run,
  nameFor,
  onOpenChat,
}: {
  run: AutonomousRun;
  nameFor: (slug: string) => string;
  onOpenChat: (id: string) => void;
}) {
  const [items, setItems] = useState<TimelineItem[]>();
  const running = run.status === "rodando";

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetchRunTimeline(run.id)
        .then((list) => alive && setItems(list))
        .catch(() => alive && setItems([]));
    void load();
    if (!running) return () => void (alive = false);
    const timer = setInterval(load, 5_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [run.id, running]);

  if (!items) return <p className="muted au-timeline-empty">Lendo…</p>;
  if (items.length === 0) return <p className="muted au-timeline-empty">Nenhuma ação ainda.</p>;
  return (
    <ol className="au-timeline">
      {items.map((item, index) => (
        <li key={index} className={`au-tl-${item.kind}`}>
          <button className="au-tl-item" title="Abrir a conversa" onClick={() => onOpenChat(run.sessionId!)}>
            <span className="au-tl-at muted">{hour(item.at)}</span>
            {item.who && <span className="au-tl-who">{nameFor(item.who)}</span>}
            <span className="au-tl-text">
              {item.kind === "aviso" ? "⚠ " : ""}
              {item.text}
              {item.count && item.count > 1 ? ` ×${item.count}` : ""}
            </span>
          </button>
        </li>
      ))}
      {running && <li className="au-tl-live muted">rodando…</li>}
    </ol>
  );
}

function AgentCard({
  entry,
  nameFor,
  onChanged,
  onOpenChat,
}: {
  entry: AutonomousEntry;
  nameFor: (slug: string) => string;
  onChanged: () => Promise<void>;
  onOpenChat: (id: string) => void;
}) {
  const { config, runs, next, waiting } = entry;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const running = runs[0]?.status === "rodando";
  /** The latest run opens on its own; older ones on click. */
  const [open, setOpen] = useState<Set<number>>(new Set());
  const isOpen = (run: AutonomousRun, index: number) => (index === 0) !== open.has(run.id);
  const toggle = (id: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`au-card${config.enabled ? "" : " au-off"}`}>
      <header className="au-card-head">
        <strong>{nameFor(config.agent)}</strong>
        <span className="muted">
          {(Array.isArray(config.at) ? config.at : [config.at]).join(" e ")} · {days(config.days)}
          {config.enabled ? (next ? ` · próxima ${when(next)}` : "") : " · desligado"}
        </span>
        <span className="au-actions">
          <label className="au-toggle" title="Liga ou desliga o agendamento">
            <input
              type="checkbox"
              checked={config.enabled}
              disabled={busy}
              onChange={(e) => void act(() => setAutonomousEnabled(config.agent, e.target.checked))}
            />
            agendado
          </label>
          <button disabled={busy || running} onClick={() => void act(() => runAutonomousNow(config.agent))}>
            {running ? "rodando…" : "Rodar agora"}
          </button>
        </span>
      </header>
      <p className="au-card-desc">{describe(config)}</p>
      {waiting && runs[0]?.sessionId && (
        <p className="au-waiting">
          Esperando você aprovar uma ferramenta.{" "}
          <button className="au-link" onClick={() => onOpenChat(runs[0].sessionId!)}>
            abrir a conversa
          </button>
        </p>
      )}
      {error && <p className="error-text">{error}</p>}
      {Object.keys(config.params ?? {}).length > 0 && (
        <p className="muted au-params">
          {Object.entries(config.params ?? {})
            .map(([k, v]) => `${k}: ${v || "(vazio)"}`)
            .join(" · ")}
        </p>
      )}
      {runs.length === 0 ? (
        <p className="muted">Ainda não rodou.</p>
      ) : (
        <ul className="au-runs">
          {runs.map((run, index) => (
            <li key={run.id}>
              <span className={`au-status au-${run.status}`}>{STATUS[run.status]}</span>
              <span className="muted">
                {when(run.startedAt)} · {run.trigger === "agenda" ? "agenda" : "manual"}
              </span>
              {run.sessionId && (
                <button className="au-link" onClick={() => onOpenChat(run.sessionId!)}>
                  conversa
                </button>
              )}
              {run.sessionId && (
                <button className="au-link" onClick={() => toggle(run.id)}>
                  {isOpen(run, index) ? "esconder passos" : "passos"}
                </button>
              )}
              {run.sessionId && isOpen(run, index) && (
                <Timeline run={run} nameFor={nameFor} onOpenChat={onOpenChat} />
              )}
              {run.review ? <span className="au-review">{run.review} para revisar</span> : null}
              {run.summary && <p className="au-summary">{run.summary}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const NOTIFIED_KEY = "console.autonomos.notified";

function notified(): Set<number> {
  try {
    return new Set(JSON.parse(localStorage.getItem(NOTIFIED_KEY) ?? "[]") as number[]);
  } catch {
    return new Set();
  }
}

/**
 * Runs that left something for you, polled for the whole app: the rail badge
 * and the system notice read the same answer. Each run notifies once per
 * browser, so a reload does not ring again for this morning's drafts.
 */
export function useAutonomousPending(enabled: boolean, onOpen: () => void) {
  const [pending, setPending] = useState<AutonomousRun[]>([]);
  const open = useRef(onOpen);
  open.current = onOpen;

  const reload = useCallback(async () => {
    const list = await fetchPendingReviews().catch(() => undefined);
    if (!list) return;
    setPending(list);
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const seen = notified();
    for (const run of list.filter((r) => !seen.has(r.id))) {
      const notice = new Notification("Agent Console", {
        body: `${run.agent}: ${run.review} para revisar`,
        tag: `autonomos-${run.id}`,
      });
      notice.onclick = () => {
        window.focus();
        open.current();
        notice.close();
      };
      seen.add(run.id);
    }
    try {
      localStorage.setItem(NOTIFIED_KEY, JSON.stringify([...seen].slice(-200)));
    } catch {
      /* a private window: it may ring again on reload */
    }
  }, []);

  useEffect(() => {
    if (!enabled) return setPending([]);
    void reload();
    const timer = setInterval(() => void reload(), 30_000);
    return () => clearInterval(timer);
  }, [enabled, reload]);

  const seen = useCallback(async () => {
    await markReviewsSeen().catch(() => undefined);
    setPending([]);
  }, []);

  return { count: pending.reduce((sum, r) => sum + (r.review ?? 0), 0), seen };
}

function NotificationSwitch() {
  const [permission, setPermission] = useState(() =>
    typeof Notification === "undefined" ? "unsupported" : Notification.permission,
  );
  if (permission === "granted" || permission === "unsupported") return null;
  if (permission === "denied") {
    return <span className="muted">notificações bloqueadas no navegador</span>;
  }
  return (
    <button onClick={() => void Notification.requestPermission().then(setPermission)}>Ativar notificações</button>
  );
}

export function AutonomosView({
  nameFor,
  onOpenChat,
}: {
  nameFor: (slug: string) => string;
  onOpenChat: (id: string) => void;
}) {
  const [entries, setEntries] = useState<AutonomousEntry[]>();
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const current = entries?.find((e) => e.config.agent === selected) ?? entries?.[0];

  const reload = useCallback(async () => {
    try {
      setEntries(await fetchAutonomous());
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void reload();
    const timer = setInterval(() => void reload(), 15_000);
    return () => clearInterval(timer);
  }, [reload]);

  return (
    <div className="sw-page au-page">
      <header className="sw-head">
        <h1>Autônomos</h1>
        <span className="muted">agentes que rodam sozinhos · configuração em ~/.agent-console/autonomos.json</span>
        <span className="sw-head-actions">
          <NotificationSwitch />
          <button className="icon" title="Atualizar" onClick={() => void reload()}>
            ↻
          </button>
        </span>
      </header>
      {error && <p className="error-text">{error}</p>}
      {entries?.length === 0 && (
        <p className="sw-off">
          Nenhum agente autônomo ainda. Declare um em <code>~/.agent-console/autonomos.json</code>.
        </p>
      )}
      {entries && entries.length > 0 && (
        <div className="au-layout">
          <ul className="au-agents">
            {entries.map((entry) => {
              const status = agentStatus(entry);
              return (
                <li key={entry.config.agent}>
                  <button
                    className={`au-agent${entry === current ? " au-agent-on" : ""}`}
                    onClick={() => setSelected(entry.config.agent)}
                  >
                    <Avatar name={entry.config.agent} size={28} />
                    <span className="au-agent-text">
                      <span className="au-agent-name">
                        <strong>{nameFor(entry.config.agent)}</strong>
                        <span className={`au-dot au-dot-${status.tone}`} title={status.label}>
                          {status.label}
                        </span>
                      </span>
                      <span className="au-agent-desc">{describe(entry.config)}</span>
                      <span className="muted">{status.detail}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {current && (
            <AgentCard
              key={current.config.agent}
              entry={current}
              nameFor={nameFor}
              onChanged={reload}
              onOpenChat={onOpenChat}
            />
          )}
        </div>
      )}
    </div>
  );
}
