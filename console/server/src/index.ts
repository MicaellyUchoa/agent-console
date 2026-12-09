import { copyFileSync, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import cors from "cors";
import express from "express";
import { WebSocketServer, type WebSocket } from "ws";
import { listSessions, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { addSpecialty, getAgent, listAgents } from "./agents.js";
import { ask, recentText, type AsideExchange } from "./aside.js";
import {
  addFromBoard,
  boardEvents,
  BoardError,
  confirmTask,
  currentBoard,
  dropTask,
  linkSession,
  pastBoards,
  pauseTask,
  reopenTask,
  reportTask,
  setTaskLane,
  setTaskRefs,
  startTask,
  updateTask,
  type Board,
} from "./board.js";
import { pinnedSessions, searchSessions, setPinned, usageFor } from "./db.js";
import { refreshCards, smartSearch } from "./smart-search.js";
import { loadConsoleSkills } from "./skills.js";
import { reindexKnowledge } from "./knowledge.js";
import { scheduleNotices } from "./notices.js";
import {
  markSeen,
  nextRun,
  pendingReviews,
  readAutonomous,
  runById,
  runsFor,
  scheduleAutonomous,
  setEnabled,
  startRun,
  timeline,
  waitingOnYou,
  runSessionIds,
} from "./autonomous.js";
import { watchRequests } from "./requests.js";
import { featureStates, isOn, setFeature } from "./features.js";
import { readProfile, saveProfile } from "./profile.js";
import { suggestAgents } from "./suggest.js";
import {
  declineShare,
  installRepoCharacter,
  previewShare,
  publishShare,
  setGithubTarget,
  shareState,
  similarCharacters,
  type ShareRequest,
} from "./publish.js";
import { transcribe, VoiceError, voiceStatus } from "./voice.js";
import { MAX_PAGE_BYTES, snapshotFor, snapshotName } from "./page-tools.js";
import { PAGES } from "./paths.js";
import {
  SessionRegistry,
  subjectFor,
  type FileInput,
  type ImageInput,
  type ServerEvent,
} from "./session.js";
import {
  ensureStore,
  findAvatar,
  isImageMediaType,
  listStored,
  patchMeta,
  readMeta,
  readTranscript,
  readWindow,
  removeAvatar,
  removeMessages,
  removeStored,
  writeAvatar,
  UPLOADS,
} from "./store.js";

const PORT = Number(process.env.PORT ?? 4317);
const registry = new SessionRegistry();

const app = express();
app.use(cors());
// Avatars arrive as data URLs; the client downscales first, so this is slack,
// not an invitation.
app.use(express.json({ limit: "12mb" }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/agents", async (_req, res) => {
  res.json(await listAgents());
});

const markRuns = <T extends { id: string }>(list: T[]) => {
  const runs = runSessionIds();
  return list.map((s) => (runs.has(s.id) ? { ...s, autonomous: true } : s));
};

app.get("/api/sessions", (_req, res) => {
  res.json(markRuns(registry.list()));
});

/**
 * Full-text search across every stored conversation — the one question the
 * transcript files could never answer.
 */
app.get("/api/search", (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length < 2) {
    res.json([]);
    return;
  }
  // FTS5 treats punctuation as operators; a person typing in a search box is
  // not writing a query language, so quote it into a phrase match.
  const phrase = `"${q.replace(/"/g, '""')}"`;
  res.json(searchSessions(phrase));
});

/**
 * Find a conversation by describing it — see `smart-search.ts`. A model call
 * per search, so the client asks for it on Enter rather than per keystroke.
 */
app.get("/api/smart-search", async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length < 3) {
    res.json([]);
    return;
  }
  if (!isOn("busca-inteligente")) {
    res.status(409).json({ error: "busca inteligente desligada nos Ajustes" });
    return;
  }
  try {
    res.json(await smartSearch(q.slice(0, 500)));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

/**
 * What this conversation actually cost, and what the cache saved. Reads from
 * the database, so it answers the same for a live session and an archived one.
 */
app.get("/api/sessions/:id/usage", (req, res) => {
  res.json(usageFor(req.params.id));
});

/**
 * How full this conversation's context is. Only a live session can answer:
 * the number comes from the running query, not from anything on disk.
 */
app.get("/api/sessions/:id/context", async (req, res) => {
  const session = registry.get(req.params.id);
  if (!session) {
    res.status(404).json({ error: "no such session" });
    return;
  }
  res.json((await session.context()) ?? null);
});

/**
 * How much of the plan's rate-limit windows is spent.
 *
 * The quota belongs to the account, not to any one conversation — but the
 * figure only comes from a running query, so this asks whichever agent happens
 * to be alive. With nothing running there is nobody to ask.
 */
app.get("/api/limits", async (_req, res) => {
  for (const summary of registry.list()) {
    const limits = await registry.get(summary.id)?.limits();
    if (limits) {
      res.json({ available: true, ...limits });
      return;
    }
  }
  res.json({ available: false, reason: registry.list().length ? "unsupported" : "no-agent" });
});

/**
 * The task board. Global, so it hangs off no session: the bar is above the
 * conversation list and has to answer with nothing open at all.
 */
app.get("/api/board", (_req, res) => {
  res.json(currentBoard() ?? null);
});

/**
 * Lists already closed, newest first.
 *
 * Nothing here is ever deleted — a board is closed when the next one is
 * written, never dropped — so this is the whole record of what past days cost.
 * It answers on demand rather than riding along with `/api/board`, because the
 * bar above the conversations only ever draws the open one.
 */
app.get("/api/board/history", (req, res) => {
  const raw = req.query.limit;
  const limit = typeof raw === "string" && /^\d+$/.test(raw) ? Math.min(Number(raw), 100) : 20;
  res.json(pastBoards(limit));
});

/**
 * The buttons on the bar. Confirming is here as well as in the tools because
 * this is the shortest path to the one act the board reserves for a person —
 * a click, with no agent in the middle to interpret it.
 */
function boardAction(name: string, run: (id: number) => Board) {
  app.post(`/api/board/tasks/:id/${name}`, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: "id inválido" });
      return;
    }
    try {
      res.json(run(id));
    } catch (error) {
      // A BoardError is the caller asking for something the board won't do —
      // a 400, with the sentence the store already wrote for a human.
      const known = error instanceof BoardError;
      res.status(known ? 400 : 500).json({
        error: known ? error.message : error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/** The same 400-for-a-BoardError shape, for the routes that are not one-click actions. */
function boardReply(res: express.Response, run: () => unknown): void {
  try {
    res.json(run());
  } catch (error) {
    const known = error instanceof BoardError;
    res.status(known ? 400 : 500).json({
      error: known ? error.message : error instanceof Error ? error.message : String(error),
    });
  }
}

/** The catalog of optional features, with what you chose and what is actually running. */
app.get("/api/features", (_req, res) => {
  res.json(featureStates());
});

app.put("/api/features/:id", (req, res) => {
  try {
    res.json(setFeature(req.params.id, req.body?.on === true));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

const fail = (res: express.Response, error: unknown, status = 400) =>
  res.status(status).json({ error: error instanceof Error ? error.message : String(error) });

/** Agents that run on a schedule, each with its next run and the last ones. See `autonomous.ts`. */
app.get("/api/autonomos", (_req, res) => {
  res.json(
    readAutonomous().map((config) => ({
      config,
      next: nextRun(config),
      waiting: waitingOnYou(config.agent),
      runs: runsFor(config.agent, 10),
    })),
  );
});

/** Runs that left something for you to review, not yet seen. Polled by the app for its notices. */
app.get("/api/autonomos/pending", (_req, res) => {
  res.json(pendingReviews());
});

app.post("/api/autonomos/seen", (_req, res) => {
  markSeen();
  res.json({ ok: true });
});

/** What a run did, step by step, for the tab. Read from the transcript, so it works mid-run. */
app.get("/api/autonomos/runs/:id/timeline", async (req, res) => {
  const run = runById(Number(req.params.id));
  if (!run?.sessionId) {
    res.status(404).json({ error: "rodada sem conversa" });
    return;
  }
  res.json(await timeline(run.sessionId));
});

app.post("/api/autonomos/:agent/run", async (req, res) => {
  const config = readAutonomous().find((a) => a.agent === req.params.agent);
  if (!config) {
    res.status(404).json({ error: `${req.params.agent} não está em autonomos.json` });
    return;
  }
  try {
    res.status(201).json(await startRun(registry, config, "manual"));
  } catch (error) {
    fail(res, error, 409);
  }
});

app.put("/api/autonomos/:agent/enabled", (req, res) => {
  try {
    setEnabled(req.params.agent, req.body?.on === true);
    res.json({ ok: true });
  } catch (error) {
    fail(res, error, 404);
  }
});

/** Who uses this console and how they like answers. Never leaves the machine. */
app.get("/api/profile", (_req, res) => {
  res.json(readProfile());
});

app.put("/api/profile", (req, res) => {
  const before = readProfile().pastaConhecimento;
  const profile = saveProfile(req.body ?? {});
  if (profile.pastaConhecimento !== before) void reindexKnowledge().catch(() => undefined);
  res.json(profile);
});

/** The characters best suited to a subject, best first, for a new conversation. */
app.post("/api/agents/suggest", async (req, res) => {
  const subject = typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
  if (!subject) return fail(res, new Error("escreva o assunto"));
  try {
    res.json(await suggestAgents(subject, readProfile().ocultos ?? []));
  } catch (error) {
    fail(res, error, 502);
  }
});

/** Characters that already do what you are about to create, yours and the team's. */
app.post("/api/agents/similar", async (req, res) => {
  const description = typeof req.body?.description === "string" ? req.body.description.trim() : "";
  if (!description) return fail(res, new Error("descreva a função do personagem"));
  res.json(await similarCharacters(description));
});

/** One more thing an existing character does, instead of a new character for it. */
app.post("/api/agents/:name/specialty", async (req, res) => {
  try {
    await addSpecialty(req.params.name, String(req.body?.specialty ?? ""));
    res.json(await listAgents());
  } catch (error) {
    fail(res, error);
  }
});

app.post("/api/agents/install", async (req, res) => {
  try {
    await installRepoCharacter(String(req.body?.name ?? ""));
    res.json(await listAgents());
  } catch (error) {
    fail(res, error);
  }
});

/** A conversation with the character maker, already told what to create. */
app.post("/api/agents/create", async (req, res) => {
  const description = typeof req.body?.description === "string" ? req.body.description.trim() : "";
  const roster = await listAgents();
  const maker = roster.find((a) => a.name === "chapeuseletor");
  if (!maker) return fail(res, new Error("o Chapéu Seletor não está instalado nesta máquina"), 404);
  const session = registry.create({ agent: maker, cwd: homedir(), title: "Novo personagem", teammates: roster });
  session.send(
    `Quero criar um personagem novo.${description ? `\n\nFunção: ${description}` : ""}\n\n` +
      "Já conferi os personagens parecidos que eu tenho e nenhum serve. Conduza a criação.",
  );
  res.status(201).json(session.summary());
});

/** What can be shared on GitHub, what already was, and what is new enough to ask about. */
app.get("/api/share", async (_req, res) => {
  res.json(await shareState());
});

app.put("/api/share/target", (req, res) => {
  try {
    res.json(setGithubTarget(String(req.body?.repo ?? ""), String(req.body?.branch ?? "")));
  } catch (error) {
    fail(res, error);
  }
});

app.post("/api/share/decline", (req, res) => {
  declineShare(String(req.body?.kind ?? ""), String(req.body?.id ?? ""));
  res.json({ ok: true });
});

const shareRequest = (body: unknown): ShareRequest => {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    codigo: b.codigo === true,
    personagens: Array.isArray(b.personagens) ? b.personagens.filter((n): n is string => typeof n === "string") : [],
    textos:
      b.textos && typeof b.textos === "object"
        ? Object.fromEntries(Object.entries(b.textos).filter((e): e is [string, string] => typeof e[1] === "string"))
        : undefined,
  };
};

app.post("/api/share/preview", async (req, res) => {
  try {
    res.json(await previewShare(shareRequest(req.body)));
  } catch (error) {
    fail(res, error);
  }
});

app.post("/api/share/publish", async (req, res) => {
  try {
    res.json(await publishShare(shareRequest(req.body)));
  } catch (error) {
    fail(res, error);
  }
});

/** A card added from the kanban. */
app.post("/api/board/tasks", (req, res) => {
  const { title, note } = req.body ?? {};
  if (typeof title !== "string" || !title.trim()) {
    res.status(400).json({ error: "a tarefa precisa de um título" });
    return;
  }
  boardReply(res, () =>
    addFromBoard({ title: title.trim(), note: typeof note === "string" && note.trim() ? note.trim() : undefined }),
  );
});

app.patch("/api/board/tasks/:id", (req, res) => {
  const id = Number(req.params.id);
  const { title, note } = req.body ?? {};
  boardReply(res, () =>
    updateTask(id, {
      title: typeof title === "string" ? title : undefined,
      note: typeof note === "string" ? note : undefined,
    }),
  );
});

/** Detailed kanban: Spike/Blocked lane and branches/links on a card. */
app.post("/api/board/tasks/:id/lane", (req, res) => {
  if (!isOn("kanban-detalhado")) {
    res.status(404).json({ error: "kanban detalhado desligado nos Ajustes" });
    return;
  }
  const lane = (req.body ?? {}).lane;
  boardReply(res, () => setTaskLane(Number(req.params.id), lane === "todo" || lane == null ? null : lane));
});

app.put("/api/board/tasks/:id/refs", (req, res) => {
  if (!isOn("kanban-detalhado")) {
    res.status(404).json({ error: "kanban detalhado desligado nos Ajustes" });
    return;
  }
  const { branches, links } = req.body ?? {};
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 10) : undefined;
  boardReply(res, () => setTaskRefs(Number(req.params.id), { branches: strings(branches), links: strings(links) }));
});

/**
 * "Pedir ajuda": a group conversation about one task, with the agents you
 * picked, already asked to dig in.
 *
 * Opened with the task's own title as its subject — no side model asked to
 * name it — and the first message asks for a short, no-action first round:
 * each agent says what it would look at, risks and a first step, the later
 * ones building on the earlier. That keeps the opening of a task to a few
 * cheap turns, and the expensive work starts only when you say which way.
 */
app.post("/api/board/tasks/:id/kickoff", async (req, res) => {
  const id = Number(req.params.id);
  const { agents: names, cwd, message } = req.body ?? {};
  const task = currentBoard()?.tasks.find((t) => t.id === id);
  if (!task) {
    res.status(404).json({ error: `tarefa ${id} não está no quadro` });
    return;
  }
  const roster = await listAgents();
  const picked = (Array.isArray(names) ? names : [])
    .map((name) => roster.find((a) => a.name === name))
    .filter((a): a is NonNullable<typeof a> => a !== undefined);
  if (picked.length === 0) {
    res.status(400).json({ error: "escolha pelo menos um agente" });
    return;
  }

  const session = registry.create({
    agent: picked[0],
    cwd: resolve(typeof cwd === "string" && cwd.trim() ? cwd : homedir()),
    title: task.title,
    preview: task.title.slice(0, 100),
    effort: "medium",
    teammates: roster,
  });
  linkSession(id, session.id);
  if (task.status === "todo") {
    try {
      startTask(id, picked[0].displayName ?? picked[0].name);
    } catch {
      /* a task that cannot start still gets its conversation */
    }
  }

  const extra = typeof message === "string" && message.trim() ? `\n\nDa pessoa: ${message.trim()}` : "";
  session.send(
    `${picked.map((a) => `@${a.name}`).join(" ")}\n\n` +
      `Tarefa #${task.id} do quadro: ${task.title}` +
      (task.note ? `\n${task.note}` : "") +
      extra +
      "\n\nPrimeira rodada, para aprofundar antes de executar: cada um, pela sua especialidade, diga em " +
      "poucas linhas o que precisa ser entendido, os riscos e o primeiro passo que sugere. Não execute " +
      "nada ainda. Quem falar depois complementa quem falou antes, sem repetir.",
  );
  res.status(201).json(session.summary());
});

boardAction("confirm", confirmTask);
boardAction("pause", pauseTask);
boardAction("report", (id) => reportTask(id, "você"));
boardAction("start", startTask);
boardAction("reopen", reopenTask);
boardAction("drop", dropTask);

app.post("/api/sessions", async (req, res) => {
  const { agent: agentName, cwd, permissionMode, resume, conversation } = req.body ?? {};

  // Waking a conversation back up: same id, same transcript, new agent behind
  // it. The conversation is the durable thing; agents come and go. The new
  // agent starts blank — a divider in the transcript says where that happened.
  if (typeof conversation === "string") {
    const alive = registry.get(conversation);
    if (alive) {
      res.json(alive.summary());
      return;
    }

    const meta = await readMeta(conversation);
    if (!meta) {
      res.status(404).json({ error: "no such conversation" });
      return;
    }
    const previous = await getAgent(meta.agent);
    if (!previous) {
      res.status(404).json({ error: `unknown agent: ${meta.agent}` });
      return;
    }

    // Everyone who was in the room comes back with it. Nobody starts until
    // called; each one catches up on recent talk and gets a pointer to the
    // rest, instead of the whole history up front.
    const roster = await listAgents();
    const participants = (meta.participants ?? [])
      .map((name) => roster.find((a) => a.name === name))
      .filter((a): a is NonNullable<typeof a> => a !== undefined);

    const woken = registry.create({
      agent: previous,
      cwd: meta.cwd,
      permissionMode: meta.permissionMode,
      effort: meta.effort,
      id: meta.id,
      createdAt: meta.createdAt,
      title: meta.title,
      preview: meta.preview,
      topicStatus: meta.topicStatus,
      lastActivityAt: meta.lastActivityAt,
      restore: (await readTranscript(meta.id)) as SDKMessage[],
      participants,
      lastSpeaker: meta.lastSpeaker,
      teammates: roster,
    });
    res.status(201).json(woken.summary());
    return;
  }

  if (typeof agentName !== "string") {
    res.status(400).json({ error: "`agent` is required" });
    return;
  }
  const agent = await getAgent(agentName);
  if (!agent) {
    res.status(404).json({ error: `unknown agent: ${agentName}` });
    return;
  }

  const session = registry.create({
    agent,
    cwd: resolve(typeof cwd === "string" && cwd.trim() ? cwd : homedir()),
    permissionMode,
    resume: typeof resume === "string" ? resume : undefined,
    teammates: await listAgents(),
  });
  res.status(201).json(session.summary());
});

/**
 * A person's own read on a topic: still active, or parked for now. Works the
 * same whether an agent is attached (updates the live session, which keeps
 * talking) or not (patches the file directly) — see `TopicStatus` in
 * `session.ts`. Separate from ending or deleting a conversation: this never
 * touches whether an agent is behind it.
 */
/** Whether the mic button can work on this machine, and why not when it can't. */
app.get("/api/voice", (_req, res) => {
  res.json(isOn("voz") ? voiceStatus() : { available: false, reason: "voz desligada nos Ajustes" });
});

/** A recording from the mic, back as text. Raw body: the browser's webm/opus as-is. */
app.post("/api/transcribe", express.raw({ type: () => true, limit: "25mb" }), async (req, res) => {
  if (!isOn("voz")) {
    res.status(409).json({ error: "voz desligada nos Ajustes" });
    return;
  }
  try {
    res.json({ text: await transcribe(req.body as Buffer) });
  } catch (error) {
    const known = error instanceof VoiceError;
    res.status(known ? 400 : 500).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

/** Conversations pinned to the top of the list, oldest pin first. */
app.get("/api/pins", (_req, res) => {
  res.json(pinnedSessions());
});

app.post("/api/sessions/:id/pin", (req, res) => {
  const pinned = (req.body ?? {}).pinned;
  if (typeof pinned !== "boolean") {
    res.status(400).json({ error: "expected `pinned` as a boolean" });
    return;
  }
  res.json(setPinned(req.params.id, pinned));
});

app.post("/api/sessions/:id/topic-status", async (req, res) => {
  const status = (req.body ?? {}).topicStatus;
  if (status !== "active" && status !== "waiting") {
    res.status(400).json({ error: 'expected `topicStatus` of "active" or "waiting"' });
    return;
  }

  const live = registry.get(req.params.id);
  if (live) {
    live.setTopicStatus(status);
    res.json(live.summary());
    return;
  }

  const updated = await patchMeta(req.params.id, { topicStatus: status });
  if (!updated) {
    res.status(404).json({ error: "no such conversation" });
    return;
  }
  res.json(updated);
});

/**
 * Ask again for the "Projeto X" label — for a conversation from before it
 * existed, or whose first attempt never landed. Works the same whether an
 * agent is attached (recomputes on the live session, which broadcasts) or
 * not (computes here and patches the file directly) — see `topic-status`
 * above, same shape.
 */
app.post("/api/sessions/:id/subject", async (req, res) => {
  const live = registry.get(req.params.id);
  if (live) {
    live.recomputeSubject();
    res.json(live.summary());
    return;
  }

  const meta = await readMeta(req.params.id);
  if (!meta) {
    res.status(404).json({ error: "no such conversation" });
    return;
  }
  if (!meta.title) {
    res.json(meta);
    return;
  }
  const label = await subjectFor(meta.title);
  if (!label) {
    res.json(meta);
    return;
  }
  res.json((await patchMeta(req.params.id, { preview: label })) ?? meta);
});

/** Name the conversation's subject yourself — what the list shows. */
app.post("/api/sessions/:id/rename", async (req, res) => {
  const subject = typeof req.body?.subject === "string" ? req.body.subject.trim().slice(0, 100) : "";
  if (!subject) {
    res.status(400).json({ error: "o assunto não pode ficar vazio" });
    return;
  }
  const live = registry.get(req.params.id);
  if (live) {
    live.rename(subject);
    res.json(live.summary());
    return;
  }
  const updated = await patchMeta(req.params.id, { preview: subject });
  if (!updated) {
    res.status(404).json({ error: "no such conversation" });
    return;
  }
  res.json(updated);
});

/**
 * Side question about a selected passage — see `aside.ts`. Streams plain text
 * and never touches the conversation: not the transcript, the socket or the
 * SDK session. Works on live and sleeping conversations.
 */
app.post("/api/sessions/:id/aside", async (req, res) => {
  if (!isOn("pergunta-lateral")) {
    res.status(409).json({ error: "pergunta lateral desligada nos Ajustes" });
    return;
  }
  const { quote, question, thread } = req.body ?? {};
  if (typeof quote !== "string" || !quote.trim() || typeof question !== "string" || !question.trim()) {
    res.status(400).json({ error: "`quote` e `question` são obrigatórios" });
    return;
  }
  const history: AsideExchange[] = Array.isArray(thread)
    ? thread.filter((t) => typeof t?.question === "string" && typeof t?.answer === "string").slice(-10)
    : [];

  const live = registry.get(req.params.id);
  const meta = live?.summary() ?? (await readMeta(req.params.id));
  const agent = live?.agent ?? (meta && (await getAgent(meta.agent)));
  if (!meta || !agent) {
    res.status(404).json({ error: "no such conversation" });
    return;
  }
  const transcript = live ? live.tail(6).messages : await readTranscript(meta.id);

  // `res` and not `req`: with the body already read, the request's close fires at once.
  const abort = new AbortController();
  res.on("close", () => abort.abort());

  res.status(200).setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.flushHeaders();
  try {
    for await (const chunk of ask({
      agent,
      cwd: meta.cwd,
      effort: meta.effort,
      sdkSessionId: meta.sdkSessionId,
      recent: recentText(transcript),
      quote: quote.slice(0, 20_000),
      question: question.slice(0, 4_000),
      thread: history,
      signal: abort.signal,
    })) {
      res.write(chunk);
    }
  } catch (error) {
    if (!abort.signal.aborted) {
      res.write(`\n\n⚠ ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  res.end();
});

app.delete("/api/sessions/:id", (req, res) => {
  if (!registry.remove(req.params.id)) {
    res.status(404).json({ error: "no such session" });
    return;
  }
  res.status(204).end();
});

/**
 * Conversations this console has kept. Anything still live is served from the
 * registry instead, so a session never shows up twice.
 */
app.get("/api/history", async (_req, res) => {
  const live = new Set(registry.list().map((s) => s.id));
  res.json(markRuns((await listStored()).filter((s) => !live.has(s.id))));
});

/**
 * A window onto a conversation, not the whole thing.
 *
 * Opening a chat used to ship the entire transcript — 8 MB and five thousand
 * messages on the longest one here — so the browser parsed all of it, laid all
 * of it out, and the view scrolled through the lot on its way to the bottom.
 * The end is what you asked for; `before` walks back a page at a time when you
 * want more.
 *
 * The envelope is what makes it safe: `offset` says where the slice begins, and
 * deleting a message is "remove line N" against the file.
 */
app.get("/api/history/:id/messages", async (req, res) => {
  const raw = req.query.before;
  const before = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : undefined;
  res.json(await readWindow(req.params.id, { before }));
});

/**
 * Delete individual messages to reclaim space. Only the console's copy — the
 * agent's own context is the SDK's and stays as it was.
 */
app.delete("/api/history/:id/messages", async (req, res) => {
  const raw = (req.body ?? {}).indices;
  const indices = Array.isArray(raw)
    ? raw.filter((n): n is number => Number.isInteger(n) && n >= 0)
    : [];
  if (indices.length === 0) {
    res.status(400).json({ error: "expected `indices` with at least one message" });
    return;
  }
  // The store refuses a malformed id anyway; saying so beats reporting that
  // zero messages were removed as if that were a success.
  if (!(await readMeta(req.params.id))) {
    res.status(404).json({ error: "no such conversation" });
    return;
  }

  // Memory first: a live session replays from it, and losing the disk write
  // would be recoverable while a stale replay would silently undo the delete.
  registry.get(req.params.id)?.forget(indices);
  res.json(await removeMessages(req.params.id, indices));
});

app.delete("/api/history/:id", async (req, res) => {
  res.status((await removeStored(req.params.id)) ? 204 : 400).end();
});

// Images pulled out of transcripts, and whatever the user attached.
app.use("/api/uploads", express.static(UPLOADS, { immutable: true, maxAge: "1y" }));

/**
 * A page an agent published, for the frame that shows it in the conversation.
 *
 * `path` is a key here, not a filesystem path: it is hashed to find the snapshot
 * under `PAGES`, and nothing outside that directory can be named. So there is no
 * traversal to filter and no way to turn this route into a file reader.
 *
 * The CSP is what makes it safe to let the page run its own scripts, and
 * `connect-src 'none'` is the line that matters: this server has no
 * authentication, its API starts agents on this machine, and `cors()` would
 * cheerfully answer a request coming from inside a frame. A page that cannot
 * open a connection cannot reach any of that. `sandbox` (here and on the
 * iframe) puts the document on an opaque origin, so it also cannot touch the
 * console around it.
 */
app.get("/api/page", (req, res) => {
  const path = typeof req.query.path === "string" ? req.query.path : "";
  if (!path) {
    res.status(400).type("text/plain").send("path ausente");
    return;
  }

  const snapshot = snapshotFor(path);
  if (!existsSync(snapshot)) {
    res
      .status(404)
      .type("text/plain")
      .send("Página não encontrada. Peça ao agente para publicar de novo (show_page).");
    return;
  }

  // Refresh from the source when it is still there and newer.
  //
  // The snapshot exists so a card survives the file being regenerated or
  // deleted — not so it freezes an old render. Without this the card kept
  // serving the version captured at publish time while the file on disk
  // improved, and the "Recarregar" button promised a freshness it could not
  // deliver. Source gone or unreadable: the snapshot is exactly what that is
  // for, so this stays silent.
  //
  // Only a path that was already published has a snapshot, so this never reads
  // a file the tool did not vet.
  try {
    const source = statSync(path);
    if (
      source.isFile() &&
      source.size <= MAX_PAGE_BYTES &&
      source.mtimeMs > statSync(snapshot).mtimeMs
    ) {
      copyFileSync(path, snapshot);
    }
  } catch {
    /* fonte sumiu ou ilegível — serve o snapshot */
  }

  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'none'",
      // Generated workspaces are inline script and inline style by nature; both
      // are declawed by the two directives below.
      "script-src 'unsafe-inline' 'unsafe-eval'",
      "style-src 'unsafe-inline'",
      "img-src data: blob:",
      "font-src data:",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "sandbox allow-scripts",
    ].join("; "),
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  // By name under a root, not by absolute path: `sendFile` rejects any segment
  // that starts with a dot, and this whole store lives under `~/.agent-console`.
  res.type("text/html").sendFile(snapshotName(path), { root: PAGES }, (error) => {
    if (error && !res.headersSent) res.status(500).type("text/plain").send("Falha ao ler a página.");
  });
});

app.get("/api/avatars/:agent", async (req, res) => {
  const avatar = await findAvatar(req.params.agent);
  if (!avatar) {
    res.status(404).end();
    return;
  }
  // The store lives under a dotted directory; `send` hides those by default.
  res.type(avatar.mediaType).sendFile(avatar.path, { dotfiles: "allow" });
});

app.put("/api/avatars/:agent", async (req, res) => {
  const dataUrl = (req.body ?? {}).dataUrl;
  const match =
    typeof dataUrl === "string" ? /^data:([\w/+.-]+);base64,(.+)$/s.exec(dataUrl) : null;
  if (!match || !isImageMediaType(match[1])) {
    res.status(400).json({ error: "expected `dataUrl` with a png, jpeg, webp or gif payload" });
    return;
  }
  await writeAvatar(req.params.agent, match[1], Buffer.from(match[2], "base64"));
  res.status(204).end();
});

app.delete("/api/avatars/:agent", async (req, res) => {
  await removeAvatar(req.params.agent);
  res.status(204).end();
});

/** Transcripts the CLI/SDK already wrote to disk, for resuming past work. */
app.get("/api/past-sessions", async (req, res) => {
  const dir = typeof req.query.cwd === "string" ? resolve(req.query.cwd) : undefined;
  try {
    res.json(await listSessions({ dir, limit: 25 }));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

/** Text attachments off the socket. Inlined into the turn, so bounded on size. */
const MAX_FILE_CHARS = 64 * 1024;

function readFiles(value: unknown): FileInput[] {
  if (!Array.isArray(value)) return [];
  const files: FileInput[] = [];
  for (const entry of value.slice(0, 8)) {
    const { name, text } = (entry ?? {}) as { name?: unknown; text?: unknown };
    if (typeof text !== "string" || !text.trim()) continue;
    files.push({
      name: typeof name === "string" && name.trim() ? name : "arquivo.txt",
      text: text.slice(0, MAX_FILE_CHARS),
    });
  }
  return files;
}

/** Attachments off the socket, keeping only what the API will actually accept. */
function readImages(value: unknown): ImageInput[] {
  if (!Array.isArray(value)) return [];
  const images: ImageInput[] = [];
  for (const entry of value.slice(0, 8)) {
    const { mediaType, data } = (entry ?? {}) as { mediaType?: unknown; data?: unknown };
    if (typeof mediaType !== "string" || typeof data !== "string") continue;
    if (!isImageMediaType(mediaType)) continue;
    images.push({ mediaType, data });
  }
  return images;
}

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

// A silent socket (agent thinking, laptop asleep) gets dropped along the way;
// the ping keeps it alive and ends half-open ones still subscribed to a session.
const HEARTBEAT_MS = 30_000;
// Tells the client to stop reconnecting: the conversation is gone.
const SESSION_GONE = 4404;
type Tracked = WebSocket & { isAlive?: boolean };

const heartbeat = setInterval(() => {
  for (const client of wss.clients as Set<Tracked>) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, HEARTBEAT_MS);
heartbeat.unref();
wss.on("close", () => clearInterval(heartbeat));

/**
 * Everyone listening, regardless of which conversation they have open.
 *
 * Every other event in this server belongs to one session and rides that
 * session's socket. The board belongs to none of them: a task confirmed by an
 * agent in one conversation has to move the bar of someone reading another. So
 * it is announced to all sockets, carrying no payload — the client refetches,
 * which keeps one source of truth for what the board is.
 */
const listeners = new Set<(event: { type: string }) => void>();

boardEvents.on("changed", () => {
  for (const listener of listeners) listener({ type: "board" });
});

wss.on("connection", (socket: WebSocket, request) => {
  const tracked = socket as Tracked;
  tracked.isAlive = true;
  socket.on("pong", () => {
    tracked.isAlive = true;
  });

  const url = new URL(request.url ?? "/", "http://localhost");
  const sessionId = url.searchParams.get("session");
  const session = sessionId ? registry.get(sessionId) : undefined;

  if (!session) {
    socket.send(JSON.stringify({ type: "error", error: "unknown session" }));
    socket.close(SESSION_GONE, "unknown session");
    return;
  }

  const send = (event: ServerEvent | { type: string; [k: string]: unknown }) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
  };

  // Catch a late-joining client up: summary, the tail of the conversation, then
  // anything the agent is currently blocked on. `history` goes first and says
  // where the replay starts — without it the client would read these messages as
  // positions 0..n and delete by the wrong line number.
  send({ type: "session", session: session.summary() });
  const tail = session.tail();
  send({ type: "history", offset: tail.offset, total: tail.total });
  for (const message of tail.messages) send({ type: "message", message });
  for (const pending of session.pendingPermissions()) send(pending);
  send({ type: "state", state: session.summary().state });

  const onEvent = (event: ServerEvent) => send(event);
  session.on("event", onEvent);
  listeners.add(send);

  socket.on("message", async (raw) => {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw.toString());
    } catch {
      send({ type: "error", error: "malformed message" });
      return;
    }

    try {
      switch (payload.type) {
        case "prompt": {
          const text = typeof payload.text === "string" ? payload.text : "";
          const images = readImages(payload.images);
          const files = readFiles(payload.files);
          if (!text.trim() && images.length === 0 && files.length === 0) {
            send({ type: "error", error: "prompt requires `text`, an image or a file" });
            return;
          }
          session.send(text, images, files);
          break;
        }
        case "interrupt":
          await session.interrupt();
          break;
        case "permission_response": {
          const { id, behavior } = payload as { id?: string; behavior?: string };
          if (typeof id !== "string") {
            send({ type: "error", error: "permission_response requires `id`" });
            return;
          }
          // An answered `AskUserQuestion` comes back as allow + `updatedInput`
          // carrying the answers. Any other tool sends no `updatedInput`, and
          // the SDK then runs the call with the input it already had.
          const raw = payload.updatedInput;
          const updatedInput =
            raw && typeof raw === "object" && !Array.isArray(raw)
              ? (raw as Record<string, unknown>)
              : undefined;
          const result =
            behavior === "allow"
              ? ({ behavior: "allow", ...(updatedInput ? { updatedInput } : {}) } as const)
              : ({
                  behavior: "deny",
                  message:
                    typeof payload.message === "string" && payload.message
                      ? payload.message
                      : "Denied by the user.",
                } as const);
          if (!session.resolvePermission(id, result)) {
            send({ type: "error", error: "permission request is no longer pending" });
          }
          break;
        }
        case "set_effort": {
          const effort = payload.effort;
          if (typeof effort !== "string") {
            send({ type: "error", error: "set_effort requires `effort`" });
            return;
          }
          session.setEffort(effort as never);
          send({ type: "session", session: session.summary() });
          break;
        }
        case "set_permission_mode": {
          const mode = payload.mode;
          if (typeof mode !== "string") {
            send({ type: "error", error: "set_permission_mode requires `mode`" });
            return;
          }
          await session.setPermissionMode(mode as never);
          send({ type: "session", session: session.summary() });
          break;
        }
        default:
          send({ type: "error", error: `unknown message type: ${String(payload.type)}` });
      }
    } catch (error) {
      send({ type: "error", error: error instanceof Error ? error.message : String(error) });
    }
  });

  socket.on("close", () => {
    session.off("event", onEvent);
    listeners.delete(send);
  });
});

await ensureStore();

// Refresh the knowledge index in the background at startup: a memory written
// or a tool saved during the last session should be findable in this one,
// without anyone remembering to run a command. Never blocks the server —
// a failed index is a degraded search, not a dead console.
void reindexKnowledge()
  .then(({ indexed, undocumented }) => {
    console.log(
      `[knowledge] ${indexed} documento(s) indexado(s)` +
        (undocumented.length ? ` · ${undocumented.length} ferramenta(s) sem descrição` : ""),
    );
  })
  .catch((error) => {
    console.error(`[knowledge] indexação falhou: ${error instanceof Error ? error.message : error}`);
  });

// The one thing the console says without being asked: work that stopped moving.
// Ticks from here rather than from cron because only this process knows whether
// the conversation it writes to is live — see `notices.ts`.
scheduleNotices(registry);

// Agents with a time of day and no chat. See `autonomous.ts`.
scheduleAutonomous(registry);

// What a conversation asks of you becomes a task linked to it. See `requests.ts`.
watchRequests(registry);

// Cards for the smart search: written in the background at boot, then kept up
// as conversations grow. Only missing and stale ones cost anything, so the
// periodic pass is usually a couple of queries and nothing else.
if (isOn("busca-inteligente")) void refreshCards();
void loadConsoleSkills();
setInterval(() => isOn("busca-inteligente") && void refreshCards(), 15 * 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(`agent-console server listening on http://localhost:${PORT}`);
});
