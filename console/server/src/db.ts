import { DatabaseSync } from "node:sqlite";
import { DB_PATH } from "./paths.js";

/**
 * The same conversations the JSONL holds, in a shape you can query.
 *
 * The transcript files stay the source of truth while this proves itself — the
 * store writes both. What the database adds is what a flat file cannot give:
 * the text of a conversation without its tool traffic (2% of the bytes and
 * ~10x cheaper to resume from), deletion by stable id instead of by line
 * position, and search across every session.
 */
export { DB_PATH } from "./paths.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id             TEXT PRIMARY KEY,
  agent          TEXT NOT NULL,
  cwd            TEXT,
  model          TEXT,
  sdk_session_id TEXT,
  title          TEXT,
  preview        TEXT,
  created_at     TEXT,
  saved_at       TEXT
);

-- One short card per conversation, written by a cheap model: what it was
-- about, what was decided, the names worth searching by. What the smart search
-- reads instead of whole transcripts. \`messages\` is how long the conversation
-- was when the card was written, which is how a stale card is noticed.
CREATE TABLE IF NOT EXISTS cards (
  session_id TEXT PRIMARY KEY,
  text       TEXT NOT NULL,
  messages   INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

-- Which conversations were opened for which board task: the kanban's
-- "pedir ajuda" link, and how a card knows what it has cost.
CREATE TABLE IF NOT EXISTS task_sessions (
  task_id    INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, session_id)
);

-- Conversations kept at the top of the list, in the order they were pinned.
CREATE TABLE IF NOT EXISTS pinned_sessions (
  session_id TEXT PRIMARY KEY,
  pinned_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  type       TEXT,
  role       TEXT,
  at         TEXT,
  raw        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);

CREATE TABLE IF NOT EXISTS blocks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  session_id  TEXT NOT NULL,
  idx         INTEGER,
  type        TEXT,
  text        TEXT,
  tool_name   TEXT,
  tool_target TEXT,
  bytes       INTEGER,
  -- On a tool_use this is the call's own id; on a tool_result it is the id of
  -- the call being answered. Joining the two is what lets a result be
  -- attributed to the tool that produced it.
  tool_id     TEXT
);
CREATE INDEX IF NOT EXISTS idx_blocks_message ON blocks(message_id);
CREATE INDEX IF NOT EXISTS idx_blocks_session ON blocks(session_id, type);
-- The index on tool_id lives in migrate(): on a database created before that
-- column existed, indexing it here would fail before the migration can add it.

-- Standalone rather than external-content: it duplicates the conversation text
-- (~200KB across the whole archive) and in exchange there are no triggers to
-- keep in sync, so a delete can never leave the index disagreeing with blocks.
CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
  text,
  session_id UNINDEXED,
  message_id UNINDEXED
);

-- Knowledge the team already writes: Claude Code memories, repo docs, runbooks.
-- The files stay where they are and remain the source of truth; this only makes
-- them findable from any working directory, by any agent.
CREATE TABLE IF NOT EXISTS knowledge (
  path        TEXT PRIMARY KEY,
  title       TEXT,
  summary     TEXT,
  source      TEXT,
  body        TEXT NOT NULL,
  bytes       INTEGER,
  modified_at TEXT,
  indexed_at  TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
  title,
  summary,
  body,
  path UNINDEXED
);

-- The task board. Unlike everything above it, this table is not a projection of
-- a conversation — it is the only copy. A board is shared by every agent in
-- every conversation and outlives all of them, which is exactly what a
-- transcript cannot hold: the run tool reports progress inside one reply, and
-- dies with it.
--
-- One board is open at a time (closed_at IS NULL). Older ones are kept rather
-- than overwritten, because how long each task took is the point, and that
-- answer gets more useful the more weeks of it there are.
-- Each time an autonomous agent ran. "Waiting on you" is not stored: it is
-- read from the live session, and would be stale the moment you answered.
CREATE TABLE IF NOT EXISTS autonomous_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent      TEXT NOT NULL,
  day        TEXT NOT NULL,
  trigger    TEXT NOT NULL,
  session_id TEXT,
  status     TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  summary    TEXT,
  slot       TEXT,
  review     INTEGER,
  seen_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_autonomous_runs_agent ON autonomous_runs(agent, day);

CREATE TABLE IF NOT EXISTS boards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed_at  TEXT,
  -- A segunda-feira da semana que esta lista representa. Separada de
  -- created_at porque as duas respondem coisas diferentes: quando o quadro
  -- nasceu é um fato que não muda, e de qual semana ele é muda na virada — uma
  -- lista cujo trabalho todo atravessou é renomeada para a semana nova em vez de
  -- virar uma casca fechada e vazia. Deduzir a semana da data de criação forçava
  -- reescrever a data para a virada não repetir, ou seja, mentir sobre o fato.
  week       TEXT
);

CREATE TABLE IF NOT EXISTS board_tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id    INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  note        TEXT,
  -- Priority order, 1..n. Renumbered on every write, so the number is always
  -- the position and never a gap left by something that moved.
  rank        INTEGER NOT NULL,
  -- todo | active | reported | done | dropped
  status      TEXT NOT NULL,
  -- Who is doing it. Separate from reported_by, which is who said it was
  -- finished: the useful moment to know whose hands a task is in is while the
  -- work is happening, not after it is over.
  claimed_by  TEXT,
  -- Which agent said it was finished. It is a claim, not a conclusion: only a
  -- human confirmation moves a task to done.
  reported_by TEXT,
  reported_at TEXT,
  -- Set while, and only while, the task is active — the clock that is running.
  started_at  TEXT,
  done_at     TEXT,
  -- Seconds already banked, NOT counting the run in progress. Accumulated on
  -- every pause instead of derived from two dates, so a task picked up twice
  -- reports the time it actually took rather than the wall clock around it.
  seconds     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  -- The last time anything actually happened to this task. Separate from
  -- created_at because a task carried onto the next board is *inserted* fresh,
  -- so created_at would say it is new — and "stalled for four days" is exactly
  -- the fact that resetting would erase. Repriorising deliberately does not
  -- count: dragging a task down the list is not progress, and if it counted,
  -- a task could stay hidden from the stall check forever by being reordered.
  moved_at    TEXT,
  -- spike | blocked: a sub-column of todo on the detailed kanban. Cleared on
  -- any other move, so it never outlives the queue it belongs to.
  lane        TEXT,
  -- One per line, shown as tags on the card.
  branches    TEXT,
  links       TEXT
);
CREATE INDEX IF NOT EXISTS idx_board_tasks ON board_tasks(board_id, rank);
`;

let db: DatabaseSync | undefined;

export function openDb(): DatabaseSync {
  if (db) return db;
  // Built on a local, published only once it is fully set up. Assigning the
  // module handle first would leave a half-initialised database in place after
  // a failed migration — every later call would take the `if (db)` shortcut
  // and skip the setup that failed.
  const opened = new DatabaseSync(DB_PATH);
  // WAL so a reader (search, digest) never blocks behind the append queue.
  opened.exec("PRAGMA journal_mode = WAL");
  opened.exec("PRAGMA foreign_keys = ON");
  opened.exec("PRAGMA synchronous = NORMAL");
  // A second process writing the same file — the prune routine, an import — no
  // longer fails on contact. Without this, SQLITE_BUSY is immediate, and the
  // write path swallows it: the caller would be told the delete happened.
  opened.exec("PRAGMA busy_timeout = 5000");
  opened.exec(SCHEMA);
  migrate(opened);
  db = opened;
  return db;
}

/**
 * `CREATE TABLE IF NOT EXISTS` leaves an existing table alone, so a column
 * added after the fact has to be applied here. Each step is checked before it
 * runs, which keeps this safe to call on every open.
 */
function migrate(d: DatabaseSync): void {
  const columns = (table: string) =>
    new Set((d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));

  if (!columns("blocks").has("tool_id")) {
    d.exec("ALTER TABLE blocks ADD COLUMN tool_id TEXT");
    d.exec("CREATE INDEX IF NOT EXISTS idx_blocks_tool ON blocks(tool_id)");
    console.error("[db] blocks.tool_id adicionada — reimporte para preencher o histórico antigo");
  }

  // Boards created before the console showed who is working on a task.
  if (!columns("board_tasks").has("claimed_by")) {
    d.exec("ALTER TABLE board_tasks ADD COLUMN claimed_by TEXT");
  }

  // The same inference `reportTask` makes on every new report, applied once to
  // the rows written before it existed: an agent that reported a task finished
  // was the one on it. Unguarded because the column may already have been added
  // by an earlier boot — and idempotent, since the second run matches nothing.
  d.exec(
    "UPDATE board_tasks SET claimed_by = reported_by WHERE claimed_by IS NULL AND reported_by IS NOT NULL",
  );

  // Boards written before the week each one represents was recorded.
  //
  // Deliberately not backfilled. The Monday of a week has to be computed in
  // local time — the person's week, not UTC's — and doing that in SQL over
  // `created_at` would land a day out for anything stored near midnight, which
  // near a Sunday means the wrong week. The reader already falls back to
  // computing it from `created_at` with the right rule, so an old row answers
  // correctly and a new one carries the value.
  if (!columns("boards").has("week")) {
    d.exec("ALTER TABLE boards ADD COLUMN week TEXT");
  }

  // Tasks written before the board knew when each one last moved.
  if (!columns("board_tasks").has("moved_at")) {
    d.exec("ALTER TABLE board_tasks ADD COLUMN moved_at TEXT");
  }
  for (const column of ["lane", "branches", "links"]) {
    if (!columns("board_tasks").has(column)) d.exec(`ALTER TABLE board_tasks ADD COLUMN ${column} TEXT`);
  }

  // Backfilled from the most recent thing that is known to have happened, which
  // is the same order the writers use from here on. Unguarded and idempotent:
  // the second run matches nothing, because every row now has a value.
  d.exec(
    `UPDATE board_tasks
        SET moved_at = COALESCE(done_at, reported_at, started_at, created_at)
      WHERE moved_at IS NULL`,
  );
}

export function closeDb(): void {
  db?.close();
  db = undefined;
}

// --- writing ------------------------------------------------------------
// Every write is best-effort: the JSONL is still authoritative, so a database
// failure must never take down the conversation that is being recorded.

function guard(what: string, run: () => void): void {
  try {
    run();
  } catch (error) {
    console.error(`[db] ${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type SessionRow = {
  id: string;
  agent: string;
  cwd?: string;
  model?: string;
  sdkSessionId?: string;
  title?: string;
  preview?: string;
  createdAt?: string;
};

export function recordSession(s: SessionRow): void {
  guard(`session ${s.id}`, () => {
    openDb()
      .prepare(
        `INSERT INTO sessions (id, agent, cwd, model, sdk_session_id, title, preview, created_at, saved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           agent = excluded.agent, cwd = excluded.cwd, model = excluded.model,
           -- never overwrite a known sdk_session_id with null: it arrives once,
           -- on the system/init message, and later saves don't carry it.
           sdk_session_id = COALESCE(excluded.sdk_session_id, sessions.sdk_session_id),
           title = excluded.title, preview = excluded.preview, saved_at = datetime('now')`,
      )
      .run(
        s.id,
        s.agent,
        s.cwd ?? null,
        s.model ?? null,
        s.sdkSessionId ?? null,
        s.title ?? null,
        s.preview ?? null,
        s.createdAt ?? null,
      );
  });
}

/** One line of transcript, already dehydrated, mirrored into the tables. */
export function recordMessage(sessionId: string, message: unknown): void {
  guard(`message ${sessionId}`, () => {
    const d = openDb();
    const m = message as Record<string, unknown>;
    const envelope = m.message as Record<string, unknown> | undefined;

    const info = d
      .prepare(`INSERT INTO messages (session_id, type, role, at, raw) VALUES (?, ?, ?, ?, ?)`)
      .run(
        sessionId,
        typeof m.type === "string" ? m.type : null,
        typeof envelope?.role === "string" ? envelope.role : null,
        new Date().toISOString(),
        JSON.stringify(message),
      );
    const messageId = Number(info.lastInsertRowid);

    const blocks = d.prepare(
      `INSERT INTO blocks (message_id, session_id, idx, type, text, tool_name, tool_target, bytes, tool_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const fts = d.prepare(`INSERT INTO blocks_fts (text, session_id, message_id) VALUES (?, ?, ?)`);

    for (const b of splitBlocks(message)) {
      blocks.run(
        messageId,
        sessionId,
        b.idx,
        b.type,
        b.text ?? null,
        b.toolName ?? null,
        b.toolTarget ?? null,
        b.bytes,
        b.toolId ?? null,
      );
      if (b.text) fts.run(b.text, sessionId, messageId);
    }
  });
}

type Block = {
  idx: number;
  type: string;
  text?: string;
  toolName?: string;
  toolTarget?: string;
  bytes: number;
  /** The call's id on a `tool_use`, the answered call's id on a `tool_result`. */
  toolId?: string;
};

/**
 * Flatten a message into its content blocks, keeping only what a digest needs:
 * the spoken text, and for a tool call its name and target. Tool *outputs* are
 * recorded as a type and a size — they are 13% of the archive and the part that
 * goes stale, so the digest can count them without ever loading them.
 */
function splitBlocks(message: unknown): Block[] {
  const m = message as Record<string, unknown>;
  const content = (m.message as Record<string, unknown> | undefined)?.content;

  if (typeof content === "string") {
    return [{ idx: 0, type: "text", text: content, bytes: content.length }];
  }
  if (!Array.isArray(content)) return [];

  const out: Block[] = [];
  content.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const b = raw as Record<string, unknown>;
    const type = typeof b.type === "string" ? b.type : "unknown";
    const bytes = JSON.stringify(b).length;

    if (type === "text" && typeof b.text === "string") {
      out.push({ idx, type, text: b.text, bytes });
      return;
    }
    if (type === "tool_use") {
      const input = (b.input ?? {}) as Record<string, unknown>;
      const target =
        input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.url ?? input.prompt;
      out.push({
        idx,
        type,
        toolName: typeof b.name === "string" ? b.name : undefined,
        toolTarget: target === undefined ? undefined : String(target).slice(0, 200),
        bytes,
        toolId: typeof b.id === "string" ? b.id : undefined,
      });
      return;
    }
    if (type === "tool_result") {
      out.push({
        idx,
        type,
        bytes,
        toolId: typeof b.tool_use_id === "string" ? b.tool_use_id : undefined,
      });
      return;
    }
    out.push({ idx, type, bytes });
  });
  return out;
}

// --- deleting -----------------------------------------------------------

/**
 * Delete by position, because that is what the UI still sends. Positions are
 * derived at query time from row order rather than stored, so nothing needs
 * renumbering afterwards and the file and the table stay in step.
 */
export function deleteMessagesAt(sessionId: string, indices: number[]): number {
  if (indices.length === 0) return 0;
  let removed = 0;
  guard(`delete in ${sessionId}`, () => {
    const d = openDb();
    const ids = d
      .prepare(`SELECT id FROM messages WHERE session_id = ? ORDER BY id`)
      .all(sessionId) as { id: number }[];

    const doomed = indices.map((i) => ids[i]?.id).filter((id): id is number => id !== undefined);
    if (doomed.length === 0) return;

    const list = doomed.join(",");
    d.exec(`DELETE FROM blocks_fts WHERE message_id IN (${list})`);
    d.exec(`DELETE FROM messages WHERE id IN (${list})`); // blocks cascade
    removed = doomed.length;
  });
  return removed;
}

export function deleteSession(sessionId: string): void {
  guard(`delete session ${sessionId}`, () => {
    const d = openDb();
    d.prepare(`DELETE FROM blocks_fts WHERE session_id = ?`).run(sessionId);
    d.prepare(`DELETE FROM cards WHERE session_id = ?`).run(sessionId);
    d.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId); // messages/blocks cascade
  });
}

// --- reading ------------------------------------------------------------

export type Digest = {
  session: SessionRow & { messages: number };
  /** What was actually said, in order. */
  turns: { role: string; text: string }[];
  /** One line per action taken — name and target, never the output. */
  actions: { tool: string; target: string }[];
  /** What was deliberately left out, so the caller knows the shape of the gap. */
  omitted: { toolResults: number; thinking: number; bytes: number };
};

export function digest(sessionId: string): Digest | undefined {
  const d = openDb();
  const session = d.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId) as
    | Record<string, unknown>
    | undefined;
  if (!session) return undefined;

  const turns = d
    .prepare(
      `SELECT m.role AS role, b.text AS text
         FROM blocks b JOIN messages m ON m.id = b.message_id
        WHERE b.session_id = ? AND b.type = 'text' AND b.text IS NOT NULL AND trim(b.text) <> ''
        ORDER BY b.message_id, b.idx`,
    )
    .all(sessionId) as { role: string | null; text: string }[];

  const actions = d
    .prepare(
      `SELECT tool_name AS tool, COALESCE(tool_target, '') AS target
         FROM blocks
        WHERE session_id = ? AND type = 'tool_use'
        ORDER BY message_id, idx`,
    )
    .all(sessionId) as { tool: string; target: string }[];

  const omitted = d
    .prepare(
      `SELECT
         SUM(type = 'tool_result') AS toolResults,
         SUM(type = 'thinking')    AS thinking,
         SUM(CASE WHEN type IN ('tool_result','thinking') THEN bytes ELSE 0 END) AS bytes
       FROM blocks WHERE session_id = ?`,
    )
    .get(sessionId) as { toolResults: number | null; thinking: number | null; bytes: number | null };

  const count = d
    .prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = ?`)
    .get(sessionId) as { n: number };

  return {
    session: {
      id: String(session.id),
      agent: String(session.agent),
      cwd: (session.cwd as string) ?? undefined,
      model: (session.model as string) ?? undefined,
      sdkSessionId: (session.sdk_session_id as string) ?? undefined,
      title: (session.title as string) ?? undefined,
      preview: (session.preview as string) ?? undefined,
      createdAt: (session.created_at as string) ?? undefined,
      messages: count.n,
    },
    turns: turns.map((t) => ({ role: t.role ?? "assistant", text: t.text })),
    actions,
    omitted: {
      toolResults: omitted.toolResults ?? 0,
      thinking: omitted.thinking ?? 0,
      bytes: omitted.bytes ?? 0,
    },
  };
}

/**
 * Render a digest as the text you would hand an agent picking the work back up.
 *
 * `maxChars` bounds it: a conversation can always outgrow any budget, so when
 * it does the *oldest* turns are dropped and the cut is stated. Recent turns
 * are what you are resuming into; the actions list survives whole because it is
 * cheap and it is the part that says what was already done.
 */
/**
 * The action list as one line of shape, instead of hundreds of lines of detail.
 *
 * Seven hundred `Read x`/`Bash y` lines cost 76 KB on the biggest conversation
 * here and answer a question nobody asks. What a reader actually wants from the
 * action log is the shape of the effort — read a lot, ran tests, edited three
 * files — and that fits in a line at 1 KB. The full list is still one query
 * away, in `read_actions`, for when auditing is the point.
 */
function actionHistogram(actions: { tool: string; target: string }[], top = 8): string[] {
  if (actions.length === 0) return [];
  const counts = new Map<string, number>();
  for (const a of actions) counts.set(a.tool, (counts.get(a.tool) ?? 0) + 1);

  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = ranked.slice(0, top).map(([tool, n]) => `${tool} ×${n}`);
  const rest = ranked.length - shown.length;

  return [
    "## O que o agente fez",
    "",
    `${actions.length} ação(ões): ${shown.join(" · ")}` + (rest > 0 ? ` · +${rest} tipo(s)` : ""),
    "",
    "_(A lista completa, em ordem, está em `read_actions`.)_",
    "",
  ];
}

export function digestText(sessionId: string, maxChars = 120_000): string | undefined {
  const d = digest(sessionId);
  if (!d) return undefined;

  const header = [
    `# Conversa anterior — ${d.session.title ?? d.session.id}`,
    `Agente: ${d.session.agent}${d.session.cwd ? ` · cwd: ${d.session.cwd}` : ""}`,
    `${d.session.messages} mensagens · ${d.actions.length} ações`,
    "",
  ];

  const footer = [
    "> Omitidos deste resumo: " +
      `${d.omitted.toolResults} saídas de ferramenta e ${d.omitted.thinking} blocos de raciocínio ` +
      `(${Math.round(d.omitted.bytes / 1024)} KB). Estão no banco, e refletem o estado do repositório ` +
      "de então — releia os arquivos em vez de confiar neles.",
  ];

  // The whole remainder goes to what was said. Actions used to take 30% of it
  // as a full list; as a histogram they cost a line, and the difference is the
  // only reason the longest conversation here now fits at all.
  const actionLines = actionHistogram(d.actions);
  const overhead =
    [...header, ...actionLines, ...footer].join("\n").length + 300;
  const turnBudget = Math.max(0, maxChars - overhead);

  const line = (t: { role: string; text: string }) =>
    `**${t.role === "user" ? "Você" : "Agente"}:** ${t.text}\n`;
  const lines = d.turns.map(line);
  const total = lines.reduce((sum, l) => sum + l.length, 0);

  let kept: string[];
  let droppedMiddle = 0;

  if (total <= turnBudget) {
    kept = lines;
  } else {
    // Head and tail, never just the tail. The first turns carry the framing —
    // what was asked and why — and dropping them was how "read yesterday's
    // conversation about X" came back as the last ten minutes of an argument
    // whose subject had scrolled off. The middle is what gets cut, and the cut
    // is declared where it happened.
    const headBudget = Math.round(turnBudget * 0.25);
    const head: string[] = [];
    let headUsed = 0;
    for (const l of lines) {
      if (head.length >= 6 || headUsed + l.length > headBudget) break;
      head.push(l);
      headUsed += l.length;
    }

    const tail: string[] = [];
    let tailUsed = 0;
    for (let i = lines.length - 1; i >= head.length; i--) {
      if (tailUsed + lines[i].length > turnBudget - headUsed) break;
      tail.unshift(lines[i]);
      tailUsed += lines[i].length;
    }

    droppedMiddle = lines.length - head.length - tail.length;
    // A single turn bigger than the whole budget: keep its head rather than
    // returning nothing, so the number the caller passed is the number they get.
    if (head.length === 0 && tail.length === 0) {
      const only = lines[lines.length - 1] ?? "";
      kept = [`${only.slice(0, Math.max(0, turnBudget - 40))}… _(turno truncado)_\n`];
      droppedMiddle = lines.length - 1;
    } else {
      kept = [
        ...head,
        ...(droppedMiddle > 0 ? [`\n_(${droppedMiddle} turno(s) do meio omitido(s) por tamanho — peça um max_chars maior se precisar deles.)_\n\n`] : []),
        ...tail,
      ];
    }
  }

  const body = ["## O que foi conversado", "", ...kept];

  return [...header, ...body, "", ...actionLines, ...footer].join("\n");
}

export type Hit = { sessionId: string; title?: string; agent?: string; snippet: string };

/** Full-text search across every conversation. */
export function search(query: string, limit = 20): Hit[] {
  const d = openDb();
  try {
    return d
      .prepare(
        `SELECT f.session_id AS sessionId, s.title AS title, s.agent AS agent,
                snippet(blocks_fts, 0, '«', '»', '…', 12) AS snippet
           FROM blocks_fts f LEFT JOIN sessions s ON s.id = f.session_id
          WHERE blocks_fts MATCH ?
          ORDER BY rank
          LIMIT ?`,
      )
      .all(query, limit) as Hit[];
  } catch (error) {
    // A malformed FTS query is a user typo, not a server fault.
    console.error(`[db] search: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/**
 * The cheap alternative to loading a digest: a couple of sentences telling the
 * agent that this conversation has a past and how to reach it. Returns
 * undefined when there is nothing to point at, so a fresh session says nothing.
 */
export function historyNote(sessionId: string): string | undefined {
  const d = openDb();
  const row = d
    .prepare(
      `SELECT s.title, COUNT(m.id) AS n, MIN(m.at) AS first, MAX(m.at) AS last
         FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
        WHERE s.id = ? GROUP BY s.id`,
    )
    .get(sessionId) as { title: string | null; n: number; first: string | null; last: string | null } | undefined;

  if (!row || row.n === 0) return undefined;

  const when = row.last?.slice(0, 10);
  return (
    `Esta conversa tem ${row.n} mensagens anteriores${when ? `, até ${when}` : ""}` +
    `${row.title ? ` ("${row.title.slice(0, 60)}")` : ""}, que você NÃO tem em contexto. ` +
    "Não carregue esse histórico por precaução. Se o usuário se referir a algo dito antes, " +
    "use as ferramentas do servidor `history` (search_history, read_conversation, " +
    `list_conversations) — o id desta conversa é ${sessionId.slice(0, 8)}.`
  );
}

export type SessionHit = {
  sessionId: string;
  title?: string;
  agent?: string;
  /** How many matching blocks this conversation has, capped by the scan. */
  hits: number;
  /** The best-ranked match, for showing why the conversation came up. */
  snippet: string;
};

/**
 * Same search, grouped by conversation — what a sidebar wants. Ranking already
 * ordered the rows, so the first snippet seen for a session is its best one.
 */
export function searchSessions(query: string, limit = 15): SessionHit[] {
  const grouped = new Map<string, SessionHit>();
  for (const hit of search(query, 200)) {
    const existing = grouped.get(hit.sessionId);
    if (existing) {
      existing.hits += 1;
      continue;
    }
    grouped.set(hit.sessionId, {
      sessionId: hit.sessionId,
      title: hit.title,
      agent: hit.agent,
      hits: 1,
      snippet: hit.snippet.replace(/\s+/g, " ").trim(),
    });
  }
  return [...grouped.values()].slice(0, limit);
}

/**
 * Input price per million tokens, for the one number the SDK cannot give us:
 * what the cached tokens *would* have cost at full price. Everything else
 * (the actual bill) comes from `modelUsage.costUSD`, which the SDK computes.
 *
 * A model missing here doesn't break the panel — its cache saving is reported
 * as unknown rather than guessed.
 */
const INPUT_PRICE_PER_MTOK: Record<string, number> = {
  "claude-opus-5-5": 4,
  "claude-opus-5": 5,
  "claude-opus-4-8": 5,
  "claude-opus-4-7": 5,
  "claude-sonnet-5-5": 2,
  "claude-sonnet-5": 2,
  "claude-sonnet-4-6": 3,
  "claude-haiku-5-5": 0.1,
  "claude-haiku-4-5": 1,
  "claude-fable-5-1": 10,
  "claude-fable-5": 10,
};

/** Cache reads bill at ~0.1x input, so 0.9x of the full price is what you kept. */
const CACHE_READ_DISCOUNT = 0.9;

export type Usage = {
  /** Assistant turns that reported usage. */
  turns: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** What the cache reads would have cost at full input price, minus what they did. */
  savedByCacheUsd: number;
  /**
   * Set when the saving is not exact, with the reason — a model with no price
   * on file, or the two independent token counters disagreeing. Absent means
   * every read was priced from a known model and the counters agree.
   */
  caveat?: string;
  models: string[];
  /** How much past conversation the agent pulled in on demand, and how often. */
  history: { calls: number; tokens: number };
};

/**
 * What the history tools actually brought into context.
 *
 * Measured from the size of each tool result, matched back to the call that
 * produced it. Characters over 3.7 is the same rough conversion used
 * everywhere else here — an order of magnitude, not a billing figure.
 */
export function historyUsage(sessionId: string): { calls: number; tokens: number } {
  const row = openDb()
    .prepare(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(r.bytes), 0) AS bytes
         FROM blocks r
         JOIN blocks u ON u.tool_id = r.tool_id AND u.type = 'tool_use'
        WHERE r.session_id = ? AND r.type = 'tool_result'
          AND u.tool_name LIKE 'mcp__history__%'`,
    )
    .get(sessionId) as { calls: number; bytes: number };

  return { calls: row.calls, tokens: Math.round(row.bytes / 3.7) };
}

/**
 * `total_cost_usd` and every `modelUsage` figure are cumulative *within one run
 * of the SDK*, not per turn: they climb across turns and reset to that turn's
 * own value when the agent process restarts. Summing the raw values counts the
 * same tokens once per remaining turn — on a 31-turn session that inflated the
 * cache figure 3.3x.
 *
 * `usage.*` on the same message is per turn and can be summed directly; the
 * two are cross-checked in `usageFor`.
 */
function stepped(current: number, previous: number | undefined): number {
  if (previous === undefined) return current;
  // A drop means the counter restarted, so the whole value is this turn's.
  return current >= previous ? current - previous : current;
}

export function pinnedSessions(): string[] {
  return (
    openDb().prepare("SELECT session_id AS id FROM pinned_sessions ORDER BY pinned_at").all() as { id: string }[]
  ).map((r) => r.id);
}

export function setPinned(sessionId: string, pinned: boolean): string[] {
  const d = openDb();
  if (pinned) {
    d.prepare("INSERT OR IGNORE INTO pinned_sessions (session_id, pinned_at) VALUES (?, ?)").run(
      sessionId,
      new Date().toISOString(),
    );
  } else {
    d.prepare("DELETE FROM pinned_sessions WHERE session_id = ?").run(sessionId);
  }
  return pinnedSessions();
}

export function usageFor(sessionId: string): Usage {
  const rows = openDb()
    .prepare(`SELECT raw FROM messages WHERE session_id = ? AND type = 'result' ORDER BY id`)
    .all(sessionId) as { raw: string }[];

  const out: Usage = {
    turns: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    savedByCacheUsd: 0,
    models: [],
    history: historyUsage(sessionId),
  };
  const unpriced = new Set<string>();
  const models = new Set<string>();
  let prevCost: number | undefined;
  const prevReads = new Map<string, number>();
  let attributedReads = 0;

  for (const { raw } of rows) {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(raw);
    } catch {
      continue;
    }
    out.turns += 1;

    const cost = typeof r.total_cost_usd === "number" ? r.total_cost_usd : 0;
    out.costUsd += stepped(cost, prevCost);
    prevCost = cost;

    const u = (r.usage ?? {}) as Record<string, number>;
    out.inputTokens += u.input_tokens ?? 0;
    out.outputTokens += u.output_tokens ?? 0;
    out.cacheReadTokens += u.cache_read_input_tokens ?? 0;
    out.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;

    // Cache saving has to be per model — a Haiku read and an Opus read are not
    // worth the same, and a session usually mixes them.
    const byModel = (r.modelUsage ?? {}) as Record<string, Record<string, unknown>>;
    for (const [key, m] of Object.entries(byModel)) {
      const canonical = typeof m.canonicalModel === "string" ? m.canonicalModel : key;
      models.add(canonical);
      const total = typeof m.cacheReadInputTokens === "number" ? m.cacheReadInputTokens : 0;
      const reads = stepped(total, prevReads.get(key));
      prevReads.set(key, total);
      attributedReads += reads;

      const price = INPUT_PRICE_PER_MTOK[canonical];
      if (price === undefined) {
        if (reads > 0) unpriced.add(canonical);
        continue;
      }
      out.savedByCacheUsd += (reads / 1_000_000) * price * CACHE_READ_DISCOUNT;
    }
  }

  const notes: string[] = [];
  if (unpriced.size > 0) {
    notes.push(`sem preço em ficha para ${[...unpriced].join(", ")} — a economia é um piso`);
  }
  // Two independent counters: per-turn `usage` and per-model deltas. They track
  // slightly different things (subagent turns land in one and not the other),
  // so a few percent is expected and anything larger is worth admitting.
  if (out.cacheReadTokens > 0) {
    const drift = (attributedReads - out.cacheReadTokens) / out.cacheReadTokens;
    if (Math.abs(drift) > 0.02) {
      notes.push(
        `atribuição por modelo diverge ${(drift * 100).toFixed(1)}% do total por turno — ` +
          "a economia é aproximada",
      );
    }
  }
  if (notes.length > 0) out.caveat = notes.join("; ");

  out.models = [...models];
  return out;
}

export function stats(): { sessions: number; messages: number; blocks: number } {
  const d = openDb();
  const one = (sql: string) => (d.prepare(sql).get() as { n: number }).n;
  return {
    sessions: one(`SELECT COUNT(*) AS n FROM sessions`),
    messages: one(`SELECT COUNT(*) AS n FROM messages`),
    blocks: one(`SELECT COUNT(*) AS n FROM blocks`),
  };
}

// --- cards --------------------------------------------------------------

export type Card = { text: string; messages: number };

/** Every card on file, by conversation. */
export function readCards(): Map<string, Card> {
  const rows = openDb()
    .prepare(`SELECT session_id AS id, text, messages FROM cards`)
    .all() as { id: string; text: string; messages: number }[];
  return new Map(rows.map((r) => [r.id, { text: r.text, messages: r.messages }]));
}

export function writeCard(sessionId: string, text: string, messages: number): void {
  guard(`write card ${sessionId}`, () => {
    openDb()
      .prepare(
        `INSERT INTO cards (session_id, text, messages, updated_at) VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(session_id) DO UPDATE SET
           text = excluded.text, messages = excluded.messages, updated_at = excluded.updated_at`,
      )
      .run(sessionId, text, messages);
  });
}

/** How many messages each conversation has, for telling a stale card from a current one. */
export function messageCounts(): Map<string, number> {
  const rows = openDb()
    .prepare(`SELECT session_id AS id, COUNT(*) AS n FROM messages GROUP BY session_id`)
    .all() as { id: string; n: number }[];
  return new Map(rows.map((r) => [r.id, r.n]));
}
