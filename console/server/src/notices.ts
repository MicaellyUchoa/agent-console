import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { managerAgent } from "./agents.js";
import { stalledTasks, type StalledTask } from "./board.js";
import { openDb } from "./db.js";
import { isOn } from "./features.js";
import { ROOT } from "./paths.js";
import type { SessionRegistry } from "./session.js";
import { appendMessage } from "./store.js";

/**
 * What the console says on its own, once a day, about work that stopped moving.
 *
 * The board already shows a stalled task if you go and look at it. The point of
 * this is the day you don't: a task nobody touched for three days is invisible
 * precisely because nothing about it is happening, and the list it sits in looks
 * the same as it did yesterday.
 *
 * ## Why the server and not cron
 *
 * The obvious build was a cron job, and it was wrong three times over. The
 * server owns the session registry, so only it knows whether the conversation
 * being written to is live — and writing to a live conversation from another
 * process desyncs its replay buffer from disk. The server can push the note to
 * an open socket, so it lands in front of you now rather than on your next
 * refresh. And it is already running all day, which is the only thing cron was
 * bringing.
 *
 * What cron *does* have is the tick, and the tick is cheap to reproduce: this is
 * checked on boot and every quarter of an hour, and the check is one query. The
 * boot check is the part that matters on a laptop — a machine asleep at nine
 * runs no cron job at nine either, and the console coming up at six in the
 * evening is exactly when you want the day's notice, not never.
 */

/**
 * Who gets the note: whoever holds the `manager` role, or the name you force.
 *
 * Resolved every time rather than read once at boot, because a manager created
 * five minutes ago should get today's notice — and on a fresh install there is
 * no manager at all until somebody makes one.
 */
async function manager(): Promise<string | undefined> {
  if (process.env.AGENT_CONSOLE_MANAGER) return process.env.AGENT_CONSOLE_MANAGER;
  return (await managerAgent())?.name;
}

/** Days without movement before a task counts as stalled. */
const STALL_DAYS = Number(process.env.AGENT_CONSOLE_STALL_DAYS ?? 3);
/** Not before this hour, local time — a notice at 4am is a notice you scroll past. */
const NOT_BEFORE_HOUR = Number(process.env.AGENT_CONSOLE_NOTICE_HOUR ?? 9);

/**
 * The day each notice last went out.
 *
 * A file rather than the transcript it was written to, because the two questions
 * are different: "has today's notice gone out?" has to be answerable when there
 * is no conversation to write to yet, and when there is one it must not depend
 * on that conversation still existing. One line of JSON, next to everything else
 * the console produced, so the backup already carries it.
 */
const STAMPS = join(ROOT, "notices.json");

type Stamps = { stalled?: string };

async function readStamps(): Promise<Stamps> {
  try {
    return JSON.parse(await readFile(STAMPS, "utf8")) as Stamps;
  } catch {
    return {}; // absent or torn: treat as never sent, which is the safe default
  }
}

async function stamp(day: string): Promise<void> {
  const stamps = await readStamps();
  await writeFile(STAMPS, JSON.stringify({ ...stamps, stalled: day }, null, 2));
}

const today = () => {
  // Local, not UTC: "once a day" means once per *your* day, and in -03 a UTC day
  // boundary would put the notice for Tuesday under Monday's stamp.
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * Which of the manager's conversations the note belongs in.
 *
 * A live one wins over every stored one, and not as a tie-break: if the manager
 * is open in front of you right now, that is the conversation where a notice is
 * read today rather than whenever you next scroll back through an archived
 * thread. It is also the only case where the note reaches an open socket.
 *
 * Failing that, the most recent stored one — ordered by `id` after the date,
 * because `saved_at` comes from SQLite's `datetime('now')` and only has second
 * resolution. Two conversations saved in the same second tie, and a tie with no
 * second key makes the target arbitrary from one call to the next.
 */
function managerConversation(who: string, registry: SessionRegistry): string | undefined {
  const live = registry
    .list()
    .find((s) => (s.participants ?? [s.agent]).some((name) => name.toLowerCase() === who.toLowerCase()));
  if (live) return live.id;

  const row = openDb()
    .prepare(
      `SELECT id FROM sessions
        WHERE lower(agent) = lower(?)
        ORDER BY COALESCE(saved_at, created_at) DESC, id DESC
        LIMIT 1`,
    )
    .get(who) as { id: string } | undefined;
  return row?.id;
}

/**
 * The note, as a transcript entry.
 *
 * `system` with a subtype of our own, which is the shape the console already
 * uses for the seam it writes when a conversation is woken. The client renders
 * it as a card in the thread, attributed to nobody — an agent did not say this.
 *
 * It carries the tasks as data rather than as a rendered sentence so the card
 * can lay them out, and so a future reader (a digest, a search) gets the numbers
 * instead of having to parse prose back apart.
 */
function marker(tasks: StalledTask[]): SDKMessage {
  return {
    type: "system",
    subtype: "stalled",
    at: new Date().toISOString(),
    days: STALL_DAYS,
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      days: t.days,
      kind: t.kind,
      claimedBy: t.claimedBy ?? null,
    })),
  } as unknown as SDKMessage;
}

/** The same thing as one line of Slack mrkdwn. */
function slackText(tasks: StalledTask[]): string {
  const lines = tasks.map((t) => {
    const who = t.claimedBy ? ` — ${t.claimedBy}` : "";
    return `• *${t.title}* (${t.kind}${who}, ${t.days}d)`;
  });
  return (
    `*${tasks.length} tarefa(s) parada(s) há ${STALL_DAYS}+ dias* no quadro\n` +
    `${lines.join("\n")}\n` +
    "_Nada se moveu nelas. Priorizar, cobrar ou descartar._"
  );
}

/**
 * Where to send it besides the conversation, when anywhere.
 *
 * Read from the environment or from a one-line conf file, the same way the
 * backup learned its destination — easy to change without touching code, and
 * absent by default. Slack here is reached by an incoming webhook and not by the
 * MCP the digest skill uses: that one is authenticated interactively inside
 * Claude Code, so nothing running unattended can borrow it.
 */
async function webhook(): Promise<string | undefined> {
  if (process.env.AGENT_CONSOLE_NOTIFY_WEBHOOK) return process.env.AGENT_CONSOLE_NOTIFY_WEBHOOK;
  const raw = await readFile(join(ROOT, "notify.conf"), "utf8").catch(() => "");
  return /AGENT_CONSOLE_NOTIFY_WEBHOOK\s*=\s*"?([^"\n]+)"?/.exec(raw)?.[1]?.trim() || undefined;
}

export type NoticeResult = {
  sent: boolean;
  /** Why nothing was sent, when nothing was. */
  reason?: "nada parado" | "já foi hoje" | "cedo demais";
  tasks: number;
  /** Where it landed. */
  to: { conversation?: string; live?: boolean; slack?: boolean };
};

/**
 * Send today's stalled-task notice, if today's is owed.
 *
 * Safe to call as often as you like: it is the caller's tick, not the caller's
 * decision, and everything that decides whether to send lives here.
 */
export async function noticeStalled(registry: SessionRegistry): Promise<NoticeResult> {
  const tasks = stalledTasks(STALL_DAYS);
  const to: NoticeResult["to"] = {};
  if (tasks.length === 0) return { sent: false, reason: "nada parado", tasks: 0, to };

  const day = today();
  if ((await readStamps()).stalled === day) {
    return { sent: false, reason: "já foi hoje", tasks: tasks.length, to };
  }
  if (new Date().getHours() < NOT_BEFORE_HOUR) {
    return { sent: false, reason: "cedo demais", tasks: tasks.length, to };
  }

  const who = await manager();
  const conversation = who ? managerConversation(who, registry) : undefined;
  if (conversation) {
    to.conversation = conversation;
    const live = registry.get(conversation);
    to.live = Boolean(live);
    // Live: through the session, so memory, disk and the open sockets agree.
    // Archived: straight to the store, which is the whole of it when nothing
    // holds the conversation in memory.
    if (live) live.notice(marker(tasks));
    else appendMessage(conversation, marker(tasks));
  }

  const url = await webhook();
  if (url) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: slackText(tasks) }),
        signal: AbortSignal.timeout(10_000),
      });
      to.slack = response.ok;
      if (!response.ok) console.error(`[notices] webhook respondeu ${response.status}`);
    } catch (error) {
      to.slack = false;
      console.error(`[notices] webhook: ${error instanceof Error ? error.message : error}`);
    }
  }

  // Stamped even when there was nowhere to put it. A console with no manager
  // conversation and no webhook has nothing to say to; retrying every quarter of
  // an hour would only fill the log with the same discovery.
  await stamp(day);
  return { sent: true, tasks: tasks.length, to };
}

/** Every quarter of an hour, plus once shortly after boot. */
export function scheduleNotices(registry: SessionRegistry): void {
  const tick = async () => {
    if (!isOn("nota-diaria")) return;
    try {
      const result = await noticeStalled(registry);
      if (!result.sent) return; // the ordinary case is silence
      const where = [
        result.to.conversation
          ? `conversa do gestor${result.to.live ? " (viva)" : ""}`
          : undefined,
        result.to.slack === true ? "slack" : result.to.slack === false ? "slack (falhou)" : undefined,
      ].filter(Boolean);
      console.log(
        `[notices] ${result.tasks} tarefa(s) parada(s) há ${STALL_DAYS}+ dias — avisado em: ` +
          `${where.join(", ") || "nenhum canal configurado (sem gestor e sem webhook)"}`,
      );
    } catch (error) {
      console.error(`[notices] ${error instanceof Error ? error.message : error}`);
    }
  };

  // Not immediately: the boot reindex and the first sessions are competing for
  // the same few hundred milliseconds, and this can wait twenty seconds.
  setTimeout(tick, 20_000).unref();
  setInterval(tick, 15 * 60_000).unref();
}
