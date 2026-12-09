import { EventEmitter } from "node:events";
import { openDb, usageFor } from "./db.js";

/**
 * The task board: one list, in priority order, shared by everyone.
 *
 * This is the piece of state in the console that belongs to no conversation.
 * `run` already reports progress, but inside a single reply — reopen the tab
 * tomorrow and the procedure is over. A board is the opposite: it spans agents,
 * conversations and restarts, so it lives in the database and nowhere else.
 *
 * Two rules shape everything here.
 *
 * **Only a human closes a task.** An agent that finishes work can `report` it,
 * which parks the task in `reported` — visibly waiting. `confirm` is the only
 * door to `done`, and it is reached from the console's own button or from the
 * manager acting on something the person said. So a wrong claim costs a glance,
 * never a task marked finished that isn't.
 *
 * **Several tasks can be in progress.** The board is also a kanban now, and
 * working on several subjects at once — each with its own agents in its own
 * conversation — is the point of it. Each task keeps its own clock, so "how
 * long did this take" still means start of work to your yes, per task.
 */

export type TaskStatus = "todo" | "active" | "reported" | "done" | "dropped";
/** Where a queued task sits on the detailed kanban: studying it, or stuck. */
export type TaskLane = "spike" | "blocked";
export const TASK_LANES: readonly TaskLane[] = ["spike", "blocked"];

export type Task = {
  id: number;
  title: string;
  note?: string;
  rank: number;
  status: TaskStatus;
  /** The agent working on it, as it signed itself. Absent when that is you. */
  claimedBy?: string;
  /** The agent that claimed it finished. A claim awaiting confirmation. */
  reportedBy?: string;
  reportedAt?: string;
  /** Set only while the task is active: the moment the running clock started. */
  startedAt?: string;
  doneAt?: string;
  /** Seconds banked so far, excluding the run in progress. */
  seconds: number;
  createdAt: string;
  /**
   * When anything last happened to this task — created, started, reported,
   * confirmed, revived, carried onto a new board. What "parada há 3 dias" is
   * measured from, and the reason it is not `createdAt`: a task carried forward
   * is inserted fresh, so `createdAt` would call a four-day-old task new.
   */
  movedAt: string;
  /** Only on a `todo` task. */
  lane?: TaskLane;
  branches?: string[];
  /** PR, ticket, anything. */
  links?: string[];
  /** Conversations opened for this task, oldest first. */
  sessions?: string[];
  /** What those conversations cost so far, at API list price. */
  costUsd?: number;
};

export type Board = {
  id: number;
  name: string;
  createdAt: string;
  tasks: Task[];
  /** Confirmed. */
  done: number;
  /** Everything that still counts — dropped tasks are not owed. */
  total: number;
  /** Reported by an agent, waiting for the person to say yes. */
  awaiting: number;
};

/**
 * Something changed. The console subscribes once and pushes it to every open
 * socket: the board is global, so a task confirmed while you are reading
 * another conversation still has to move the bar in front of you.
 */
export const boardEvents = new EventEmitter();

function changed(): void {
  boardEvents.emit("changed");
}

const now = () => new Date().toISOString();

/** A duration as a person says it, so the agent never does this arithmetic. */
export function human(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, "0")}`;
}

/** Seconds a task has taken, including the clock that is running right now. */
export function elapsed(task: Task): number {
  const running = task.startedAt ? (Date.now() - new Date(task.startedAt).getTime()) / 1000 : 0;
  return Math.max(0, Math.round(task.seconds + running));
}

type TaskRow = {
  id: number;
  title: string;
  note: string | null;
  rank: number;
  status: string;
  claimed_by: string | null;
  reported_by: string | null;
  reported_at: string | null;
  started_at: string | null;
  done_at: string | null;
  seconds: number;
  created_at: string;
  moved_at: string | null;
  lane: string | null;
  branches: string | null;
  links: string | null;
};

const lines = (text: string | null) => {
  const list = (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return list.length ? list : undefined;
};

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    title: row.title,
    note: row.note ?? undefined,
    rank: row.rank,
    status: row.status as TaskStatus,
    claimedBy: row.claimed_by ?? undefined,
    reportedBy: row.reported_by ?? undefined,
    reportedAt: row.reported_at ?? undefined,
    startedAt: row.started_at ?? undefined,
    doneAt: row.done_at ?? undefined,
    seconds: row.seconds,
    createdAt: row.created_at,
    // The migration backfills every existing row, so the fallback is for a row
    // written by an older build against a newer database — not a normal path.
    movedAt: row.moved_at ?? row.created_at,
    lane: row.status === "todo" && row.lane ? (row.lane as TaskLane) : undefined,
    branches: lines(row.branches),
    links: lines(row.links),
  };
}

// --- reading ------------------------------------------------------------

type BoardRow = { id: number; name: string; created_at: string; week: string | null };

function openRow(): BoardRow | undefined {
  return openDb()
    .prepare(
      "SELECT id, name, created_at, week FROM boards WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1",
    )
    .get() as BoardRow | undefined;
}

function tasksOf(boardId: number): Task[] {
  return (
    openDb()
      .prepare(
        `SELECT id, title, note, rank, status, claimed_by, reported_by, reported_at, started_at,
                done_at, seconds, created_at, moved_at, lane, branches, links
           FROM board_tasks WHERE board_id = ? ORDER BY rank`,
      )
      .all(boardId) as TaskRow[]
  ).map(toTask);
}

/** The list as it stands, or nothing at all when no board is open. */
export function currentBoard(): Board | undefined {
  // A leitura é onde a virada de semana acontece — ver `rollWeekIfNeeded`. Fica
  // aqui e no `requireOpen` porque são as duas portas por onde se pergunta "qual
  // é a lista aberta", e a resposta na segunda-feira é uma lista diferente.
  rollWeekIfNeeded();
  const row = openRow();
  if (!row) return undefined;

  const tasks = tasksOf(row.id);
  const linked = sessionsByTask(tasks.map((t) => t.id));
  for (const task of tasks) {
    const sessions = linked.get(task.id);
    if (!sessions?.length) continue;
    task.sessions = sessions;
    task.costUsd = sessions.reduce((sum, id) => sum + costOf(id), 0);
  }
  const counted = tasks.filter((t) => t.status !== "dropped");
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    tasks,
    done: counted.filter((t) => t.status === "done").length,
    total: counted.length,
    awaiting: tasks.filter((t) => t.status === "reported").length,
  };
}

/**
 * The open list in a few lines, to travel with each turn.
 *
 * An agent's picture of the board is a snapshot of whenever it last read one,
 * and the board moves underneath: tasks get added, reprioritised, started. A
 * task created after an agent's last look does not exist as far as that agent
 * is concerned — which is how work gets finished while the board still shows it
 * running, with nobody at fault. This is the cheapest fix for that: the current
 * state arrives with every prompt, so "did I just finish something on the
 * list?" is a question the agent can answer without being told to go and look.
 *
 * Only what is unfinished, and only when there is any — a board with nothing
 * open adds nothing to the turn.
 */
export function boardNote(limit = 8): string | undefined {
  const board = currentBoard();
  if (!board) return undefined;

  const open = board.tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
  if (open.length === 0) return undefined;

  const stuck = new Map(stalledTasks().map((t) => [t.id, t.days]));

  const lines = open.slice(0, limit).map((task) => {
    const mark =
      task.status === "active"
        ? "em andamento"
        : task.status === "reported"
          ? "aguardando o ok"
          : "na fila";
    const who = task.claimedBy ? `, com ${task.claimedBy}` : "";
    // Marked here rather than left for the agent to work out: he sees the list
    // on every turn, and "which of these has been sitting for days" is the one
    // question about it that he cannot answer from the titles.
    const days = stuck.get(task.id);
    const stalled = days === undefined ? "" : `, PARADA há ${days} dia(s)`;
    return `#${task.id} ${task.title} (${mark}${who}${stalled})`;
  });
  if (open.length > limit) lines.push(`…e mais ${open.length - limit}`);

  return (
    `${board.name} — ${board.done}/${board.total} confirmadas.\n` +
    `${lines.join("\n")}\n` +
    "Terminou uma destas? Chame `report_task` com o seu nome. Não conclua: quem confirma " +
    "é o usuário."
  );
}

/** Why a task counts as stalled — the same words the notice uses. */
export type StallKind = "travada em andamento" | "começada e largada" | "esperando seu ok";

export type StalledTask = Task & {
  /** Whole days since anything happened to it. */
  days: number;
  kind: StallKind;
};

/**
 * Tasks that were *taken up* and then stopped moving, oldest first.
 *
 * **Uma tarefa na fila não está parada — está na fila.** Item em backlog não se
 * move por semanas e isso é o funcionamento normal de um backlog, não um
 * problema; cobrá-lo todo dia é o jeito mais rápido de treinar alguém a ignorar
 * o aviso. O que merece um toque é trabalho que alguém *começou* e abandonou, e
 * trabalho que está esperando uma pessoa dizer sim.
 *
 * "Foi tomada" é decidido pelo **cronômetro**, não pelo status, e isso importa:
 * uma tarefa pausada no kanban volta para `todo` guardando os segundos dela (ver
 * `pauseTask`). Filtrar só por `status = 'active'` deixaria de fora exatamente o
 * caso que motiva o aviso: alguém trabalhou duas tardes numa coisa, pausou, e ela
 * nunca voltou. O tempo banked é a prova de que ela foi tomada; o status não é.
 *
 * Então contam três coisas, separadas porque são devidas por gente diferente:
 *
 *   - `travada em andamento` — ativa agora, com o cronômetro correndo
 *   - `começada e largada` — voltou para a fila com tempo no relógio
 *   - `esperando seu ok` — reportada, e o sim é seu
 *
 * E fica de fora o item **na fila que nunca foi tocado** (`todo` com zero
 * segundo): esse é backlog, e backlog não se move por semanas porque é o
 * funcionamento normal de um backlog. Cobrá-lo todo dia é o jeito mais rápido de
 * treinar alguém a ignorar o aviso.
 *
 * Isso é o que o servidor consegue julgar **sozinho**. Se um item da fila está de
 * fato sendo feito fora do quadro, quem sabe é o rastreador, e quem consegue ler
 * o rastreador é o gestor — daí a instrução dele de cruzar as que têm chave antes
 * de falar. Um filtro que depende de informação que o filtro não alcança é um
 * filtro que mente.
 *
 * Measured from `moved_at`, so repriorising a task does not reset it and
 * carrying it onto a new board does not either.
 */
export function stalledTasks(days = 3): StalledTask[] {
  const board = currentBoard();
  if (!board) return [];

  const cutoff = Date.now() - days * 86_400_000;
  const kindOf = (task: Task): StallKind | undefined => {
    if (task.status === "active") return "travada em andamento";
    if (task.status === "reported") return "esperando seu ok";
    // Fila com tempo no relógio: foi tomada e devolvida.
    if (task.status === "todo" && task.seconds > 0) return "começada e largada";
    return undefined;
  };

  return board.tasks
    .filter((t) => kindOf(t) !== undefined)
    .map((task) => ({ task, at: Date.parse(task.movedAt) }))
    // An unparseable date is not a stalled task, it is a broken row. Reporting
    // it as stalled would put a permanent entry in a notice nobody can clear.
    .filter(({ at }) => Number.isFinite(at) && at < cutoff)
    .map(({ task, at }) => ({
      ...task,
      days: Math.floor((Date.now() - at) / 86_400_000),
      kind: kindOf(task) ?? "travada em andamento",
    }))
    .sort((a, b) => b.days - a.days || a.rank - b.rank);
}

/** Boards already closed, newest first — what previous weeks actually cost. */
export function pastBoards(limit = 5): { name: string; closedAt: string; tasks: Task[] }[] {
  const rows = openDb()
    .prepare(
      "SELECT id, name, closed_at FROM boards WHERE closed_at IS NOT NULL ORDER BY id DESC LIMIT ?",
    )
    .all(limit) as { id: number; name: string; closed_at: string }[];
  return rows.map((row) => ({ name: row.name, closedAt: row.closed_at, tasks: tasksOf(row.id) }));
}

// --- writing ------------------------------------------------------------
//
// Nothing here is best-effort. Everywhere else in this server the database is a
// projection and a failed write costs a search result; here it is the only copy,
// so a failure has to reach whoever asked for it.

/** Thrown for anything the caller can fix by asking differently. */
export class BoardError extends Error {}

/**
 * A segunda-feira da semana de uma data, como `AAAA-MM-DD`.
 *
 * Local, e não UTC: a semana é a da pessoa, e numa máquina em -03 a virada em UTC
 * cairia às 21h de domingo — a lista trocaria enquanto ela ainda estava
 * trabalhando no domingo à noite.
 */
function weekOf(when: Date | string): string {
  const d = typeof when === "string" ? new Date(when) : when;
  // getDay() é 0=domingo; a semana aqui começa na segunda, então domingo é o
  // sexto dia depois dela, e não o primeiro antes.
  const monday = new Date(d);
  monday.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  monday.setHours(0, 0, 0, 0);
  return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, "0")}-${String(monday.getDate()).padStart(2, "0")}`;
}

const weekName = (monday: string) => {
  const [y, m, d] = monday.split("-");
  return `Semana de ${d}/${m}${new Date().getFullYear() !== Number(y) ? `/${y}` : ""}`;
};

/**
 * Virou a semana: o que ficou pronto sai de vista, o que não ficou atravessa.
 *
 * A lista visível é a da semana. Tarefa concluída na semana passada respondeu a
 * sua pergunta e agora só ocupa espaço acima do que falta — mas ela **não é
 * apagada**: fica no quadro que foi fechado, que é o registro de quanto aquela
 * semana custou, com os tempos. O que não foi feito continua devido, então
 * continua na frente.
 *
 * As tarefas que atravessam são **movidas**, não copiadas. Uma cópia daria linhas
 * novas — id diferente, cronômetro zerado, idade zerada — e o `#12` que o agente
 * acabou de ler viraria outro item na segunda-feira. Movendo, a tarefa é a mesma:
 * mesmo id, mesmo `seconds`, mesmo `created_at`, mesmo `moved_at`. É por isso que
 * "parada há 6 dias" sobrevive à virada, que era o furo que o `moved_at` existe
 * para tapar.
 *
 * Preguiçoso de propósito: roda na primeira vez que alguém olha o quadro na
 * semana nova, e não num tique. Assim não há relógio para desalinhar, a máquina
 * pode ter passado o fim de semana desligada, e três semanas sem abrir o console
 * viram uma virada e não três.
 */
function rollWeekIfNeeded(): void {
  const row = openRow();
  if (!row) return;
  const week = weekOf(new Date());
  // `week` é a resposta autoritativa; a data de criação é a reserva para um
  // quadro escrito antes de a coluna existir.
  if ((row.week ?? weekOf(row.created_at)) === week) return;

  const db = openDb();
  const tasks = tasksOf(row.id);
  const carry = tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
  const at = now();

  // Nada fica para trás — nem tarefa concluída, nem quadro vazio? Então não há
  // arquivo a fazer: a mesma lista simplesmente passa a ser a da semana nova.
  // Fechá-la e abrir outra deixaria no histórico uma casca com zero tarefas,
  // que é ruído se apresentando como registro.
  if (carry.length === tasks.length) {
    db.prepare("UPDATE boards SET week = ?, name = ? WHERE id = ?").run(week, weekName(week), row.id);
    console.log(
      `[board] semana virada: nada concluído na anterior, ` +
        `"${row.name}" passa a ser "${weekName(week)}" com ${carry.length} item(ns)`,
    );
    changed();
    return;
  }

  db.exec("BEGIN");
  try {
    db.prepare("UPDATE boards SET closed_at = ? WHERE id = ?").run(at, row.id);
    db.prepare("INSERT INTO boards (name, created_at, week) VALUES (?, ?, ?)").run(
      weekName(week),
      at,
      week,
    );
    const next = Number(
      (db.prepare("SELECT id FROM boards WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1").get() as {
        id: number;
      }).id,
    );
    const move = db.prepare("UPDATE board_tasks SET board_id = ? WHERE id = ?");
    for (const task of carry) move.run(next, task.id);
    db.exec("COMMIT");
    // Fora da transação: renumera 1..n na nova lista, mantendo a ordem que a
    // prioridade já tinha. Um `rank` herdado com buracos ainda ordena certo, mas
    // deixa de ser a posição, e é a posição que a barra mostra.
    renumber(next, carry.map((t) => t.id));
  } catch (error) {
    db.exec("ROLLBACK");
    console.error(`[board] virada de semana falhou: ${error instanceof Error ? error.message : error}`);
    return;
  }

  console.log(
    `[board] semana virada: "${row.name}" fechado com ${tasks.length - carry.length} concluída(s), ` +
      `${carry.length} atravessou(aram) para "${weekName(week)}"`,
  );
  changed();
}

function requireOpen(): BoardRow {
  rollWeekIfNeeded();
  const row = openRow();
  if (!row) throw new BoardError("Não existe lista aberta. Crie uma com `write_board`.");
  return row;
}

function taskOf(boardId: number, id: number): Task {
  const row = openDb()
    .prepare(
      `SELECT id, title, note, rank, status, claimed_by, reported_by, reported_at, started_at,
              done_at, seconds, created_at, moved_at, lane, branches, links
         FROM board_tasks WHERE board_id = ? AND id = ?`,
    )
    .get(boardId, id) as TaskRow | undefined;
  if (!row) throw new BoardError(`Tarefa ${id} não está na lista aberta.`);
  return toTask(row);
}

/** Renumber 1..n in the order given, so `rank` is always the position. */
function renumber(boardId: number, ids: number[]): void {
  const db = openDb();
  const set = db.prepare("UPDATE board_tasks SET rank = ? WHERE board_id = ? AND id = ?");
  ids.forEach((id, index) => set.run(index + 1, boardId, id));
}

/**
 * Back to the queue, keeping the time it earned. `seconds` is accumulated
 * rather than derived for exactly this: a task paused and resumed later has
 * two runs and one total.
 */
export function pauseTask(id: number): Board {
  const board = requireOpen();
  const task = taskOf(board.id, id);
  openDb()
    .prepare(
      `UPDATE board_tasks SET status = 'todo', started_at = NULL, done_at = NULL, seconds = ?, moved_at = ?,
              lane = NULL WHERE id = ?`,
    )
    .run(elapsed(task), now(), id);
  changed();
  return currentBoard()!;
}

/** Fix a task's wording. Absent fields stay as they are; an empty note clears it. */
export function updateTask(id: number, patch: { title?: string; note?: string }): Board {
  const board = requireOpen();
  taskOf(board.id, id);
  const title = patch.title?.trim();
  if (patch.title !== undefined && !title) throw new BoardError("A tarefa precisa de um título.");
  openDb()
    .prepare(
      `UPDATE board_tasks SET title = COALESCE(?, title),
              note = CASE WHEN ? THEN ? ELSE note END
        WHERE id = ?`,
    )
    .run(title ?? null, patch.note !== undefined ? 1 : 0, patch.note?.trim() || null, id);
  changed();
  return currentBoard()!;
}

/**
 * Add a task from the kanban, opening this week's list first if there is none.
 * An agent writing the board is told to create one; a person clicking "+" in
 * a column should simply get a card.
 */
export function addFromBoard(task: NewTask): Board {
  if (!openRow()) return writeBoard(weekName(weekOf(new Date())), [task]);
  return addTasks([task]);
}

/** Remember that a conversation was opened for a task. */
export function linkSession(taskId: number, sessionId: string): void {
  openDb()
    .prepare("INSERT OR IGNORE INTO task_sessions (task_id, session_id, created_at) VALUES (?, ?, ?)")
    .run(taskId, sessionId, now());
  changed();
}

function sessionsByTask(ids: number[]): Map<number, string[]> {
  const out = new Map<number, string[]>();
  if (ids.length === 0) return out;
  const rows = openDb()
    .prepare(
      `SELECT task_id AS task, session_id AS session FROM task_sessions
        WHERE task_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at`,
    )
    .all(...ids) as { task: number; session: string }[];
  for (const row of rows) out.set(row.task, [...(out.get(row.task) ?? []), row.session]);
  return out;
}

function costOf(sessionId: string): number {
  try {
    return usageFor(sessionId).costUsd;
  } catch {
    return 0; // a conversation deleted from disk still linked here costs nothing now
  }
}

export type NewTask = { title: string; note?: string };

/**
 * Put a list on the board, in priority order.
 *
 * The previous board is closed, not deleted — its durations are the only record
 * of how long that work took. A board with unfinished tasks refuses to be
 * replaced unless `replace` says so out loud, because "here's my new list" is
 * one sentence away from erasing a week of work in progress.
 */
export function writeBoard(name: string, tasks: NewTask[], replace = false): Board {
  const db = openDb();
  const existing = openRow();

  if (existing && !replace) {
    const pending = tasksOf(existing.id).filter(
      (t) => t.status !== "done" && t.status !== "dropped",
    ).length;
    if (pending > 0) {
      throw new BoardError(
        `"${existing.name}" ainda tem ${pending} tarefa(s) em aberto. Para substituir mesmo assim, ` +
          "chame de novo com replace: true — ou use `add_tasks` para acrescentar a essa lista.",
      );
    }
  }

  const at = now();
  if (existing) db.prepare("UPDATE boards SET closed_at = ? WHERE id = ?").run(at, existing.id);

  db.prepare("INSERT INTO boards (name, created_at, week) VALUES (?, ?, ?)").run(
    name,
    at,
    weekOf(new Date()),
  );
  const boardId = Number(
    (db.prepare("SELECT id FROM boards WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1").get() as {
      id: number;
    }).id,
  );

  // What the board being closed still owed, by title. A task retyped onto the
  // new list is the same piece of work, and the age it already carries is the
  // whole point of tracking staleness — so it comes across. Title is the only
  // key there is (the tool takes a title and a note, not an id), which is also
  // the key a person uses when they copy a line over.
  const carried = new Map<string, string>();
  if (existing) {
    for (const task of tasksOf(existing.id)) {
      if (task.status === "done" || task.status === "dropped") continue;
      carried.set(task.title.trim().toLowerCase(), task.movedAt);
    }
  }

  const insert = db.prepare(
    `INSERT INTO board_tasks (board_id, title, note, rank, status, seconds, created_at, moved_at)
     VALUES (?, ?, ?, ?, 'todo', 0, ?, ?)`,
  );
  tasks.forEach((task, index) => {
    const inherited = carried.get(task.title.trim().toLowerCase());
    insert.run(boardId, task.title, task.note ?? null, index + 1, at, inherited ?? at);
  });

  changed();
  return currentBoard()!;
}

/** Add to the open list. `at` is a 1-based position; the end by default. */
export function addTasks(tasks: NewTask[], at?: number): Board {
  const board = requireOpen();
  const db = openDb();
  const stamp = now();

  const existing = tasksOf(board.id).map((t) => t.id);
  const insert = db.prepare(
    `INSERT INTO board_tasks (board_id, title, note, rank, status, seconds, created_at, moved_at)
     VALUES (?, ?, ?, 0, 'todo', 0, ?, ?)`,
  );

  const added: number[] = [];
  for (const task of tasks) {
    insert.run(board.id, task.title, task.note ?? null, stamp, stamp);
    added.push(
      Number(
        (db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id,
      ),
    );
  }

  const position = at === undefined ? existing.length : Math.max(0, Math.min(existing.length, at - 1));
  renumber(board.id, [...existing.slice(0, position), ...added, ...existing.slice(position)]);

  changed();
  return currentBoard()!;
}

/**
 * Repriorise. Ids left out keep their relative order below the ones listed, so
 * "these three first" is a complete instruction and does not require restating
 * the whole list.
 */
export function reorder(ids: number[]): Board {
  const board = requireOpen();
  const all = tasksOf(board.id).map((t) => t.id);

  const unknown = ids.filter((id) => !all.includes(id));
  if (unknown.length) throw new BoardError(`Não está na lista: ${unknown.join(", ")}.`);

  renumber(board.id, [...ids, ...all.filter((id) => !ids.includes(id))]);
  changed();
  return currentBoard()!;
}

/**
 * Make this the task in progress. Starts its clock, pauses any other.
 *
 * `by` is the agent picking it up, and it is what puts a face on the row while
 * the work is happening — the board's other name field, `reported_by`, only
 * arrives once the work is over, which is the moment you no longer need to ask
 * who is on it. Omitted means you: a task you are doing yourself carries no
 * face, and inventing one would be worse than leaving it blank.
 */
export function startTask(id: number, by?: string): Board {
  const board = requireOpen();
  const task = taskOf(board.id, id);
  if (task.status === "done") throw new BoardError(`Tarefa ${id} já está concluída.`);
  if (task.status === "dropped") throw new BoardError(`Tarefa ${id} foi descartada.`);

  // Already active: leave the running clock alone rather than restarting it.
  if (task.status !== "active") {
    openDb()
      .prepare("UPDATE board_tasks SET status = 'active', started_at = ?, moved_at = ?, lane = NULL WHERE id = ?")
      .run(now(), now(), id);
  }
  // Only when told. A start with no name does not erase who was on it — that is
  // what handing a task back and picking it up again would look like.
  if (by) {
    openDb().prepare("UPDATE board_tasks SET claimed_by = ? WHERE id = ?").run(by, id);
  }

  changed();
  return currentBoard()!;
}

/**
 * An agent's claim that the work is finished. Not a conclusion: the task waits
 * here, visibly, until a person confirms. The clock keeps running — the number
 * being measured is start of work to your yes, and the wait for that yes is
 * part of it.
 */
export function reportTask(id: number, by: string, note?: string): Board {
  const board = requireOpen();
  const task = taskOf(board.id, id);
  if (task.status === "done") throw new BoardError(`Tarefa ${id} já foi confirmada.`);
  if (task.status === "dropped") throw new BoardError(`Tarefa ${id} foi descartada.`);

  // An agent that finished it was evidently on it — but only fills the blank,
  // never overwrites: a task claimed by one agent and reported by another is
  // exactly the handover you would want to see, not a record to tidy away.
  openDb()
    .prepare(
      `UPDATE board_tasks
          SET status = 'reported', reported_by = ?, reported_at = ?, moved_at = ?, lane = NULL,
              note = COALESCE(?, note), claimed_by = COALESCE(claimed_by, ?)
        WHERE id = ?`,
    )
    .run(by, now(), now(), note ?? null, by, id);

  changed();
  return currentBoard()!;
}

/**
 * The human yes. Stops the clock and banks the total.
 *
 * A task confirmed without ever being started has nothing to report and keeps
 * `seconds` at zero — untimed, which the console shows as a dash. Refusing it
 * would only mean arguing with someone who already did the work.
 */
export function confirmTask(id: number): Board {
  const board = requireOpen();
  const task = taskOf(board.id, id);
  if (task.status === "done") return currentBoard()!;

  openDb()
    .prepare(
      `UPDATE board_tasks SET status = 'done', started_at = NULL, done_at = ?, moved_at = ?,
              seconds = ?, lane = NULL WHERE id = ?`,
    )
    .run(now(), now(), elapsed(task), id);

  changed();
  return currentBoard()!;
}

/** Undo a confirmation, or revive a dropped task. Keeps the time it banked. */
export function reopenTask(id: number): Board {
  const board = requireOpen();
  taskOf(board.id, id);
  openDb()
    .prepare(
      `UPDATE board_tasks SET status = 'todo', done_at = NULL, started_at = NULL, moved_at = ?,
              lane = NULL WHERE id = ?`,
    )
    .run(now(), id);
  changed();
  return currentBoard()!;
}

/** Not going to happen. Stays on the board, out of the count. */
export function dropTask(id: number): Board {
  const board = requireOpen();
  const task = taskOf(board.id, id);
  openDb()
    .prepare(
      `UPDATE board_tasks SET status = 'dropped', started_at = NULL, moved_at = ?, seconds = ?,
              lane = NULL WHERE id = ?`,
    )
    .run(now(), elapsed(task), id);
  changed();
  return currentBoard()!;
}

/**
 * Spike or Blocked on the detailed kanban, or back to plain "A fazer" (`null`).
 * Both are the queue, so a running or reported task is paused, keeping its time.
 * A closed task has to be reopened first: nothing here leads to or from `done`.
 */
export function setTaskLane(id: number, lane: TaskLane | null): Board {
  const board = requireOpen();
  const task = taskOf(board.id, id);
  if (lane !== null && !TASK_LANES.includes(lane)) {
    throw new BoardError(`Coluna desconhecida: ${lane}. Use ${TASK_LANES.join(", ")} ou todo.`);
  }
  if (task.status === "done" || task.status === "dropped") {
    throw new BoardError(`Tarefa ${id} está fechada. Reabra antes de mudar a coluna.`);
  }
  if (task.status === "todo" && (task.lane ?? null) === lane) return currentBoard()!;
  openDb()
    .prepare(
      `UPDATE board_tasks SET status = 'todo', started_at = NULL, seconds = ?, moved_at = ?, lane = ?
        WHERE id = ?`,
    )
    .run(elapsed(task), now(), lane, id);
  changed();
  return currentBoard()!;
}

/** Branches and links on a card. A list passed replaces the current one. */
export function setTaskRefs(id: number, refs: { branches?: string[]; links?: string[] }): Board {
  const board = requireOpen();
  taskOf(board.id, id);
  const joined = (list: string[]) => list.map((l) => l.trim()).filter(Boolean).join("\n") || null;
  const db = openDb();
  if (refs.branches) db.prepare("UPDATE board_tasks SET branches = ? WHERE id = ?").run(joined(refs.branches), id);
  if (refs.links) db.prepare("UPDATE board_tasks SET links = ? WHERE id = ?").run(joined(refs.links), id);
  changed();
  return currentBoard()!;
}
