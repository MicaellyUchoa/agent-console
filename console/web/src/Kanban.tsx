import { useEffect, useMemo, useState } from "react";
import { actOnTask, addTask, kickoffTask, setTaskLane, setTaskRefs, updateTask } from "./api";
import { Avatar } from "./Avatar";
import { useFeatures } from "./features";
import type { Agent, Board, SessionSummary, Task, TaskLane } from "./types";

/**
 * The board as a kanban — the Multica idea: agents sit on the board next to
 * you, and a task is where you call them in.
 *
 * It is the same board the agents already read and report to, not a second
 * list: a card moved here is a task the manager sees moved, and a task an
 * agent reports finished lands in "Revisão" here. Columns are the statuses the
 * board already has; "Revisão" is the one the board reserves for your yes.
 *
 * "Pedir ajuda" is the reason it exists. Pick the agents, and a group
 * conversation opens on the task, already asked for a short first round —
 * what to understand, risks, first step — so digging into a task starts with
 * a few cheap turns instead of an agent charging off to execute.
 */

/** A board status, or one of the detailed kanban's sub-columns of "A fazer". */
type ColumnKey = "todo" | TaskLane | "active" | "reported" | "done";
type Column = { status: ColumnKey; title: string; hint?: string };

const COLUMNS: Column[] = [
  { status: "todo", title: "A fazer" },
  { status: "active", title: "Fazendo" },
  { status: "reported", title: "Revisão", hint: "um agente diz que terminou; quem confirma é você" },
  { status: "done", title: "Feito", hint: "desta semana" },
];

const DETAILED: Column[] = [
  COLUMNS[0],
  { status: "spike", title: "Spike", hint: "estudando antes de fazer" },
  COLUMNS[1],
  { status: "blocked", title: "Bloqueado", hint: "travado; o motivo vai na nota" },
  ...COLUMNS.slice(2),
];

const columnOf = (task: Task, detailed: boolean): ColumnKey =>
  detailed && task.status === "todo" && task.lane ? task.lane : (task.status as ColumnKey);

const asLines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

const shortLink = (link: string) => link.replace(/^https?:\/\/(www\.)?/, "").slice(0, 40);

/** A duration the way you'd say it out loud. */
function human(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, "0")}`;
}

function elapsed(task: Task, now: number): number {
  const running = task.startedAt ? (now - new Date(task.startedAt).getTime()) / 1000 : 0;
  return Math.max(0, Math.round(task.seconds + running));
}

function money(usd: number): string {
  return usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`;
}

/**
 * The calls that take a task from where it is to where it was dropped. The
 * board's own rules decide what each move means — a pause banks the clock, a
 * confirmation stops it — so a drag is never a raw status write.
 */
async function move(task: Task, to: ColumnKey): Promise<Board | undefined> {
  const closed = task.status === "done" || task.status === "dropped";
  // Spike and Blocked are the queue: the server pauses a running clock.
  if (to === "spike" || to === "blocked") {
    if (task.lane === to) return undefined;
    if (closed) await actOnTask(task.id, "reopen");
    return setTaskLane(task.id, to);
  }
  if (to === "todo" && task.status === "todo" && task.lane) return setTaskLane(task.id, null);
  if (task.status === to) return undefined;
  if (to === "todo") return actOnTask(task.id, task.status === "active" ? "pause" : "reopen");
  if (to === "done") return actOnTask(task.id, "confirm");
  if (closed) await actOnTask(task.id, "reopen");
  return actOnTask(task.id, to === "active" ? "start" : "report");
}

export function Kanban({
  board,
  agents,
  sessions,
  avatarNonce,
  nameFor,
  onChanged,
  onError,
  onOpenChat,
}: {
  board: Board | null;
  agents: Agent[];
  /** Every conversation the console knows, to name the ones linked to a card. */
  sessions: SessionSummary[];
  avatarNonce: number;
  nameFor: (slug: string) => string;
  onChanged: (board: Board) => void;
  onError: (message: string) => void;
  onOpenChat: (sessionId: string) => void;
}) {
  const [openId, setOpenId] = useState<number>();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [dragging, setDragging] = useState<number>();
  const [over, setOver] = useState<ColumnKey>();
  const [now, setNow] = useState(() => Date.now());
  const detailed = useFeatures().on("kanban-detalhado");
  const columns = detailed ? DETAILED : COLUMNS;

  const tasks = useMemo(() => (board?.tasks ?? []).filter((t) => t.status !== "dropped"), [board]);
  const open = tasks.find((t) => t.id === openId);
  const byId = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);

  // The clocks on cards in progress tick on screen, once a minute is plenty.
  const anyActive = tasks.some((t) => t.status === "active");
  useEffect(() => {
    if (!anyActive) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [anyActive]);

  /** A signature on the board ("Tony Stark") back to the agent it belongs to. */
  const slugFor = (who: string) =>
    agents.find(
      (a) => a.name.toLowerCase() === who.toLowerCase() || a.displayName?.toLowerCase() === who.toLowerCase(),
    )?.name ?? who;

  /** Everyone on a card: who claimed it, then whoever is in its conversations. */
  const faces = (task: Task): string[] => {
    const all: string[] = [];
    if (task.claimedBy) all.push(slugFor(task.claimedBy));
    for (const id of task.sessions ?? []) {
      const s = byId.get(id);
      for (const p of s?.participants?.length ? s.participants : s ? [s.agent] : []) all.push(p);
    }
    return [...new Set(all)];
  };

  const act = async (run: () => Promise<Board | undefined>) => {
    try {
      const next = await run();
      if (next) onChanged(next);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const create = async () => {
    const title = draft.trim();
    if (!title) return;
    setDraft("");
    setAdding(false);
    await act(() => addTask(title));
  };

  return (
    <div className="kanban-wrap">
      <header className="kanban-head">
        <div>
          <h2>Quadro</h2>
          <span className="muted">
            {board ? `${board.name} · ${board.done}/${board.total} feitas` : "nenhuma tarefa ainda"}
          </span>
        </div>
        <button className="primary" onClick={() => setAdding(true)}>
          + Nova tarefa
        </button>
      </header>

      <div className="kanban">
        {columns.map((column) => {
          const cards = tasks.filter((t) => columnOf(t, detailed) === column.status);
          return (
            <section
              key={column.status}
              className={over === column.status ? "kanban-col over" : "kanban-col"}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(column.status);
              }}
              onDragLeave={() => setOver((prev) => (prev === column.status ? undefined : prev))}
              onDrop={(e) => {
                e.preventDefault();
                setOver(undefined);
                const task = tasks.find((t) => t.id === dragging);
                setDragging(undefined);
                if (task) void act(() => move(task, column.status));
              }}
            >
              <header className="kanban-col-head" title={column.hint}>
                <span className={`kanban-dot ${column.status}`} />
                <strong>{column.title}</strong>
                <span className="muted">{cards.length}</span>
              </header>

              {column.status === "todo" && adding && (
                <div className="kanban-card adding">
                  <textarea
                    autoFocus
                    value={draft}
                    placeholder="O que precisa ser feito?"
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void create();
                      }
                      if (e.key === "Escape") setAdding(false);
                    }}
                  />
                  <div className="kanban-card-actions">
                    <button onClick={() => setAdding(false)}>Cancelar</button>
                    <button className="primary" disabled={!draft.trim()} onClick={() => void create()}>
                      Criar
                    </button>
                  </div>
                </div>
              )}

              {cards.map((task) => {
                const people = faces(task);
                const chats = task.sessions?.length ?? 0;
                const time = elapsed(task, now);
                return (
                  <article
                    key={task.id}
                    className={[
                      "kanban-card",
                      task.id === openId && "selected",
                      task.id === dragging && "dragging",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move";
                      setDragging(task.id);
                    }}
                    onDragEnd={() => setDragging(undefined)}
                    onClick={() => setOpenId(task.id)}
                  >
                    <span className="kanban-card-id muted">#{task.id}</span>
                    <strong className="kanban-card-title">{task.title}</strong>
                    {task.note && <p className="kanban-card-note">{task.note}</p>}
                    {detailed && (task.branches?.length || task.links?.length) ? (
                      <div className="kanban-card-refs">
                        {task.branches?.map((branch) => (
                          <span key={branch} className="kanban-ref branch" title={branch}>
                            ⑂ {branch}
                          </span>
                        ))}
                        {task.links?.map((link) =>
                          /^https?:\/\//.test(link) ? (
                            <a
                              key={link}
                              className="kanban-ref"
                              href={link}
                              target="_blank"
                              rel="noreferrer"
                              title={link}
                              onClick={(e) => e.stopPropagation()}
                            >
                              {shortLink(link)}
                            </a>
                          ) : (
                            <span key={link} className="kanban-ref" title={link}>
                              {link}
                            </span>
                          ),
                        )}
                      </div>
                    ) : null}
                    <footer className="kanban-card-foot">
                      <span className="faces">
                        {people.slice(0, 4).map((slug) => (
                          <span key={slug} title={nameFor(slug)}>
                            <Avatar name={slug} size={22} nonce={avatarNonce} />
                          </span>
                        ))}
                        {people.length > 4 && <span className="faces-more">+{people.length - 4}</span>}
                      </span>
                      <span className="kanban-card-meta">
                        {chats > 0 && (
                          <button
                            className="kanban-chat-link"
                            title="Abrir a conversa desta tarefa"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenChat(task.sessions![chats - 1]);
                            }}
                          >
                            💬 {chats > 1 ? chats : "abrir"}
                          </button>
                        )}
                        {task.costUsd != null && task.costUsd > 0 && (
                          <span title="custo das conversas desta tarefa (preço de tabela)">
                            {money(task.costUsd)}
                          </span>
                        )}
                        {time > 0 && <span>{human(time)}</span>}
                      </span>
                    </footer>
                  </article>
                );
              })}

              {cards.length === 0 && !(column.status === "todo" && adding) && (
                <p className="kanban-empty muted">
                  {column.status === "todo" ? "Nada na fila." : "Arraste um cartão para cá."}
                </p>
              )}
            </section>
          );
        })}
      </div>

      {open && (
        <TaskPanel
          key={open.id}
          task={open}
          columns={columns}
          column={columnOf(open, detailed)}
          detailed={detailed}
          agents={agents}
          linked={(open.sessions ?? []).map((id) => byId.get(id)).filter((s): s is SessionSummary => !!s)}
          avatarNonce={avatarNonce}
          nameFor={nameFor}
          onClose={() => setOpenId(undefined)}
          onChanged={onChanged}
          onError={onError}
          onOpenChat={onOpenChat}
          onMove={(to) => void act(() => move(open, to))}
          onDrop={() => {
            setOpenId(undefined);
            void act(() => actOnTask(open.id, "drop"));
          }}
        />
      )}
    </div>
  );
}

/**
 * One task, opened: its words, where it is, the conversations about it, and
 * the "pedir ajuda" that starts another.
 */
function TaskPanel({
  task,
  columns,
  column,
  detailed,
  agents,
  linked,
  avatarNonce,
  nameFor,
  onClose,
  onChanged,
  onError,
  onOpenChat,
  onMove,
  onDrop,
}: {
  task: Task;
  columns: Column[];
  column: ColumnKey;
  detailed: boolean;
  agents: Agent[];
  linked: SessionSummary[];
  avatarNonce: number;
  nameFor: (slug: string) => string;
  onClose: () => void;
  onChanged: (board: Board) => void;
  onError: (message: string) => void;
  onOpenChat: (sessionId: string) => void;
  onMove: (to: ColumnKey) => void;
  onDrop: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [note, setNote] = useState(task.note ?? "");
  const [branches, setBranches] = useState((task.branches ?? []).join("\n"));
  const [links, setLinks] = useState((task.links ?? []).join("\n"));
  const [picked, setPicked] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [cwd, setCwd] = useState("");
  const [starting, setStarting] = useState(false);

  // The named characters first: they are who a person picks from. The stock
  // agents are a click away behind "mostrar todos".
  const [showAll, setShowAll] = useState(false);
  const choices = agents.filter((a) => showAll || a.displayName);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const save = async () => {
    const patch: { title?: string; note?: string } = {};
    if (title.trim() && title.trim() !== task.title) patch.title = title.trim();
    if (note.trim() !== (task.note ?? "")) patch.note = note;
    if (Object.keys(patch).length === 0) return;
    try {
      onChanged(await updateTask(task.id, patch));
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const saveRefs = async () => {
    const next = { branches: asLines(branches), links: asLines(links) };
    const same = (a: string[], b?: string[]) => a.join("\n") === (b ?? []).join("\n");
    if (same(next.branches, task.branches) && same(next.links, task.links)) return;
    try {
      onChanged(await setTaskRefs(task.id, next));
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const kickoff = async () => {
    if (picked.length === 0) return;
    setStarting(true);
    try {
      await save();
      const session = await kickoffTask(task.id, {
        agents: picked,
        cwd: cwd.trim() || undefined,
        message: message.trim() || undefined,
      });
      onOpenChat(session.id);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  return (
    <aside className="task-panel">
      <header className="task-panel-head">
        <span className="muted">Tarefa #{task.id}</span>
        <button className="icon" title="Fechar" onClick={onClose}>
          ×
        </button>
      </header>

      <input
        className="task-panel-title"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={() => void save()}
      />
      <textarea
        className="task-panel-note"
        value={note}
        placeholder="Contexto, links, o que já se sabe… (vai junto quando você pedir ajuda)"
        onChange={(e) => setNote(e.target.value)}
        onBlur={() => void save()}
      />

      <div className="task-panel-status">
        {columns.map((c) => (
          <button
            key={c.status}
            className={column === c.status ? "status-chip active" : "status-chip"}
            onClick={() => onMove(c.status)}
          >
            <span className={`kanban-dot ${c.status}`} />
            {c.title}
          </button>
        ))}
      </div>

      {detailed && (
        <section className="task-panel-section task-panel-refs">
          <label>
            <h3>Branches</h3>
            <textarea
              rows={2}
              value={branches}
              placeholder="uma por linha"
              onChange={(e) => setBranches(e.target.value)}
              onBlur={() => void saveRefs()}
            />
          </label>
          <label>
            <h3>Links</h3>
            <textarea
              rows={2}
              value={links}
              placeholder="PR, ticket… um por linha"
              onChange={(e) => setLinks(e.target.value)}
              onBlur={() => void saveRefs()}
            />
          </label>
        </section>
      )}

      <section className="task-panel-section">
        <h3>Conversas desta tarefa</h3>
        {linked.length === 0 && <p className="muted">Nenhuma ainda.</p>}
        {linked.map((s) => {
          const people = s.participants?.length ? s.participants : [s.agent];
          return (
            <button key={s.id} className="linked-chat" onClick={() => onOpenChat(s.id)}>
              <span className="faces">
                {people.slice(0, 4).map((slug) => (
                  <Avatar key={slug} name={slug} size={20} nonce={avatarNonce} />
                ))}
              </span>
              <span className="linked-chat-body">
                <strong>{s.preview ?? s.title ?? "Conversa"}</strong>
                <span className="muted">{people.map(nameFor).join(", ")}</span>
              </span>
              {s.state === "running" && <span className="chat-dot" title="alguém está respondendo" />}
            </button>
          );
        })}
      </section>

      <section className="task-panel-section">
        <h3>Pedir ajuda</h3>
        <p className="muted task-panel-hint">
          Abre uma conversa em grupo sobre esta tarefa. Cada agente responde curto, um depois do
          outro, sem executar nada até você decidir o caminho.
        </p>
        <div className="agent-chips">
          {choices.map((a) => {
            const order = picked.indexOf(a.name);
            return (
              <button
                key={a.name}
                className={order >= 0 ? "agent-chip on" : "agent-chip"}
                title={a.description}
                onClick={() =>
                  setPicked((prev) =>
                    prev.includes(a.name) ? prev.filter((n) => n !== a.name) : [...prev, a.name],
                  )
                }
              >
                <Avatar name={a.name} size={20} nonce={avatarNonce} />
                {a.displayName ?? a.name}
                {order >= 0 && <span className="agent-chip-order">{order + 1}</span>}
              </button>
            );
          })}
          <button className="agent-chip ghost" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "só personagens" : "mostrar todos"}
          </button>
        </div>
        <textarea
          className="task-panel-message"
          value={message}
          placeholder="Algo a mais para eles saberem? (opcional)"
          onChange={(e) => setMessage(e.target.value)}
        />
        <input
          className="task-panel-cwd"
          value={cwd}
          placeholder="Pasta de trabalho (opcional, padrão: sua pasta pessoal)"
          onChange={(e) => setCwd(e.target.value)}
        />
        <button className="primary" disabled={picked.length === 0 || starting} onClick={() => void kickoff()}>
          {starting
            ? "Abrindo…"
            : picked.length === 0
              ? "Escolha os agentes"
              : `Abrir conversa com ${picked.map(nameFor).join(", ")}`}
        </button>
      </section>

      <footer className="task-panel-foot">
        <button className="danger" onClick={onDrop}>
          Descartar tarefa
        </button>
      </footer>
    </aside>
  );
}
