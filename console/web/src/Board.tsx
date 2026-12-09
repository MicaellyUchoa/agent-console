import { useEffect, useMemo, useState } from "react";
import { actOnTask, fetchBoardHistory } from "./api";
import { Avatar } from "./Avatar";
import type { Board as BoardData, PastBoard, Task } from "./types";

/**
 * The task board, above the conversation list.
 *
 * It sits outside every conversation on purpose. The point of the board is the
 * question you ask while looking at something else — how much is left — and an
 * answer that only appears in the manager's chat would mean opening that chat to
 * get it. Collapsed it is one line and a bar; open, it is the list, with the
 * time each task took.
 *
 * The ✓ here is the shortest path to the only act the board reserves for a
 * person. An agent can say it finished (the task shows 🔔 and waits); nothing an
 * agent does closes a task.
 */

/** A duration the way you'd say it out loud. */
function human(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, "0")}`;
}

/** Banked time plus the run in progress, so the active task counts up live. */
function elapsed(task: Task, now: number): number {
  const running = task.startedAt ? (now - new Date(task.startedAt).getTime()) / 1000 : 0;
  return Math.max(0, Math.round(task.seconds + running));
}

const ICONS: Record<Task["status"], string> = {
  done: "✅",
  active: "⏳",
  reported: "🔔",
  todo: "·",
  dropped: "✕",
};

/**
 * Whose hands the task is in, if anyone said.
 *
 * A face rather than a name: you recognise it without reading, which is what a
 * bar you glance at is for. Nothing is drawn when nobody claimed it — a task
 * you are doing yourself has no agent on it, and drawing something would be
 * inventing an owner.
 */
function Who({ task, nonce }: { task: Task; nonce: number }) {
  const who = task.claimedBy;
  const handedOff = who && task.reportedBy && task.reportedBy.toLowerCase() !== who.toLowerCase();
  // The cell is always there, empty or not: it is a grid column, and a row that
  // skipped it would pull its title and its time out of line with the rest.
  return (
    <span
      className="task-who"
      title={
        !who ? undefined : handedOff ? `${who} pegou · ${task.reportedBy} reportou pronta` : who
      }
    >
      {who && <Avatar name={who} size={16} nonce={nonce} />}
    </span>
  );
}

function TaskRow({
  task,
  now,
  busy,
  avatarNonce,
  onAct,
}: {
  task: Task;
  now: number;
  busy: boolean;
  avatarNonce: number;
  onAct: (action: "confirm" | "start" | "reopen" | "drop") => void;
}) {
  const spent = elapsed(task, now);
  const closed = task.status === "done" || task.status === "dropped";

  // A task nobody ever started has no duration to show, and a dash says that
  // better than "0s" — which would read as measured and instant.
  const time =
    task.status === "done"
      ? task.seconds > 0
        ? human(task.seconds)
        : "—"
      : spent > 0
        ? human(spent)
        : "";

  return (
    <li className={`task ${task.status}`}>
      <span className="task-icon" title={task.status}>
        {ICONS[task.status]}
      </span>
      <Who task={task} nonce={avatarNonce} />
      <span className="task-title" title={task.note ?? task.title}>
        {task.title}
        {task.status === "reported" && task.reportedBy && (
          <span className="task-by"> · {task.reportedBy} reportou</span>
        )}
      </span>
      <span className={task.status === "active" ? "task-time live" : "task-time"}>{time}</span>
      <span className="task-actions">
        {!closed && task.status !== "active" && (
          <button disabled={busy} title="Começar — liga o cronômetro" onClick={() => onAct("start")}>
            ▶
          </button>
        )}
        {!closed && (
          <button
            className="ok"
            disabled={busy}
            title="Concluída — para o cronômetro e grava o tempo"
            onClick={() => onAct("confirm")}
          >
            ✓
          </button>
        )}
        {closed && (
          <button disabled={busy} title="Reabrir" onClick={() => onAct("reopen")}>
            ↺
          </button>
        )}
        {!closed && (
          <button
            disabled={busy}
            title="Não vai acontecer — sai da conta, continua na lista"
            onClick={() => onAct("drop")}
          >
            ✕
          </button>
        )}
      </span>
    </li>
  );
}

/**
 * What an agent says it finished, waiting on you — in the middle of the screen.
 *
 * The board already carried this, as one muted line in a collapsed bar at the
 * top of the sidebar. It was there and it was missed, which for a decision
 * someone is blocked on is the same as not being there: a task sat in
 * `reported` for five minutes while the conversation that produced it scrolled
 * on. Attention is in the thread, so the ask goes to the thread.
 *
 * Renders nothing when nothing is waiting, so it costs no space the rest of
 * the time.
 */
export function PendingOk({
  board,
  avatarNonce,
  onChanged,
  onError,
}: {
  board: BoardData;
  avatarNonce: number;
  onChanged: (board: BoardData) => void;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const waiting = board.tasks.filter((t) => t.status === "reported");
  if (waiting.length === 0) return null;

  const act = async (id: number, action: "confirm" | "reopen") => {
    setBusy(true);
    try {
      onChanged(await actOnTask(id, action));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pending">
      {waiting.map((task) => (
        <div key={task.id} className="pending-row">
          {task.reportedBy && <Avatar name={task.reportedBy} size={20} nonce={avatarNonce} />}
          <span className="pending-text">
            <strong>{task.reportedBy ?? "Um agente"}</strong> diz que terminou{" "}
            <span className="pending-task">{task.title}</span>
          </span>
          {/* The two answers, both yours. Neither is the default. */}
          <button className="primary" disabled={busy} onClick={() => void act(task.id, "confirm")}>
            Concluída
          </button>
          <button
            disabled={busy}
            title="Volta para a lista — não estava pronta"
            onClick={() => void act(task.id, "reopen")}
          >
            Ainda não
          </button>
        </div>
      ))}
    </div>
  );
}

/** A day, as a date rather than a timestamp — the clock time is not the point. */
function day(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso.slice(0, 10)
    : date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
}

/**
 * Lists already finished.
 *
 * Nothing is deleted when a new list is written — the previous one is closed
 * and kept — so this is a record that only grows. It is behind a click and
 * fetched on demand because the bar exists to answer "what is left today", and
 * the answer to that is never in here.
 */
function History({ avatarNonce }: { avatarNonce: number }) {
  const [open, setOpen] = useState(false);
  const [boards, setBoards] = useState<PastBoard[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open || boards) return;
    fetchBoardHistory()
      .then(setBoards)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [open, boards]);

  return (
    <div className="board-history">
      <button className="board-history-head" onClick={() => setOpen((v) => !v)}>
        {open ? "⌃" : "⌄"} listas anteriores
      </button>

      {open && error && <p className="error-text">{error}</p>}
      {open && !boards && !error && <p className="muted board-history-empty">carregando…</p>}
      {open && boards?.length === 0 && (
        <p className="muted board-history-empty">
          Nenhuma ainda — a lista de hoje continua aberta até uma nova ser escrita.
        </p>
      )}

      {open &&
        boards?.map((past, index) => {
          const done = past.tasks.filter((t) => t.status === "done");
          const counted = past.tasks.filter((t) => t.status !== "dropped");
          const spent = done.reduce((sum, t) => sum + t.seconds, 0);
          return (
            <div key={`${past.name}-${index}`} className="past">
              <p className="past-head">
                <span className="past-name">{past.name}</span>
                <span className="muted">
                  {day(past.closedAt)} · {done.length}/{counted.length}
                  {spent > 0 ? ` · ${human(spent)}` : ""}
                </span>
              </p>
              <ul className="task-list">
                {past.tasks.map((task) => (
                  <li key={task.id} className={`task ${task.status}`}>
                    <span className="task-icon">{ICONS[task.status]}</span>
                    <Who task={task} nonce={avatarNonce} />
                    <span className="task-title" title={task.title}>
                      {task.title}
                    </span>
                    <span className="task-time">
                      {task.status === "done" ? (task.seconds > 0 ? human(task.seconds) : "—") : ""}
                    </span>
                    {/* No buttons: a closed list is a record, not a workspace. */}
                    <span className="task-actions" />
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
    </div>
  );
}

export function Board({
  board,
  avatarNonce,
  open,
  onToggle,
}: {
  board: BoardData;
  /** Bumped when a picture is edited, to get past the browser's image cache. */
  avatarNonce: number;
  /** Whether the drawer with the list is showing. */
  open: boolean;
  onToggle: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const active = board.tasks.find((t) => t.status === "active");

  // Only ticks while something is running: durations are the whole feature, and
  // a clock that stopped at the last render would quietly lie about them.
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active?.id]);

  const pct = board.total > 0 ? (board.done / board.total) * 100 : 0;

  // Waiting on you is a state the sidebar should not be subtle about — the same
  // orange the console already uses for a bubble holding a permission.
  const className = ["board", open && "open", board.awaiting > 0 && "waiting"]
    .filter(Boolean)
    .join(" ");

  // The whole bar is the way in. It carries the glanceable state — how much is
  // left, what is running, what waits on you — and the list, which needs room
  // and buttons, moved to a drawer instead of unfolding the sidebar under it.
  return (
    <button className={className} onClick={onToggle} title="Abrir a lista de tarefas">
      <span className="board-head">
        <span className="board-name">📋 {board.name}</span>
        <span className="board-count">
          {board.done}/{board.total}
        </span>
        <span className="board-caret">{open ? "×" : "›"}</span>
      </span>

      <span className="board-bar" title={`${Math.round(pct)}% confirmado`}>
        <span className="board-fill" style={{ width: `${pct}%` }} />
      </span>

      {/* The two things worth saying without opening anything: what is running,
          and what is waiting on you. */}
      <span className="board-line muted">
        {active ? (
          <>
            {active.claimedBy && (
              <span className="board-who" title={`com ${active.claimedBy}`}>
                <Avatar name={active.claimedBy} size={14} nonce={avatarNonce} />
              </span>
            )}
            <span className="board-now">⏳ {active.title}</span>
            <span className="board-elapsed"> · {human(elapsed(active, now))}</span>
          </>
        ) : board.done === board.total && board.total > 0 ? (
          "lista concluída"
        ) : (
          `${board.total - board.done} restante${board.total - board.done === 1 ? "" : "s"}`
        )}
        {board.awaiting > 0 && (
          <span className="board-awaiting"> 🔔 {board.awaiting} aguardando seu ok</span>
        )}
      </span>
    </button>
  );
}

/**
 * The list itself, on the same plane as the activity drawer.
 *
 * It used to unfold inside the sidebar, which pushed the conversations down and
 * gave the rows no room for the buttons they need. A drawer gives both, and the
 * two drawers share one slot on the right — opening this closes that, which is
 * handled where both are owned.
 */
export function BoardDrawer({
  board,
  avatarNonce,
  onChanged,
  onError,
  onClose,
}: {
  board: BoardData;
  avatarNonce: number;
  onChanged: (board: BoardData) => void;
  onError: (message: string) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const active = board.tasks.find((t) => t.status === "active");

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active?.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Dropped tasks stay visible — the board should not pretend they were
  // finished, nor that they never existed — but they are out of the count, so
  // they sink to the bottom.
  const ordered = useMemo(
    () =>
      [...board.tasks].sort((a, b) => {
        const sunk = (t: Task) => (t.status === "dropped" ? 1 : 0);
        return sunk(a) - sunk(b) || a.rank - b.rank;
      }),
    [board.tasks],
  );

  const act = async (id: number, action: "confirm" | "start" | "reopen" | "drop") => {
    setBusy(true);
    try {
      onChanged(await actOnTask(id, action));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const left = board.total - board.done;

  return (
    <aside className="drawer">
      <header className="drawer-head">
        <strong>{board.name}</strong>
        <button className="icon" title="Fechar (Esc)" onClick={onClose}>
          ×
        </button>
      </header>

      <div className="drawer-body">
        <p className="board-summary">
          <strong>
            {board.done}/{board.total}
          </strong>{" "}
          confirmadas ·{" "}
          {left === 0 ? "lista concluída" : `${left} restante${left === 1 ? "" : "s"}`}
          {board.awaiting > 0 && (
            <span className="board-awaiting"> · 🔔 {board.awaiting} aguardando seu ok</span>
          )}
        </p>

        <ul className="task-list">
          {ordered.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              now={now}
              busy={busy}
              avatarNonce={avatarNonce}
              onAct={(action) => void act(task.id, action)}
            />
          ))}
        </ul>

        <History avatarNonce={avatarNonce} />
      </div>
    </aside>
  );
}
