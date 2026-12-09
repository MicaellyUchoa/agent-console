import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  query,
  type CanUseTool,
  type EffortLevel,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { AgentSpec } from "./agents.js";
import { AsyncQueue } from "./asyncQueue.js";
import { boardNote } from "./board.js";
import { BOARD_CONFIRM_TOOL, BOARD_TOOL_PREFIX, boardServer } from "./board-tools.js";
import { CODE_BRIEFING, CODE_TOOL_PREFIX, codeServer } from "./code-tools.js";
import { DIFF_TOOL_PREFIX, diffServer } from "./diff-tools.js";
import { HISTORY_TOOL_PREFIX, historyServer } from "./history-tools.js";
import { knowledgeIndex } from "./knowledge.js";
import { KNOWLEDGE_TOOL_PREFIX, knowledgeServer } from "./knowledge-tools.js";
import { historyNote } from "./db.js";
import { mentionsIn } from "./mentions.js";
import { consoleSkills } from "./skills.js";
import { PAGE_TOOL_PREFIX, pageServer } from "./page-tools.js";
import { KNOWLEDGE } from "./paths.js";
import { profileBriefing } from "./profile.js";
import { SPOKEN_BRIEFING } from "./voice.js";
import { RUN_TOOL_PREFIX, runServer } from "./run-tools.js";
import { appendMessage, saveMeta, type ImageMediaType } from "./store.js";
import { isOn } from "./features.js";

export type SessionState = "idle" | "running";

/**
 * A person's own read on a conversation, separate from whether an agent is
 * behind it. "Ended" already answers "is anyone home" (see `archived` in
 * `store.ts`); this answers "do I still care about this topic" — a
 * conversation can be ended and still active (about to be woken again) or
 * live and already parked. Defaults to `"active"` everywhere it's read, so
 * meta.json written before this field existed doesn't need a migration.
 */
export type TopicStatus = "active" | "waiting";

/** An image the user attached to a prompt, already base64 on the wire. */
export type ImageInput = { mediaType: ImageMediaType; data: string };

/** A text file attached to a prompt; its content is inlined into the turn. */
export type FileInput = { name: string; text: string };

/**
 * How an attached file reaches the model. A wrapper rather than a bare block so
 * the agent knows the filename, and so the UI can tell an attachment apart from
 * what the person actually typed.
 */
function wrapFile(file: FileInput): string {
  const name = file.name.replace(/["\r\n]/g, "").slice(0, 120) || "arquivo.txt";
  return `<file name="${name}">\n${file.text}\n</file>`;
}

export type ServerEvent =
  | { type: "session"; session: SessionSummary }
  | { type: "state"; state: SessionState }
  | { type: "message"; message: SDKMessage }
  | {
      type: "permission_request";
      id: string;
      toolName: string;
      input: Record<string, unknown>;
      /** Which participant is asking. */
      agent?: string;
    }
  | { type: "permission_resolved"; id: string }
  | { type: "stderr"; text: string }
  | { type: "error"; error: string }
  | { type: "closed" };

export type SessionSummary = {
  id: string;
  agent: string;
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  effort: EffortLevel;
  state: SessionState;
  sdkSessionId?: string;
  createdAt: string;
  /** First prompt, verbatim and truncated — the tooltip, and the fallback below. */
  title?: string;
  /**
   * "Projeto FAMPE" style: the chat's main subject, in a few words. Asked for
   * once from a cheap side model when the first message lands (`requestSubject`);
   * absent until that answer arrives, so the row falls back to `title`. What
   * the list shows.
   */
  preview?: string;
  /** See `TopicStatus`. Absent reads as `"active"`. */
  topicStatus?: TopicStatus;
  /** Última mensagem enviada ou resposta recebida: a ordem da lista. Ausente vale `createdAt`. */
  lastActivityAt?: string;
  /**
   * Prompts sent while a turn was already running, still waiting their turn.
   * The SDK processes one at a time in the order they arrived — this is what
   * "queued" means, not a guess at it. Always present on a live session;
   * absent on one restored from a meta.json written before this field
   * existed, which reads as `0`.
   */
  queuedTurns?: number;
  /**
   * Everyone who has spoken in this conversation, in the order they joined —
   * the opener first. Absent on a meta.json from before groups, which reads as
   * just `agent`.
   */
  participants?: string[];
  /** Who answers a message that tags nobody. Absent means the opener. */
  lastSpeaker?: string;
  /** The participant whose turn is running right now, if any. */
  speaking?: string;
};

/** True when the field is absent, since every meta.json written before this existed has no opinion. */
export function isWaiting(summary: Pick<SessionSummary, "topicStatus">): boolean {
  return summary.topicStatus === "waiting";
}

/** Keeps a preview to one line, whatever came in. */
function oneLine(text: string, limit = 100): string {
  return text.replace(/\s+/g, " ").trim().slice(0, limit);
}

/**
 * Put context in front of the user's prompt, for the model only.
 *
 * Two things ride here. The wake note is a pointer, not the history itself:
 * ~60 tokens saying the archive exists and how to reach it, instead of tens of
 * thousands of tokens of past conversation the agent usually doesn't need. The
 * board is the opposite kind of problem — small, and wrong the moment it is
 * stale — so it travels on every turn instead of once.
 *
 * Neither reaches the transcript: the person can read the board in the bar and
 * the history on screen, and echoing either into the chat would be noise in the
 * one place it is redundant.
 */
function withPreamble(message: SDKUserMessage, preamble: string): SDKUserMessage {
  const { content } = message.message;
  return {
    ...message,
    message: {
      ...message.message,
      content:
        typeof content === "string"
          ? [
              { type: "text" as const, text: preamble },
              ...(content.trim() ? [{ type: "text" as const, text: content }] : []),
            ]
          : [{ type: "text" as const, text: preamble }, ...content],
    },
  };
}

/**
 * The catalogue of written knowledge, as a system-prompt block.
 *
 * Titles and one-liners only — the documents themselves stay behind the tools.
 * Rebuilt per session, so a freshly indexed document shows up on the next
 * conversation without a restart.
 */
function knowledgeBriefing(): string {
  try {
    const index = knowledgeIndex();
    if (index.count === 0) return "";
    return (
      "## Conhecimento já registrado\n\n" +
      "O time já escreveu o seguinte. **Antes de varrer código** — grep, glob, leitura " +
      "exploratória — verifique se o assunto está aqui, com `search_knowledge`. Um fluxo já " +
      "documentado custa uma busca; redescobri-lo custa dezenas de leituras e você ainda pode " +
      "chegar a uma conclusão pior.\n\n" +
      `${index.text}\n\n` +
      "Se o assunto não estiver na lista, investigue à vontade — e, ao descobrir algo que valeria " +
      "para a próxima vez, ofereça registrar.\n\n" +
      `**Onde registrar:** \`${KNOWLEDGE}/\`, um arquivo \`.md\` por assunto, com um título \`#\` na ` +
      "primeira linha. Esse diretório fica fora de qualquer repositório de propósito: documento " +
      "escrito dentro de um projeto está a um `git add .` de subir numa branch onde ninguém o " +
      "pediu. Não escreva conhecimento novo em `docs/` de repositório — o que já está lá continua " +
      "sendo lido normalmente, mas o que nasce agora nasce aqui."
    );
  } catch {
    return ""; // knowledge is an aid; never let it stop a session from starting
  }
}

/**
 * The other characters on the team, as a system-prompt block.
 *
 * The Agent tool can already reach every one of them — the SDK loads
 * `~/.claude/agents/*.md` as invokable subagents on its own, with no
 * configuration from this file. What is missing without this block is not
 * capability, it is knowing they exist and thinking to reach for one instead
 * of doing everything solo.
 */
function teamBriefing(teammates: AgentSpec[]): string {
  if (teammates.length === 0) return "";
  // Names only. Claude Code already lists every agent with its description
  // for the `Agent` tool, so repeating the descriptions here was a thousand
  // tokens per agent per conversation spent saying the same thing twice.
  const names = teammates.map((a) => `${a.displayName} (\`${a.name}\`)`).join(", ");
  return (
    "## Colegas de time\n\n" +
    `Você não é o único personagem no console. O time todo, você incluído: ${names}. ` +
    "O que cada um faz está na lista de agentes da ferramenta `Agent`, pelo identificador entre " +
    "parênteses.\n\n" +
    "Chame um colega quando o pedido é claramente o ofício dele, não o seu, e diga que está " +
    "chamando. Não chame por chamar: se você dá conta sozinho, não precisa de ajuda.\n\n" +
    "Duas formas de chamar: `@identificador` na sua resposta traz o colega para esta conversa, à " +
    "vista da pessoa (veja \"Conversa em grupo\"); a ferramenta `Agent` delega uma tarefa em " +
    "segundo plano e só o resultado volta para você. Prefira o `@` quando a pessoa deveria ver o " +
    "colega trabalhando ou opinando."
  );
}

/**
 * How a conversation with several agents works, from the inside.
 *
 * Every agent gets this, not only the ones already in a group: any
 * conversation becomes one the moment somebody types `@`, and an agent that
 * learns the rules only after it has been called has already answered once
 * without them.
 */
function groupBriefing(): string {
  return (
    "## Conversa em grupo\n\n" +
    "Esta conversa pode ter outros agentes além de você, como um grupo de WhatsApp. " +
    "Cada um tem o próprio contexto: você não vê o trabalho dos outros, só o que eles disseram. " +
    "Quando outros falaram desde a sua última vez, isso chega no começo da sua vez, dentro de " +
    "`<grupo>`, com o nome de quem disse cada coisa.\n\n" +
    "- Fale só por você. Não responda no lugar de outro participante nem repita o que ele já disse.\n" +
    "- Para passar a palavra a um colega, escreva `@nome` (o identificador entre parênteses na lista " +
    "de colegas, ex.: `@house`). Ele fala logo depois de você e lê a sua resposta. Use quando " +
    "precisar dele de verdade: as passagens entre agentes são limitadas por mensagem da pessoa.\n" +
    "- Para só citar alguém sem chamá-lo, escreva o nome sem `@`.\n" +
    "- A pessoa pode ter chamado vários agentes de uma vez; se a parte que sobrou para você já " +
    "foi coberta por quem falou antes, diga isso em uma linha em vez de refazer."
  );
}

/**
 * How full this conversation's context is, and what is taking the room.
 *
 * `compactAt` is where the CLI would summarise on its own; absent when
 * auto-compact is off. `categories` excludes free space and anything deferred —
 * see `context()` for why that matters.
 */
export type ContextUsage = {
  used: number;
  max: number;
  percentage: number;
  compactAt?: number;
  categories: { name: string; tokens: number }[];
};

/** Plan rate-limit windows: how much of each is spent, and when it resets. */
export type PlanLimits = {
  subscription?: string;
  windows: { name: string; utilization: number; resetsAt?: string }[];
};

type PendingPermission = {
  id: string;
  toolName: string;
  input: Record<string, unknown>;
  agent: string;
  resolve: (result: PermissionResult) => void;
  timer: NodeJS.Timeout;
};

export type SessionOptions = {
  agent: AgentSpec;
  cwd: string;
  permissionMode?: PermissionMode;
  /**
   * How hard the model works per turn. Lower effort produces fewer, more
   * consolidated tool calls — which is the lever on round trips, since every
   * tool call is another trip carrying the whole conversation.
   */
  effort?: EffortLevel;
  /** SDK session id to resume, when reattaching to earlier work. */
  resume?: string;
  /**
   * Waking a conversation back up: the id, timestamps and transcript of the
   * conversation this agent is taking over. A conversation outlives the agents
   * that serve it, so all of this carries across.
   */
  id?: string;
  createdAt?: string;
  title?: string;
  preview?: string;
  restore?: SDKMessage[];
  /**
   * Who else was in the conversation, on wake. Their lanes open lazily, the
   * first time each one is called again — a woken group costs nothing until
   * somebody speaks.
   */
  participants?: AgentSpec[];
  /** Who answers an untagged message, carried across a wake. */
  lastSpeaker?: string;
  /** Carried over on wake, so waking a parked topic does not read as active again. */
  topicStatus?: TopicStatus;
  /** Carried over on wake, so waking does not move the row to the top by itself. */
  lastActivityAt?: string;
  /**
   * The other characters on the team, for the roster in the system prompt.
   * The Agent tool already lets any session invoke any of these by name —
   * the SDK loads `~/.claude/agents/*.md` on its own — this is only what
   * makes the agent *know* they exist and *think* to reach for one. Passed
   * in rather than read here because listing agents is async and building
   * the options is not; the caller already has the list on hand.
   */
  teammates?: AgentSpec[];
  /**
   * Tools granted without asking, for a run nobody is watching. See `allowedByRule`.
   * Everything outside the list still asks, and questions always do.
   */
  autoAllow?: string[];
  /** How long a request waits for you. A scheduled run waits longer: you may be at lunch. */
  permissionTimeoutMs?: number;
};

/**
 * One rule of `autoAllow`: `Read` (that tool), `mcp__claude_ai_Slack__*` (a
 * prefix), or `Bash(git push*)` (a command that starts with, or with no `*` is
 * exactly, that text).
 *
 * A command chaining anything (`;`, `&&`, a pipe, `$(`) never matches a Bash
 * rule, because `git status; rm -rf ~` starts with `git status` too.
 */
export function allowedByRule(rule: string, toolName: string, input: unknown): boolean {
  const bash = /^Bash\((.*)\)$/.exec(rule);
  if (bash) {
    if (toolName !== "Bash") return false;
    const command = (input as { command?: unknown } | undefined)?.command;
    if (typeof command !== "string" || /[;&|`$<>\n]/.test(command)) return false;
    const pattern = bash[1];
    const trimmed = command.trim();
    return pattern.endsWith("*") ? trimmed.startsWith(pattern.slice(0, -1)) : trimmed === pattern;
  }
  return rule.endsWith("*") ? toolName.startsWith(rule.slice(0, -1)) : toolName === rule;
}

/** How long a tool waits for a human decision before it is denied. */
const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Answering a question is not the same as approving a tool: it can mean
 * checking with someone, or reading code first. Five minutes is a fine budget
 * for "may I run this?" and a bad one for "which approach do you want?".
 */
const QUESTION_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Calls that ask the person something, rather than ask to do something.
 *
 * Everything else in the permission system answers "may I?", and a mode that
 * says "yes to everything" is a coherent answer to that. These two ask "what do
 * you want?" and "is this done?" — questions no mode can answer on your behalf.
 * Auto-approving one does not grant it; it runs the call with no answer in it,
 * which is how `AskUserQuestion` came back as "the user did not answer" while
 * nothing was ever put on screen, and the agent carried on as if asked and
 * ignored.
 *
 * So these are exempt from every blanket approval, including
 * `bypassPermissions`. The mode still bypasses permissions — it just no longer
 * bypasses you.
 */
const ALWAYS_ASK = new Set<string>(["AskUserQuestion", BOARD_CONFIRM_TOOL]);

/** Small and fast is the whole point — this never touches a tool or a file. */
const SUBJECT_MODEL = "claude-haiku-5-5";

const SUBJECT_PROMPT = [
  "Você recebe a primeira mensagem de uma conversa com um agente.",
  'Responda só com um rótulo curto (3 a 6 palavras, estilo "Projeto FAMPE" ou',
  '"Gerenciador de fornecedores") que nomeie o assunto principal dessa conversa.',
  "Sem aspas, sem ponto final, sem explicação — só o rótulo.",
].join(" ");

/**
 * Asks the cheap side model for a subject label from whatever was said.
 * Exported so a conversation with no live `AgentSession` behind it — an
 * archived one, recomputed from the console — can ask for the same label
 * without spinning up a full session over it. Best-effort: a thrown error or
 * an empty reply both come back as `undefined`, never a partial label.
 */
export async function subjectFor(said: string): Promise<string | undefined> {
  try {
    const stream = query({
      prompt: said,
      options: {
        model: SUBJECT_MODEL,
        tools: [],
        maxTurns: 1,
        systemPrompt: SUBJECT_PROMPT,
      },
    });
    let label: string | undefined;
    for await (const message of stream) {
      if (message.type !== "assistant") continue;
      const blocks = (message as { message: { content?: unknown } }).message.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks as Record<string, unknown>[]) {
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          label = oneLine(block.text);
        }
      }
    }
    return label;
  } catch {
    return undefined;
  }
}

const FILE_WRITE_TOOLS = new Set<string>(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** The document exception, when the catalog has it on. */
function docExtensions(agent: AgentSpec): string[] | undefined {
  return isOn("escrita-documento") ? agent.writableExtensions : undefined;
}

/** A file tool writing a path that ends in one of the agent's document extensions. */
function writesDocument(agent: AgentSpec, toolName: string, input: unknown): boolean {
  const extensions = docExtensions(agent);
  if (!extensions?.length || !FILE_WRITE_TOOLS.has(toolName)) return false;
  const { file_path, notebook_path } = (input ?? {}) as { file_path?: unknown; notebook_path?: unknown };
  const path = typeof file_path === "string" ? file_path : notebook_path;
  return typeof path === "string" && extensions.some((ext) => path.toLowerCase().endsWith(ext));
}

function roleDenial(agent: AgentSpec, toolName: string): string {
  const extensions = docExtensions(agent);
  const exception = extensions?.length ? ` Você só escreve arquivos ${extensions.join(", ")}.` : "";
  return (
    `${toolName} não faz parte do seu papel neste time.${exception} Não tente por outro caminho ` +
    "(nem por Bash, nem por script): descreva a mudança (arquivo, trecho e por quê) e " +
    "deixe que quem implementa a execute."
  );
}

/** Distinguishes a tool-result turn from an echo of the prompt we pushed. */
function hasToolResult(message: SDKUserMessage): boolean {
  const content = message.message.content;
  return (
    Array.isArray(content) &&
    content.some((block) => typeof block === "object" && block !== null && block.type === "tool_result")
  );
}

type Blocks = Exclude<SDKUserMessage["message"]["content"], string>;

/** Who wrote a stored message, when a participant did. Prompts and notices carry none. */
function speakerOf(message: SDKMessage): string | undefined {
  const agent = (message as { agent?: unknown }).agent;
  return typeof agent === "string" ? agent : undefined;
}

/**
 * What a prompt said, as the other participants should read it. Attachments
 * become a mention rather than their content: whoever was asked got the file,
 * and repeating sixty kilobytes to everyone else in the room is not catching up.
 */
function promptText(message: SDKUserMessage): string {
  const content = message.message.content;
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "image") parts.push("[imagem anexada]");
    else if (block.type === "text") {
      const file = /^<file name="([^"]*)">/.exec(block.text);
      parts.push(file ? `[arquivo anexado: ${file[1]}]` : block.text);
    }
  }
  return parts.join("\n");
}

/** How the person is named when the group's talk is replayed to an agent. */
const PERSON = "Pessoa usuária";

/**
 * How many times agents may pass the word among themselves for each message
 * of yours. Every hand-off is a full turn somebody pays for, and two agents
 * politely asking each other to double-check can do that forever.
 */
const MAX_HOPS = 3;

/** What a participant reads of the group before its first turn. */
const NEWCOMER_ITEMS = 12;
const NEWCOMER_CHARS = 16_000;
/** One long reply should not crowd out the rest of the catch-up. */
const ITEM_CHARS = 4_000;

/** One thing said in the group: by the person, or a participant's final reply. */
/** `at` is the transcript position it came from. */
type Talk = { who: string; text: string; at: number; message?: SDKUserMessage };

/**
 * One participant's place in the conversation: its own SDK session, with its
 * own context. Agents never share a context — each one reads what the others
 * said as a catch-up at the start of its turn, the way you would scroll up in
 * a group chat after being tagged.
 */
type Lane = {
  agent: AgentSpec;
  input: AsyncQueue<SDKUserMessage>;
  stream?: Query;
  sdkSessionId?: string;
  /** Position in the transcript this participant has read up to. */
  seen: number;
  /** Has not taken a turn since it (re)joined: reads the recent talk, not just what is new. */
  fresh: boolean;
  /** The board as this participant last saw it — sent again only once it changes. */
  board?: string;
  /** Called once when the running turn ends, with its final text if it had one. */
  settle?: (text: string | undefined) => void;
};

/**
 * A turn somebody owes the group.
 *
 * Built into a prompt only when it runs, not when it is queued — the second
 * participant called in `@tony @house` has to read Tony's answer, and that
 * answer does not exist yet when the message arrives.
 */
type Job = {
  agent: string;
  /** `"user"`, or the participant who passed the word. */
  from: string;
  /** Images and files you attached; only the turns your message asked for carry them. */
  attachments: Blocks;
  /** Shared by every hand-off that started from the same message of yours. */
  chain: { hops: number };
};

export class AgentSession extends EventEmitter {
  readonly id: string;
  /**
   * Who the conversation was opened with. Answers when nobody has spoken yet,
   * and is the face the list shows — the rest of the room is `participants`.
   */
  readonly agent: AgentSpec;
  readonly cwd: string;
  readonly createdAt: string;

  private permissionMode: PermissionMode;
  private effort: EffortLevel;
  private readonly resumeId?: string;
  private readonly autoAllow: string[];
  private readonly permissionTimeoutMs?: number;

  private state: SessionState = "idle";
  /** The opener's SDK session, for the places that still expect one. */
  private sdkSessionId?: string;
  private title?: string;
  private preview?: string;
  private topicStatus: TopicStatus;
  private lastActivityAt: string;

  /** Everyone who can be called with `@`, the opener included. */
  private readonly roster: AgentSpec[];
  /** Everyone who has been in this conversation, in the order they joined. */
  private participants: string[];
  private lastSpeaker?: string;
  private lanes = new Map<string, Lane>();
  private jobs: Job[] = [];
  private current?: { job: Job; lane: Lane };
  /** Set by an interrupt: the turn that was cut short must not pass the word on. */
  private halted = false;

  /** Replayed to clients that connect after the session started. */
  private transcript: SDKMessage[] = [];
  private pending = new Map<string, PendingPermission>();
  private closed = false;

  constructor(opts: SessionOptions) {
    super();
    this.id = opts.id ?? randomUUID();
    this.agent = opts.agent;
    this.cwd = opts.cwd;
    this.createdAt = opts.createdAt ?? new Date().toISOString();
    this.title = opts.title;
    this.preview = opts.preview;
    this.topicStatus = opts.topicStatus ?? "active";
    this.lastActivityAt = opts.lastActivityAt ?? this.createdAt;
    this.permissionMode = opts.permissionMode ?? "default";
    // `medium` is what the model itself defaults to, and the cheaper of the two
    // levels worth using day to day: fewer, more consolidated tool calls, each
    // of which is a round trip carrying the whole conversation. Named here so
    // the setting is visible in the UI instead of implicit; raise it per
    // conversation when the work calls for it.
    this.effort = opts.effort ?? "medium";
    this.resumeId = opts.resume;
    this.autoAllow = opts.autoAllow ?? [];
    this.permissionTimeoutMs = opts.permissionTimeoutMs;
    this.lastSpeaker = opts.lastSpeaker;

    const roster = new Map<string, AgentSpec>([[opts.agent.name, opts.agent]]);
    for (const agent of [...(opts.teammates ?? []), ...(opts.participants ?? [])]) {
      if (!roster.has(agent.name)) roster.set(agent.name, agent);
    }
    this.roster = [...roster.values()];
    const restored = (opts.participants ?? []).map((a) => a.name);
    this.participants = restored.includes(opts.agent.name)
      ? restored
      : [opts.agent.name, ...restored];

    if (opts.restore?.length) {
      // The conversation so far, replayed to whoever connects. It is already on
      // disk — putting it back in memory must not write it again.
      this.transcript = [...opts.restore];

      // Mark the seam. Everything above the divider belonged to agents that
      // are gone; the ones taking over start blank.
      const marker = {
        type: "system",
        subtype: "archived",
        at: new Date().toISOString(),
      } as unknown as SDKMessage;
      this.transcript.push(marker);
      appendMessage(this.id, marker);
    }

    saveMeta(this.summary());
  }

  summary(): SessionSummary {
    return {
      id: this.id,
      agent: this.agent.name,
      cwd: this.cwd,
      model: this.agent.model,
      permissionMode: this.permissionMode,
      effort: this.effort,
      state: this.state,
      sdkSessionId: this.sdkSessionId,
      createdAt: this.createdAt,
      title: this.title,
      preview: this.preview,
      topicStatus: this.topicStatus,
      lastActivityAt: this.lastActivityAt,
      queuedTurns: this.jobs.length,
      participants: [...this.participants],
      lastSpeaker: this.lastSpeaker,
      speaking: this.current?.lane.agent.name,
    };
  }

  /**
   * The last few turns, and where they start.
   *
   * A woken conversation carries its whole transcript in memory so the agent's
   * own indices stay absolute — but replaying five thousand messages at someone
   * who opened a chat is what made opening one feel like watching the history
   * go by. They get the end of it, and reach further back through
   * `/api/history` when they actually want to.
   *
   * Counted in turns rather than messages because one reply here runs to a
   * hundred messages of tool traffic; a message count would cut somebody's work
   * in half. No byte budget, unlike the on-disk window: measuring these would
   * mean serialising them, and this is the path that has to stay cheap.
   */
  tail(turns = 8): { messages: SDKMessage[]; offset: number; total: number } {
    const total = this.transcript.length;
    let offset = 0;
    let found = 0;
    for (let index = total - 1; index >= 0; index--) {
      const message = this.transcript[index];
      if (message.type !== "user" || hasToolResult(message as SDKUserMessage)) continue;
      offset = index;
      if (++found >= turns) break;
    }
    return { messages: this.transcript.slice(offset), offset, total };
  }

  /**
   * Drop messages from what this session replays. Disk alone is not enough: a
   * live session answers reconnects from memory, so a deleted message would
   * come straight back on the next refresh.
   *
   * This touches the console's copy only — the agents' own contexts live in
   * their SDK sessions and are untouched, so deleting here never makes one
   * forget. Each participant's read position moves with it, or the next
   * catch-up would skip whatever slid into the gap.
   */
  forget(indices: number[]): void {
    const doomed = new Set(indices);
    this.transcript = this.transcript.filter((_, index) => !doomed.has(index));
    for (const lane of this.lanes.values()) {
      lane.seen -= indices.filter((index) => index < lane.seen).length;
    }
  }

  /**
   * Put a note in the thread that nobody said.
   *
   * The console's own voice, for something it noticed while no agent was
   * running — the same shape as the `archived` seam above, and for the same
   * reason: it belongs in the conversation, but attributing it to an agent
   * would be putting words in its mouth.
   *
   * Memory, disk and the open sockets, in that order. A live session answers
   * reconnects from memory, so a note written only to disk would vanish on the
   * next refresh and come back on the one after.
   */
  notice(message: SDKMessage): void {
    this.transcript.push(message);
    appendMessage(this.id, message);
    this.emitEvent({ type: "message", message });
  }

  pendingPermissions(): ServerEvent[] {
    return [...this.pending.values()].map((p) => ({
      type: "permission_request" as const,
      id: p.id,
      toolName: p.toolName,
      input: p.input,
      agent: p.agent,
    }));
  }

  /**
   * Your message, into the group.
   *
   * Whoever it names with `@` answers, one after the other in the order they
   * were named. Naming nobody continues with whoever spoke last — the same as
   * replying in a chat without tagging — and, before anyone has spoken, with
   * whoever the conversation was opened with.
   */
  send(text: string, images: ImageInput[] = [], files: FileInput[] = []): void {
    if (this.closed) throw new Error("session is closed");
    if (!this.title) {
      this.title =
        text.trim().slice(0, 80) ||
        files[0]?.name ||
        `📷 ${images.length} image${images.length > 1 ? "s" : ""}`;
      saveMeta(this.summary());
      // Fire-and-forget, and only ever for the first message — the row falls
      // back to `title` until this lands, then keeps the label for good. A
      // subject you already gave (at creation, or from the board) wins: no
      // model call to replace it with a guess.
      if (!this.preview && isOn("assunto")) void this.requestSubject(text, files, images);
    }

    const attachments: Blocks = [
      ...images.map((image) => ({
        type: "image" as const,
        source: { type: "base64" as const, media_type: image.mediaType, data: image.data },
      })),
      ...files.map((file) => ({ type: "text" as const, text: wrapFile(file) })),
    ];

    // Plain text stays a plain string; attachments turn the turn into blocks,
    // with what the person typed last so it reads as a question about them.
    const content: SDKUserMessage["message"]["content"] = attachments.length
      ? [...attachments, ...(text.trim() ? [{ type: "text" as const, text }] : [])]
      : text;

    const message: SDKUserMessage = {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    };

    // Broadcast the prompt ourselves. The SDK echoes it back on the output
    // stream too, but `pump` drops that echo so the turn renders exactly once.
    this.transcript.push(message);
    appendMessage(this.id, message);
    this.emitEvent({ type: "message", message });

    // Falar numa conversa em espera é retomá-la.
    this.topicStatus = "active";
    this.lastActivityAt = new Date().toISOString();
    saveMeta(this.summary());

    const named = isOn("grupo") ? mentionsIn(text, this.roster) : [];
    const targets = named.length ? named : [this.lastSpeaker ?? this.agent.name];
    const chain = { hops: 0 };
    for (const agent of targets) this.jobs.push({ agent, from: "user", attachments, chain });
    this.halted = false;

    this.setState("running");
    // `setState` above is a no-op when a turn is already running — which is
    // exactly the case where this prompt just joined the queue instead of
    // starting one. Emit the summary regardless, or a second (or third)
    // prompt sent mid-turn never tells anyone it landed.
    this.emitEvent({ type: "session", session: this.summary() });
    this.next();
  }

  /**
   * How much of the plan's rate-limit windows this account has burned.
   *
   * The SDK method behind this is named
   * `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`, which is as
   * clear a warning as an API can give: it may vanish in any release. Hence
   * the feature check and the swallow — a missing method degrades this panel
   * to "unavailable" instead of breaking the session.
   *
   * Needs a live query, so it answers only for a session that has started.
   * Returns null on an API-key session too, where plan limits don't apply.
   */
  async limits(): Promise<PlanLimits | undefined> {
    const stream = this.anyStream() as unknown as Record<string, unknown> | undefined;
    const call = stream?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof call !== "function") return undefined;

    try {
      const usage = (await call.call(stream)) as {
        subscription_type?: string | null;
        rate_limits_available?: boolean;
        rate_limits?: Record<string, { utilization?: number | null; resets_at?: string | null } | null>;
      };
      if (!usage?.rate_limits_available || !usage.rate_limits) return undefined;

      const windows: PlanLimits["windows"] = [];
      for (const [name, w] of Object.entries(usage.rate_limits)) {
        if (!w || typeof w.utilization !== "number") continue;
        windows.push({ name, utilization: w.utilization, resetsAt: w.resets_at ?? undefined });
      }
      if (windows.length === 0) return undefined;
      return { subscription: usage.subscription_type ?? undefined, windows };
    } catch (error) {
      this.emitEvent({
        type: "stderr",
        text: `[limits] ${error instanceof Error ? error.message : String(error)}`,
      });
      return undefined;
    }
  }

  /**
   * How full the context is, and what is filling it.
   *
   * The question this answers is not really "am I about to hit the wall" —
   * auto-compact only fires at 96.7% of a million, and nothing here has ever
   * come close. It is "how much am I carrying". Every turn re-sends the whole
   * context, so a conversation that has grown fat is one where each further
   * reply costs and takes more, long before any limit is in sight.
   *
   * In a group each participant carries its own context; this reads the one
   * who spoke last, which is the one your next untagged message goes to.
   *
   * Needs a live query, so it answers only for a session that has started.
   */
  async context(): Promise<ContextUsage | undefined> {
    const stream =
      (this.lastSpeaker ? this.lanes.get(this.lastSpeaker)?.stream : undefined) ?? this.anyStream();
    if (!stream) return undefined;
    try {
      const raw = (await stream.getContextUsage()) as {
        totalTokens?: number;
        maxTokens?: number;
        percentage?: number;
        autoCompactThreshold?: number;
        isAutoCompactEnabled?: boolean;
        categories?: { name?: string; tokens?: number }[];
      };
      if (typeof raw?.totalTokens !== "number" || typeof raw.maxTokens !== "number") {
        return undefined;
      }

      // "Free space" is the complement of the bar, not a thing occupying it,
      // and the deferred rows are tools that exist but are not loaded — 400k of
      // them here, which would read as a full window and be simply wrong.
      const categories = (raw.categories ?? [])
        .filter(
          (c) =>
            typeof c?.name === "string" &&
            typeof c.tokens === "number" &&
            c.tokens > 0 &&
            !/free space|deferred/i.test(c.name),
        )
        .map((c) => ({ name: c.name as string, tokens: c.tokens as number }))
        .sort((a, b) => b.tokens - a.tokens);

      return {
        used: raw.totalTokens,
        max: raw.maxTokens,
        percentage: raw.percentage ?? Math.round((raw.totalTokens / raw.maxTokens) * 100),
        compactAt: raw.isAutoCompactEnabled ? raw.autoCompactThreshold : undefined,
        categories,
      };
    } catch (error) {
      this.emitEvent({
        type: "stderr",
        text: `[context] ${error instanceof Error ? error.message : String(error)}`,
      });
      return undefined;
    }
  }

  /**
   * Stops the turn in progress and everything queued behind it. Queued turns
   * go too: interrupting is "stop", and the next participant starting the
   * moment the first one is cut off is not what anyone pressing it meant.
   */
  async interrupt(): Promise<void> {
    this.halted = true;
    this.jobs = [];
    this.emitEvent({ type: "session", session: this.summary() });
    const stream = this.current?.lane.stream;
    if (stream) await stream.interrupt();
    else this.next();
  }

  /**
   * Takes effect on the next turn: the level is read when the query is built,
   * and an in-flight turn keeps the one it started with.
   */
  setEffort(effort: EffortLevel): void {
    this.effort = effort;
    saveMeta(this.summary());
    this.emitEvent({ type: "session", session: this.summary() });
  }

  /**
   * A person's own read on the topic, independent of whether an agent is
   * attached. Works while live (about to end, but still an open topic) and
   * changes nothing about the running query — see `TopicStatus`.
   */
  setTopicStatus(status: TopicStatus): void {
    this.topicStatus = status;
    saveMeta(this.summary());
    this.emitEvent({ type: "session", session: this.summary() });
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
    saveMeta(this.summary());
    // The translated mode, for the same reason `sdkMode` exists: switching to
    // bypass mid-conversation must not take the questions off the screen.
    for (const lane of this.lanes.values()) {
      if (lane.stream) await lane.stream.setPermissionMode(this.sdkMode());
    }
    this.emitEvent({ type: "state", state: this.state });
  }

  resolvePermission(id: string, result: PermissionResult): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    pending.resolve(result);
    this.emitEvent({ type: "permission_resolved", id });
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ behavior: "deny", message: "Session closed." });
    }
    this.pending.clear();
    this.jobs = [];
    for (const lane of this.lanes.values()) {
      lane.input.close();
      lane.stream?.close();
    }
    saveMeta(this.summary());
    this.emitEvent({ type: "closed" });
  }

  // --- internals -------------------------------------------------------

  private anyStream(): Query | undefined {
    for (const lane of this.lanes.values()) if (lane.stream) return lane.stream;
    return undefined;
  }

  private nameOf(slug: string): string {
    return this.roster.find((a) => a.name === slug)?.displayName ?? slug;
  }

  /**
   * Start the next owed turn, if nobody is speaking.
   *
   * One at a time across the whole room, not one per participant: the point of
   * calling two agents in sequence is that the second reads the first, and two
   * agents editing the same checkout at once is a mess nobody asked for.
   */
  private next(): void {
    if (this.current || this.closed) return;
    const job = this.jobs.shift();
    if (!job) {
      const settled = this.state === "running";
      this.setState("idle");
      this.emitEvent({ type: "session", session: this.summary() });
      if (settled) this.emit("settled");
      return;
    }

    const lane = this.laneFor(job.agent);
    const turn = lane && this.turnFor(lane, job);
    if (!lane || !turn) {
      // An agent whose file is gone, or one that already read everything this
      // job was for in an earlier turn — nothing to say, so on to the next.
      this.next();
      return;
    }

    this.current = { job, lane };
    lane.settle = (text) => this.finish(job, lane, text);
    if (!lane.stream) this.startLane(lane);
    lane.input.push(turn);
    this.setState("running");
    this.emitEvent({ type: "session", session: this.summary() });
  }

  /**
   * A participant finished speaking. Whoever it called with `@` goes to the
   * back of the line, while the chain started by your message has hops left.
   */
  private finish(job: Job, lane: Lane, text: string | undefined): void {
    this.current = undefined;
    lane.settle = undefined;
    this.lastSpeaker = lane.agent.name;

    if (text && !this.halted && isOn("grupo")) {
      for (const name of mentionsIn(text, this.roster)) {
        if (name === lane.agent.name) continue;
        if (this.jobs.some((j) => j.agent === name && j.chain === job.chain)) continue;
        if (job.chain.hops >= MAX_HOPS) {
          this.notice({
            type: "system",
            subtype: "hop_limit",
            at: new Date().toISOString(),
            agent: name,
            hops: MAX_HOPS,
          } as unknown as SDKMessage);
          continue;
        }
        job.chain.hops += 1;
        this.jobs.push({ agent: name, from: lane.agent.name, attachments: [], chain: job.chain });
      }
    }

    saveMeta(this.summary());
    this.next();
  }

  /** The participant's lane, opened on first use — which is what joining the conversation is. */
  private laneFor(name: string): Lane | undefined {
    const existing = this.lanes.get(name);
    if (existing) return existing;
    const agent = this.roster.find((a) => a.name === name);
    if (!agent) return undefined;

    const lane: Lane = { agent, input: new AsyncQueue<SDKUserMessage>(), seen: 0, fresh: true };
    this.lanes.set(name, lane);

    if (!this.participants.includes(name)) {
      this.participants.push(name);
      this.notice({
        type: "system",
        subtype: "joined",
        at: new Date().toISOString(),
        agent: name,
      } as unknown as SDKMessage);
      saveMeta(this.summary());
    }
    return lane;
  }

  /**
   * Everything said in the group from `from` on: your messages, and each
   * participant's final reply. Not the tool calls, not the thinking — the other
   * agents read what was said, the way you do, and the work behind it stays in
   * the drawer of whoever did it.
   *
   * Replies from before the conversation had more than one participant carry
   * no name; they were the opener's.
   */
  private talkSince(from: number, exclude?: string): Talk[] {
    const talk: Talk[] = [];
    for (let index = Math.max(0, from); index < this.transcript.length; index++) {
      const message = this.transcript[index];
      if (message.type === "user") {
        const prompt = message as SDKUserMessage;
        if (hasToolResult(prompt) || speakerOf(message)) continue;
        const text = promptText(prompt).trim();
        if (text) talk.push({ who: PERSON, text, at: index, message: prompt });
        continue;
      }
      if (message.type === "result") {
        const who = speakerOf(message) ?? this.agent.name;
        if (who === exclude) continue;
        const text = (message as { result?: unknown }).result;
        if (typeof text === "string" && text.trim()) {
          talk.push({ who: this.nameOf(who), text: text.trim(), at: index });
        }
      }
    }
    return talk;
  }

  /**
   * The prompt for one participant's turn: what it missed, then why it is
   * speaking now.
   *
   * When all it missed is your one message — every turn of a conversation with
   * a single agent — it gets that message as it was sent, exactly as before
   * groups existed. The catch-up wrapper only appears when there is somebody
   * else's talk to catch up on.
   */
  private turnFor(lane: Lane, job: Job): SDKUserMessage | undefined {
    const fresh = lane.fresh;
    let talk = this.talkSince(fresh ? 0 : lane.seen, fresh ? undefined : lane.agent.name);
    if (fresh) talk = recent(talk);
    lane.seen = this.transcript.length;
    lane.fresh = false;
    if (talk.length === 0) return undefined;

    const notes: string[] = [];
    // Only when the catch-up left something out: a newcomer who read every
    // word said so far has no history it is missing.
    if (fresh && talk[0].at > 0) {
      const history = historyNote(this.id);
      if (history) notes.push(`<contexto>\n${history}\n</contexto>`);
    }
    // Only when it changed since this participant last saw it. The board used
    // to ride every turn, which is a few hundred tokens a reply spent repeating
    // a list the agent already has in context.
    const board = isOn("quadro") ? boardNote() : undefined;
    if (board && board !== lane.board) notes.push(`<quadro>\n${board}\n</quadro>`);
    lane.board = board;

    const only = talk.length === 1 ? talk[0] : undefined;
    if (only?.message && job.from === "user") {
      return notes.length ? withPreamble(only.message, notes.join("\n\n")) : only.message;
    }

    const caller = job.from === "user" ? "a pessoa usuária" : this.nameOf(job.from);
    const said = talk
      .map((t) => `**${t.who}:**\n${t.text.length > ITEM_CHARS ? `${t.text.slice(0, ITEM_CHARS)}…` : t.text}`)
      .join("\n\n");
    const group =
      `<grupo>\n${fresh ? "O que foi dito na conversa recentemente" : "O que foi dito desde a sua última fala"}:\n\n` +
      `${said}\n</grupo>\n\n` +
      `Quem te chamou agora: ${caller}. Responda como ${this.nameOf(lane.agent.name)}.`;

    return {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text" as const, text: [...notes, group].join("\n\n") }, ...job.attachments],
      },
      parent_tool_use_id: null,
    };
  }

  private buildOptions(lane: Lane): Options {
    // Everyone, the speaker included: a roster that left each agent out of its
    // own list would differ per agent and break the shared cache prefix.
    const teammates = this.roster.filter((a) => a.displayName);
    const options: Options = {
      cwd: this.cwd,
      // Keep Claude Code's tool-use know-how, layer the agent's persona on top.
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        // The agent's persona, how the group works, who else is on the team,
        // then the list of what the team has already written down. The list
        // is cheap to carry always, and it is what turns "there might be a doc
        // about this" into "there is one, and it is called this" — which is
        // the difference between consulting and scanning.
        //
        // Persona last. The prompt is cached as a prefix, so everything that
        // reads the same for every agent goes first: the second agent called
        // into a conversation then reuses the first one's cache up to its own
        // persona, instead of paying to write all of it again.
        append: [
          profileBriefing(),
          isOn("voz") ? SPOKEN_BRIEFING : "",
          isOn("grupo") ? groupBriefing() : "",
          isOn("grupo") ? teamBriefing(teammates) : "",
          isOn("conhecimento") ? knowledgeBriefing() : "",
          isOn("codigo-editado") ? CODE_BRIEFING : "",
          lane.agent.prompt,
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
      // Load ~/.claude and project settings so CLAUDE.md, MCP servers and
      // permission rules behave the same as they do in the CLI.
      settingSources: ["user", "project", "local"],
      // See `skills.ts`: the skill listing is the largest fixed cost of a turn.
      ...(consoleSkills() ? { skills: consoleSkills() } : {}),
      permissionMode: this.sdkMode(),
      effort: this.effort,
      canUseTool: this.canUseToolFor(lane),
      includePartialMessages: true,
      stderr: (text) => this.emitEvent({ type: "stderr", text }),
      // Past conversations, reachable on demand. Nothing is loaded until the
      // agent decides it needs to look. `diff` and `run` render in the console.
      //
      // Built here, per lane, and never hoisted to module scope again: an
      // instance binds to whichever session takes it first, and every session
      // after that would get the server listed as connected while serving no
      // tools at all — no error, no warning, just an agent that quietly cannot
      // reach the board or the archive.
      mcpServers: {
        ...(isOn("historico") ? { history: historyServer() } : {}),
        ...(isOn("ferramentas") ? { diff: diffServer(), run: runServer(), page: pageServer() } : {}),
        ...(isOn("conhecimento") ? { knowledge: knowledgeServer() } : {}),
        ...(isOn("codigo-editado") ? { code: codeServer() } : {}),
        ...(isOn("quadro") ? { board: boardServer() } : {}),
      },
    };

    // The tool never reaches the model; `canUseTool` repeats the refusal in
    // case settings bring it back another way.
    const denied = lane.agent.deniedTools ?? [];
    // A file tool with a document exception has to reach the model. Its border
    // is a PreToolUse hook, which runs in every permission mode, unlike
    // `canUseTool` (skipped by acceptEdits and by allow rules in settings).
    const partial = docExtensions(lane.agent)?.length ? denied.filter((t) => FILE_WRITE_TOOLS.has(t)) : [];
    const full = denied.filter((t) => !partial.includes(t));
    if (full.length) options.disallowedTools = full;
    if (partial.length) {
      options.hooks = {
        PreToolUse: [
          {
            matcher: partial.join("|"),
            hooks: [
              async (input) => {
                const { tool_name, tool_input } = input as { tool_name: string; tool_input: unknown };
                if (!partial.includes(tool_name) || writesDocument(lane.agent, tool_name, tool_input)) return {};
                return {
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse" as const,
                    permissionDecision: "deny" as const,
                    permissionDecisionReason: roleDenial(lane.agent, tool_name),
                  },
                };
              },
            ],
          },
        ],
      };
    }

    if (lane.agent.model && lane.agent.model !== "inherit") {
      options.model = lane.agent.model;
    }
    // Resuming is a property of how the conversation was opened, so it belongs
    // to the opener — and only to its first run.
    if (this.resumeId && lane.agent.name === this.agent.name && !this.sdkSessionId) {
      options.resume = this.resumeId;
    }
    return options;
  }

  /**
   * The mode the SDK is given, which is not always the one you picked.
   *
   * `bypassPermissions` is handled here instead of there. Handed to the SDK it
   * short-circuits the whole permission path, and `canUseTool` — the only way a
   * question reaches this console — is never called at all. So the session asks
   * for ordinary permissions and grants them itself in `canUseTool`, which
   * lands in the same place for every "may I?" and keeps the one hook the
   * questions travel on.
   */
  private sdkMode(): PermissionMode {
    return this.permissionMode === "bypassPermissions" ? "default" : this.permissionMode;
  }

  /** Per participant, so a question on screen says who is asking. */
  private canUseToolFor(lane: Lane): CanUseTool {
    return (toolName, input) => {
      // The role comes before any permission, bypass included.
      if (lane.agent.deniedTools?.includes(toolName) && !writesDocument(lane.agent, toolName, input)) {
        return Promise.resolve({ behavior: "deny", message: roleDenial(lane.agent, toolName) });
      }

      // A question is never granted on your behalf — see ALWAYS_ASK.
      if (this.permissionMode === "bypassPermissions" && !ALWAYS_ASK.has(toolName)) {
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }
      if (!ALWAYS_ASK.has(toolName) && this.autoAllow.some((rule) => allowedByRule(rule, toolName, input))) {
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }

      // Reading your own conversation archive has no side effects and no reach
      // outside this machine. Prompting for it would make "look at what we said
      // earlier" cost a click every time, which is the whole point of the tool.
      // `run` earns it twice over: a procedure that asks permission to say which
      // step it is on would be answered by holding the mouse for ten clicks, and
      // the first thing anyone would do is stop reporting progress.
      // Closing a task is the one board call that has to reach a human. The whole
      // point of the board is that the person owns the word "done": an agent
      // reports, and this prompt is where the ok actually happens. So it falls
      // through to the request below while its neighbours are waved past.
      if (toolName === BOARD_CONFIRM_TOOL) {
        // fall through to the permission request
      } else if (
        toolName.startsWith(HISTORY_TOOL_PREFIX) ||
        toolName.startsWith(DIFF_TOOL_PREFIX) ||
        // Only draws on screen; asking every time would train agents to stop showing.
        toolName.startsWith(CODE_TOOL_PREFIX) ||
        toolName.startsWith(KNOWLEDGE_TOOL_PREFIX) ||
        toolName.startsWith(RUN_TOOL_PREFIX) ||
        // Reading the list, reporting work, moving the clock: cheap, reversible,
        // and called often enough that prompting would train everyone to stop
        // reporting. `write_board` is in here too — it refuses to discard an
        // unfinished list on its own, so the guard is in the store, not the click.
        toolName.startsWith(BOARD_TOOL_PREFIX) ||
        // Publishing a page copies an .html the agent already wrote into the
        // console's own directory. That is a smaller disclosure than `diff`,
        // which is allowed here and puts the content in the transcript itself.
        toolName.startsWith(PAGE_TOOL_PREFIX)
      ) {
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }

      return new Promise<PermissionResult>((resolve) => {
        const id = randomUUID();
        const agent = lane.agent.name;
        const isQuestion = toolName === "AskUserQuestion";
        const timer = setTimeout(
          () => {
            this.pending.delete(id);
            resolve({
              behavior: "deny",
              message: isQuestion
                ? "The user did not answer in time. Do not assume an answer — ask again or proceed only on what is already decided."
                : "Timed out waiting for approval.",
            });
            this.emitEvent({ type: "permission_resolved", id });
          },
          this.permissionTimeoutMs ?? (isQuestion ? QUESTION_TIMEOUT_MS : PERMISSION_TIMEOUT_MS),
        );

        this.pending.set(id, { id, toolName, input, agent, resolve, timer });
        this.emitEvent({ type: "permission_request", id, toolName, input, agent });
      });
    };
  }

  private startLane(lane: Lane): void {
    lane.stream = query({ prompt: lane.input, options: this.buildOptions(lane) });
    void this.pump(lane);
  }

  private async pump(lane: Lane): Promise<void> {
    try {
      for await (const raw of lane.stream!) {
        // Our own prompts come back on the output stream; `send` already
        // broadcast them, so drop the echo. Tool results arrive as `user`
        // messages too — those carry structured content and must pass through.
        if (raw.type === "user" && !hasToolResult(raw)) continue;

        // Signed, so the thread can say who said it. Everything this
        // participant produces carries its name — partials too, so the
        // "escrevendo…" line can name who is typing.
        const message = { ...raw, agent: lane.agent.name } as unknown as SDKMessage;

        // Partials are live-only: they are broadcast as they arrive and kept
        // nowhere. Persisting them tripled the file and, worse, desynced disk
        // indices from the ones the client sees — and holding them in the
        // replay buffer was the same bug one layer up, since every index this
        // class hands out (`tail`, `forget`) is a position in the file. It also
        // meant reconnecting mid-turn replayed every past delta into the live
        // bubble.
        if (raw.type !== "stream_event") {
          this.transcript.push(message);
          appendMessage(this.id, message);
        }

        if (raw.type === "system" && raw.subtype === "init") {
          lane.sdkSessionId = raw.session_id;
          if (lane.agent.name === this.agent.name) this.sdkSessionId = raw.session_id;
          saveMeta(this.summary());
        }
        this.emitEvent({ type: "message", message });

        // A `result` message closes the turn; the lane stays open for the next
        // one because its input queue is still live.
        if (raw.type === "result") {
          this.lastActivityAt = new Date().toISOString();
          saveMeta(this.summary());
          this.emitEvent({ type: "session", session: this.summary() });
          const text = (raw as { result?: unknown }).result;
          lane.settle?.(typeof text === "string" ? text : undefined);
        }
      }
    } catch (error) {
      this.emitEvent({ type: "error", error: error instanceof Error ? error.message : String(error) });
    } finally {
      // This participant's process is gone; the conversation is not. Calling it
      // again opens a fresh lane, which catches up like a newcomer would.
      if (this.lanes.get(lane.agent.name) === lane) this.lanes.delete(lane.agent.name);
      lane.input.close();
      lane.settle?.(undefined);
    }
  }

  /**
   * Update what the conversation list shows. Broadcast so the open row changes
   * as the reply lands; persisted so a row you have not opened still shows it.
   */
  private setPreview(text: string): void {
    const next = oneLine(text);
    if (!next || next === this.preview) return;
    this.preview = next;
    saveMeta(this.summary());
    this.emitEvent({ type: "session", session: this.summary() });
  }

  /**
   * The list's real payoff: not the first prompt verbatim (`title`), not
   * whatever was last said (that read as a chat log, not a list of projects) —
   * a short "assunto principal" label, "Projeto FAMPE" style. Asked for once,
   * off to the side of the real turn: a cheap model, no tools, a single reply,
   * so it never competes with the agent's own work for time or budget. A
   * failure here is silent and costs nothing — the row just keeps showing
   * `title` (see the fallback in the client), which is always there.
   */
  private async requestSubject(text: string, files: FileInput[], images: ImageInput[]): Promise<void> {
    const said =
      text.trim() || files.map((f) => f.name).join(", ") || `${images.length} imagem(ns) anexada(s)`;
    const label = await subjectFor(said);
    if (label) this.setPreview(label);
  }

  /** The subject, as you named it. Wins over the generated label for good. */
  rename(subject: string): void {
    this.setPreview(subject);
  }

  /**
   * Re-asks for the label on a conversation that predates this feature, or
   * whose first attempt never landed — `title` stands in for the first
   * message, since the original text itself is never kept around. Fire-and-
   * forget, same as the first time; see `requestSubject`.
   */
  /**
   * Your last message and every reply after it, as names and text. What a
   * reader needs to tell whether the conversation ended waiting on you.
   */
  lastExchange(): {
    person?: string;
    /** How many messages you have sent here, to tell a new answer from an old one. */
    personCount: number;
    replies: { who: string; text: string }[];
    subject: string;
  } {
    const talk = this.talkSince(0);
    let start = talk.length - 1;
    while (start >= 0 && talk[start].who !== PERSON) start--;
    return {
      person: start >= 0 ? talk[start].text : undefined,
      personCount: talk.filter((t) => t.who === PERSON).length,
      replies: talk.slice(start + 1).map(({ who, text }) => ({ who, text })),
      subject: this.preview ?? this.title ?? this.id.slice(0, 8),
    };
  }

  recomputeSubject(): void {
    if (this.title) void this.requestSubject(this.title, [], []);
  }

  private setState(state: SessionState): void {
    if (this.state === state) return;
    this.state = state;
    this.emitEvent({ type: "state", state });
  }

  private emitEvent(event: ServerEvent): void {
    this.emit("event", event);
  }
}

/**
 * What a newcomer reads before its first turn: the latest talk, newest kept
 * first, until either budget runs out. Older history is a tool call away, and
 * the history note tells it so.
 */
function recent(talk: Talk[]): Talk[] {
  const kept: Talk[] = [];
  let chars = 0;
  for (let index = talk.length - 1; index >= 0 && kept.length < NEWCOMER_ITEMS; index--) {
    const size = Math.min(talk[index].text.length, ITEM_CHARS);
    if (kept.length > 0 && chars + size > NEWCOMER_CHARS) break;
    chars += size;
    kept.unshift(talk[index]);
  }
  return kept;
}

/** Emits `settled` with the session each time a conversation stops talking. */
export class SessionRegistry extends EventEmitter {
  private sessions = new Map<string, AgentSession>();

  create(opts: SessionOptions): AgentSession {
    const session = new AgentSession(opts);
    this.sessions.set(session.id, session);
    session.on("settled", () => this.emit("settled", session));
    return session;
  }

  get(id: string): AgentSession | undefined {
    return this.sessions.get(id);
  }

  list(): SessionSummary[] {
    return [...this.sessions.values()].map((s) => s.summary());
  }

  remove(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    session.close();
    this.sessions.delete(id);
    return true;
  }
}
