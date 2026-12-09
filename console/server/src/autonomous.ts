import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgent, listAgents } from "./agents.js";
import { openDb } from "./db.js";
import { isOn } from "./features.js";
import { ROOT } from "./paths.js";
import { RUN_TOOL } from "./run-tools.js";
import type { AgentSession, ServerEvent, SessionRegistry } from "./session.js";
import { readTranscript } from "./store.js";

/**
 * Agents that run on a schedule, with nobody opening a chat.
 *
 * A run is an ordinary conversation the server opens for you: it shows up in
 * the list, and you can read it or answer what it asked. What makes it
 * autonomous is two things on the session. `autoAllow` grants the tools the
 * agent declared without asking; anything else still asks and waits for you,
 * longer than usual, since nobody is expected to be looking.
 *
 * Ticks the same way `notices.ts` does and for the same reasons: only this
 * process owns the live sessions, and a laptop asleep at nine still gets the
 * day's run when the console comes up.
 */

export type AutonomousAgent = {
  /** Slug of the agent in `~/.claude/agents`. */
  agent: string;
  enabled: boolean;
  /** Local time, "HH:MM", or several for more than one run a day. */
  at: string | string[];
  /** 0 = Sunday. Weekdays when absent. */
  days?: number[];
  cwd?: string;
  /** What the run is told to do. */
  prompt: string;
  /** One line for the tab: what it does when it runs. Without it, the tab shows the prompt. */
  description?: string;
  /** Handed to the agent as text: the channel, a repo, a threshold. */
  params?: Record<string, string>;
  /** Rules for `allowedByRule` in `session.ts`. */
  allow: string[];
};

export type RunStatus = "rodando" | "ok" | "erro" | "interrompida";

export type AutonomousRun = {
  id: number;
  agent: string;
  day: string;
  trigger: "agenda" | "manual";
  sessionId?: string;
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  summary?: string;
  /** Which of the day's times this was, for the agenda. */
  slot?: string;
  /** How many things the run left for you to review, from its `REVISAR: N` line. */
  review?: number;
  seenAt?: string;
  /** Live only: a tool outside the allow list is waiting for your answer. */
  waiting?: boolean;
};

const CONFIG_PATH = join(ROOT, "autonomos.json");
const WEEKDAYS = [1, 2, 3, 4, 5];
/** Long enough to cover a meeting, short enough that a forgotten run ends the same day. */
const PERMISSION_WAIT_MS = 2 * 60 * 60 * 1000;
const SUMMARY_CHARS = 600;
/** Without a poll from the app in this long, nobody would see an in-app notice. */
const APP_SILENT_MS = 90_000;

export function readAutonomous(): AutonomousAgent[] {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as { agents?: AutonomousAgent[] };
    return Array.isArray(parsed.agents) ? parsed.agents : [];
  } catch {
    return [];
  }
}

export function setEnabled(agent: string, enabled: boolean): AutonomousAgent[] {
  const agents = readAutonomous();
  const found = agents.find((a) => a.agent === agent);
  if (!found) throw new Error(`${agent} não está em autonomos.json`);
  found.enabled = enabled;
  writeFileSync(CONFIG_PATH, JSON.stringify({ agents }, null, 2) + "\n");
  return agents;
}

/** The person's day, not UTC's: a run at 22h belongs to today. */
function localDay(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function minutesOf(hhmm: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

/** The day's times as "HH:MM", valid ones only, earliest first. */
function slots(config: AutonomousAgent): string[] {
  return (Array.isArray(config.at) ? config.at : [config.at])
    .map((t) => t.trim())
    .filter((t) => minutesOf(t) !== undefined)
    .sort((a, b) => minutesOf(a)! - minutesOf(b)!);
}

function runsToday(config: AutonomousAgent, now: Date): boolean {
  return (config.days?.length ? config.days : WEEKDAYS).includes(now.getDay());
}

/**
 * The time that should have run by now and has not, if any.
 *
 * Only the latest one that has passed: a console that comes up at 17h runs
 * once, not the 10h and the 16h back to back on the same inbox.
 */
function dueSlot(config: AutonomousAgent, now: Date): string | undefined {
  if (!config.enabled || !runsToday(config, now)) return undefined;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const passed = slots(config).filter((t) => minutesOf(t)! <= nowMinutes);
  const latest = passed[passed.length - 1];
  if (!latest) return undefined;
  const today = localDay(now);
  const done = runsFor(config.agent, 40).some((r) => r.trigger === "agenda" && r.day === today && r.slot === latest);
  return done ? undefined : latest;
}

/** When the agenda fires next, from now. Undefined when the config cannot say. */
export function nextRun(config: AutonomousAgent, now = new Date()): string | undefined {
  if (!config.enabled) return undefined;
  if (dueSlot(config, now)) return now.toISOString();
  for (let offset = 0; offset < 8; offset++) {
    const day = new Date(now);
    day.setDate(now.getDate() + offset);
    if (!runsToday(config, day)) continue;
    for (const slot of slots(config)) {
      const minutes = minutesOf(slot)!;
      const candidate = new Date(day);
      candidate.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
      if (candidate > now) return candidate.toISOString();
    }
  }
  return undefined;
}

type Row = {
  id: number;
  agent: string;
  day: string;
  trigger: "agenda" | "manual";
  session_id: string | null;
  status: RunStatus;
  started_at: string;
  ended_at: string | null;
  summary: string | null;
  slot: string | null;
  review: number | null;
  seen_at: string | null;
};

function fromRow(row: Row): AutonomousRun {
  return {
    id: row.id,
    agent: row.agent,
    day: row.day,
    trigger: row.trigger,
    sessionId: row.session_id ?? undefined,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? undefined,
    summary: row.summary ?? undefined,
    slot: row.slot ?? undefined,
    review: row.review ?? undefined,
    seenAt: row.seen_at ?? undefined,
  };
}

export function runById(id: number): AutonomousRun | undefined {
  const row = openDb().prepare("SELECT * FROM autonomous_runs WHERE id = ?").get(id) as Row | undefined;
  return row && fromRow(row);
}

export function runsFor(agent: string, limit = 10): AutonomousRun[] {
  return (
    openDb()
      .prepare("SELECT * FROM autonomous_runs WHERE agent = ? ORDER BY id DESC LIMIT ?")
      .all(agent, limit) as Row[]
  ).map(fromRow);
}

function finish(id: number, status: RunStatus, summary?: string): void {
  // Read from the whole reply before it is cut: the line comes last.
  const review = Number(/REVISAR:\s*(\d+)/i.exec(summary ?? "")?.[1] ?? 0);
  openDb()
    .prepare(
      "UPDATE autonomous_runs SET status = ?, ended_at = ?, summary = ?, review = ? WHERE id = ? AND status = 'rodando'",
    )
    .run(status, new Date().toISOString(), summary?.slice(0, SUMMARY_CHARS) ?? null, review || null, id);
  const run = runById(id);
  if (run && review > 0 && Date.now() - lastPoll > APP_SILENT_MS) notifyMac(run);
}

/** When the app last asked for pending reviews. It polls while open. */
let lastPoll = 0;

/**
 * The app is closed, so the notice goes through macOS itself.
 *
 * Clicking it does not open the console; it is only the nudge. The app shows
 * the same run in its badge the next time it is opened.
 */
function notifyMac(run: AutonomousRun): void {
  if (process.platform !== "darwin") return;
  const text = `${run.agent}: ${run.review} para revisar`;
  execFile(
    "osascript",
    ["-e", `display notification ${JSON.stringify(text)} with title "Agent Console" sound name "Glass"`],
    (error) => error && console.error(`[autonomos] notificação: ${error.message}`),
  );
}

/** Runs that left something for you, not yet seen. What the app's badge and notices count. */
export function pendingReviews(): AutonomousRun[] {
  lastPoll = Date.now();
  return (
    openDb()
      .prepare("SELECT * FROM autonomous_runs WHERE review > 0 AND seen_at IS NULL ORDER BY id DESC")
      .all() as Row[]
  ).map(fromRow);
}

export function markSeen(): void {
  openDb()
    .prepare("UPDATE autonomous_runs SET seen_at = ? WHERE review > 0 AND seen_at IS NULL")
    .run(new Date().toISOString());
}

function briefing(config: AutonomousAgent, trigger: AutonomousRun["trigger"], slot?: string): string {
  const params = Object.entries(config.params ?? {})
    .map(([key, value]) => `- ${key}: ${value}`)
    .join("\n");
  const previous = runsFor(config.agent, 20).find((r) => r.status === "ok")?.startedAt;
  return [
    trigger === "agenda"
      ? `Rodada automática agendada (${slot}). Ninguém está olhando esta conversa agora.`
      : "Rodada pedida agora pelo botão da aba Autônomos. A pessoa pode não estar olhando.",
    previous ? `Rodada anterior que terminou: ${previous}. Comece dali.` : "Não há rodada anterior concluída: considere as últimas 24 horas.",
    params ? `Parâmetros:\n${params}` : "",
    config.prompt,
    isOn("ferramentas")
      ? "Ao entrar em cada etapa, reporte com a ferramenta de passo (`mcp__run__step`): é dela que sai a " +
        "timeline que a pessoa acompanha na aba Autônomos. Rótulos curtos e concretos, como \"Li o canal: 3 ideias\"."
      : "",
    "Ferramentas fora da sua lista liberada esperam a aprovação da pessoa. Se ela não vier, siga sem e " +
      "registre no resumo. Termine com um resumo curto do que fez, do que travou e do que ficou pra ela. " +
      "Se deixou algo para ela revisar (rascunhos, PRs), a última linha é `REVISAR: N`, com N = quantos; " +
      "é ela que dispara o aviso no console.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export type TimelineItem = {
  at?: string;
  kind: "passo" | "despacho" | "ferramenta" | "aviso";
  text: string;
  /** The subagent that did it, when it was not the agent itself. */
  who?: string;
  count?: number;
};

const TIMELINE_MAX = 40;

const FRIENDLY: Record<string, string> = {
  slack_read_channel: "leu o canal",
  slack_read_thread: "leu uma thread",
  slack_get_reactions: "conferiu reações",
  slack_add_reaction: "reagiu no Slack",
  slack_send_message: "postou no Slack",
  Read: "leu código",
  Grep: "leu código",
  Glob: "leu código",
};

function describeTool(name: string, input: Record<string, unknown>): string {
  const short = name.split("__").pop() ?? name;
  if (FRIENDLY[short]) return FRIENDLY[short];
  if (name === "Edit" || name === "Write" || name === "MultiEdit") {
    const path = typeof input.file_path === "string" ? input.file_path.split("/").pop() : "";
    return `editou ${path}`;
  }
  if (name === "Bash" && typeof input.command === "string") {
    const command = input.command.split("\n")[0];
    return `rodou \`${command.length > 50 ? `${command.slice(0, 50)}…` : command}\``;
  }
  return short;
}

/**
 * What a run did, in a few lines, read from its transcript.
 *
 * The steps the agent reported with `run.step` are the timeline when there are
 * any, plus who it dispatched work to. Without them, its tool calls stand in,
 * consecutive repeats folded into one line, so the list is never empty just
 * because the agent forgot to narrate.
 */
export async function timeline(sessionId: string): Promise<TimelineItem[]> {
  const messages = (await readTranscript(sessionId)) as {
    type?: string;
    timestamp?: string;
    parent_tool_use_id?: string | null;
    message?: { content?: unknown };
  }[];
  const subagents = new Map<string, string>();
  const steps: TimelineItem[] = [];
  const tools: TimelineItem[] = [];

  for (const message of messages) {
    if (message.type !== "assistant" || !Array.isArray(message.message?.content)) continue;
    const who = message.parent_tool_use_id ? subagents.get(message.parent_tool_use_id) : undefined;
    for (const block of message.message.content as Record<string, unknown>[]) {
      if (block.type !== "tool_use" || typeof block.name !== "string") continue;
      const input = (block.input ?? {}) as Record<string, unknown>;
      const at = message.timestamp;

      if (block.name === RUN_TOOL) {
        steps.push({ at, kind: "passo", who, text: `${input.n}/${input.total} ${input.label}` });
        if (typeof input.warn === "string" && input.warn) steps.push({ at, kind: "aviso", who, text: input.warn });
        continue;
      }
      if (block.name === "Agent" || block.name === "Task") {
        const target = typeof input.subagent_type === "string" ? input.subagent_type : "subagente";
        if (typeof block.id === "string") subagents.set(block.id, target);
        const item: TimelineItem = {
          at,
          kind: "despacho",
          who,
          text: `chamou ${target}${typeof input.description === "string" ? `: ${input.description}` : ""}`,
        };
        steps.push(item);
        tools.push(item);
        continue;
      }

      const text = describeTool(block.name, input);
      const previous = tools[tools.length - 1];
      if (previous?.kind === "ferramenta" && previous.text === text && previous.who === who) {
        previous.count = (previous.count ?? 1) + 1;
      } else {
        tools.push({ at, kind: "ferramenta", who, text });
      }
    }
  }

  const chosen = steps.some((s) => s.kind === "passo") ? steps : tools;
  const waiting = [...live.values()]
    .find((l) => l.session.id === sessionId)
    ?.session.pendingPermissions()
    .map((p): TimelineItem => {
      const request = p as { toolName?: string; input?: unknown; agent?: string };
      const what = describeTool(request.toolName ?? "", (request.input ?? {}) as Record<string, unknown>);
      return { kind: "aviso", text: `esperando você aprovar: ${what}` };
    });
  return [...chosen.slice(-TIMELINE_MAX), ...(waiting ?? [])];
}

/** Conversations opened by a run: they live in the Autônomos tab, not in the conversation list. */
export function runSessionIds(): Set<string> {
  const rows = openDb().prepare("SELECT session_id FROM autonomous_runs WHERE session_id IS NOT NULL").all() as {
    session_id: string;
  }[];
  return new Set(rows.map((r) => r.session_id));
}

/** Who is running right now, by agent, so a second click does not start a twin. */
const live = new Map<string, { runId: number; session: AgentSession }>();

export function waitingOnYou(agent: string): boolean {
  const current = live.get(agent);
  return Boolean(current && current.session.pendingPermissions().length > 0);
}

export async function startRun(
  registry: SessionRegistry,
  config: AutonomousAgent,
  trigger: AutonomousRun["trigger"],
  slot?: string,
): Promise<AutonomousRun> {
  if (live.has(config.agent)) throw new Error(`${config.agent} já está rodando`);
  const agent = await getAgent(config.agent);
  if (!agent) throw new Error(`agente ${config.agent} não existe em ~/.claude/agents`);

  const now = new Date();
  const session = registry.create({
    agent,
    cwd: resolve((config.cwd ?? homedir()).replace(/^~(?=\/|$)/, homedir())),
    title: `${agent.displayName ?? agent.name} · rodada ${trigger === "agenda" ? "agendada" : "manual"}`,
    effort: "medium",
    teammates: await listAgents(),
    autoAllow: config.allow,
    permissionTimeoutMs: PERMISSION_WAIT_MS,
  });

  const { lastInsertRowid } = openDb()
    .prepare(
      "INSERT INTO autonomous_runs (agent, day, trigger, slot, session_id, status, started_at) VALUES (?, ?, ?, ?, ?, 'rodando', ?)",
    )
    .run(config.agent, localDay(now), trigger, slot ?? null, session.id, now.toISOString());
  const runId = Number(lastInsertRowid);
  live.set(config.agent, { runId, session });

  let failure: string | undefined;
  const onEvent = (event: ServerEvent) => {
    if (event.type === "error") failure = event.error;
    if (event.type === "closed" && live.get(config.agent)?.runId === runId) {
      done("interrompida", "a conversa foi fechada no meio");
    }
  };
  const done = (status: RunStatus, summary?: string) => {
    session.off("event", onEvent);
    session.off("settled", onSettled);
    live.delete(config.agent);
    finish(runId, status, summary);
  };
  const onSettled = () => {
    const replies = session.lastExchange().replies;
    const last = replies[replies.length - 1]?.text;
    done(failure ? "erro" : "ok", failure ?? last);
  };
  session.on("event", onEvent);
  session.once("settled", onSettled);

  session.send(briefing(config, trigger, slot));
  return runsFor(config.agent, 1)[0];
}

async function tick(registry: SessionRegistry): Promise<void> {
  if (!isOn("autonomos")) return;
  const now = new Date();
  const today = localDay(now);
  for (const config of readAutonomous()) {
    if (live.has(config.agent)) continue;
    const slot = dueSlot(config, now);
    if (!slot) continue;
    try {
      await startRun(registry, config, "agenda", slot);
      console.log(`[autonomos] ${config.agent} começou a rodada das ${slot} de ${today}`);
    } catch (error) {
      // Recorded as a run, so the tab says why this one did not happen and the
      // next tick does not try again every minute.
      openDb()
        .prepare(
          "INSERT INTO autonomous_runs (agent, day, trigger, slot, status, started_at, ended_at, summary) VALUES (?, ?, 'agenda', ?, 'erro', ?, ?, ?)",
        )
        .run(config.agent, today, slot, now.toISOString(), now.toISOString(), error instanceof Error ? error.message : String(error));
      console.error(`[autonomos] ${config.agent}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

export function scheduleAutonomous(registry: SessionRegistry): void {
  // A run still "rodando" from before a restart has no session behind it anymore.
  openDb()
    .prepare(
      "UPDATE autonomous_runs SET status = 'interrompida', ended_at = ?, summary = COALESCE(summary, 'o console reiniciou no meio') WHERE status = 'rodando'",
    )
    .run(new Date().toISOString());

  const safeTick = () => void tick(registry).catch((e) => console.error(`[autonomos] ${e instanceof Error ? e.message : e}`));
  setTimeout(safeTick, 30_000).unref();
  setInterval(safeTick, 60_000).unref();
}
