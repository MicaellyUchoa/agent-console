export type PermissionMode = "default" | "dontAsk" | "bypassPermissions" | "plan";

/**
 * How hard the model works per turn. Lower means fewer, more consolidated tool
 * calls — the lever on round trips, since each tool call is another trip.
 */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * A person's own read on a conversation, separate from whether an agent is
 * behind it. "Ended" already answers "is anyone home" (`archived`, below);
 * this answers "do I still care about this topic". Absent reads as `"active"`,
 * so history saved before this field existed doesn't need a migration.
 */
export type TopicStatus = "active" | "waiting";

export type Agent = {
  name: string;
  /** Shown instead of `name` wherever the UI displays the persona to a
   * person — `name` stays the plumbing (session creation, avatar lookup). */
  displayName?: string;
  /** `voice:` in the persona's frontmatter: a system voice name. */
  voice?: string;
  description: string;
  why: string;
  model: string;
  prompt: string;
  source: string;
  role?: "manager";
};

export type SessionSummary = {
  id: string;
  agent: string;
  cwd: string;
  model: string;
  permissionMode: PermissionMode;
  effort?: EffortLevel;
  state: "idle" | "running";
  sdkSessionId?: string;
  createdAt: string;
  title?: string;
  /** "Projeto FAMPE" style: the chat's main subject. What the list shows — falls back to `title`. */
  preview?: string;
  /** Read back from disk: history you can read but no longer talk to. */
  archived?: boolean;
  /** See `TopicStatus`. */
  topicStatus?: TopicStatus;
  /** Última mensagem enviada ou resposta recebida. Ausente vale `createdAt`. */
  lastActivityAt?: string;
  /** Prompts sent while a turn was running, still waiting theirs. Absent reads as 0. */
  queuedTurns?: number;
  /** Everyone in the conversation, opener first. Absent reads as just `agent`. */
  participants?: string[];
  /** Who answers a message that tags nobody. Absent means `agent`. */
  lastSpeaker?: string;
  /** The participant whose turn is running right now. */
  speaking?: string;
  /** Opened by an autonomous run: reached from the Autônomos tab, kept out of the list. */
  autonomous?: boolean;
};

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Live images carry their bytes; stored ones point at `/api/uploads`. */
export type ImageSource =
  | { type: "base64"; media_type: string; data: string }
  | { type: "url"; url: string };

/**
 * Something staged in the composer, not yet sent. An image travels as bytes;
 * a text file travels as its content, inlined into the prompt — the agent
 * shouldn't need a Read (and a permission prompt) to see what you attached.
 */
export type Attachment =
  | { kind: "image"; id: string; name: string; mediaType: ImageMediaType; data: string }
  | { kind: "text"; id: string; name: string; text: string; bytes: number };

/** A text file as it travels on the wire and comes back in the transcript. */
export type TextFile = { name: string; text: string };

/**
 * Plan quota. Belongs to the account, and only readable while some agent is
 * running — `available: false` means nobody was there to ask, not zero usage.
 */
export type PlanLimits =
  | { available: false; reason: "no-agent" | "unsupported" }
  | {
      available: true;
      subscription?: string;
      windows: { name: string; utilization: number; resetsAt?: string }[];
    };

/** What a conversation cost, and what prompt caching saved on it. */
export type Usage = {
  turns: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  savedByCacheUsd: number;
  /** Why the saving is not exact, when it isn't. Absent means it is. */
  caveat?: string;
  models: string[];
  /** Past conversation the agent pulled in on demand, rather than up front. */
  history: { calls: number; tokens: number };
};

/** A conversation the smart search thinks fits your description, and why. */
export type SmartHit = {
  sessionId: string;
  why: string;
  title?: string;
  preview?: string;
  agent: string;
  participants?: string[];
  createdAt: string;
};

/** One conversation that matched a content search, with why it matched. */
export type SessionHit = {
  sessionId: string;
  title?: string;
  agent?: string;
  hits: number;
  snippet: string;
};

export type PermissionRequest = {
  id: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Which participant is asking. */
  agent?: string;
};

/**
 * Answering a permission request. `updatedInput` rewrites the tool's input
 * (how an answered question travels); `message` explains a deny to the agent.
 */
export type RespondToPermission = (
  id: string,
  behavior: "allow" | "deny",
  detail?: { updatedInput?: Record<string, unknown>; message?: string },
) => void;

/** One choice offered by `AskUserQuestion`. */
export type QuestionOption = {
  label: string;
  description?: string;
  preview?: string;
};

export type Question = {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
};

/**
 * `AskUserQuestion` arrives as an ordinary permission request, but answering it
 * is not allow/deny: the UI is expected to collect the answers and hand them
 * back in `updatedInput.answers`, keyed by question text (multi-select joined
 * by commas). The tool then returns those answers to the model.
 *
 * Returns null whenever the payload isn't a question set we can render, so a
 * shape we don't recognise falls back to the raw JSON view instead of crashing.
 */
export function readQuestions(permission: PermissionRequest): Question[] | null {
  if (permission.toolName !== "AskUserQuestion") return null;
  const questions = (permission.input as { questions?: unknown }).questions;
  if (!Array.isArray(questions) || questions.length === 0) return null;

  const parsed: Question[] = [];
  for (const raw of questions) {
    if (!raw || typeof raw !== "object") return null;
    const { question, header, options, multiSelect } = raw as Record<string, unknown>;
    if (typeof question !== "string" || !Array.isArray(options) || options.length === 0) return null;

    const parsedOptions: QuestionOption[] = [];
    for (const option of options) {
      if (!option || typeof option !== "object") return null;
      const { label, description, preview } = option as Record<string, unknown>;
      if (typeof label !== "string") return null;
      parsedOptions.push({
        label,
        description: typeof description === "string" ? description : undefined,
        preview: typeof preview === "string" ? preview : undefined,
      });
    }

    parsed.push({
      question,
      header: typeof header === "string" ? header : undefined,
      options: parsedOptions,
      multiSelect: multiSelect === true,
    });
  }
  return parsed;
}

/**
 * Only the parts of the SDK message stream this UI reads. The server forwards
 * messages verbatim, so anything not modelled here is still present at runtime.
 */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "image"; source: ImageSource }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content?: unknown; is_error?: boolean }
  | { type: string; [key: string]: unknown };

export type SdkMessage =
  | { type: "system"; subtype: string; session_id?: string; [key: string]: unknown }
  | { type: "assistant"; message: { content: ContentBlock[] }; [key: string]: unknown }
  | { type: "user"; message: { content: string | ContentBlock[] }; [key: string]: unknown }
  | {
      type: "result";
      subtype: string;
      result?: string;
      is_error?: boolean;
      num_turns?: number;
      duration_ms?: number;
      /** Cumulative across the SDK run, not this turn — subtract to get the turn. */
      total_cost_usd?: number;
      /** This one *is* per turn. */
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
      [key: string]: unknown;
    }
  | { type: "stream_event"; event: Record<string, unknown>; [key: string]: unknown };

/** How full a live conversation's context is, and what is taking the room. */
export type ContextUsage = {
  used: number;
  max: number;
  percentage: number;
  compactAt?: number;
  categories: { name: string; tokens: number }[];
};

export type TaskStatus = "todo" | "active" | "reported" | "done" | "dropped";

/**
 * One task on the board. `seconds` is time already banked; while a task is
 * active the clock is still running, so the elapsed total is that plus the time
 * since `startedAt` — which the bar computes locally and ticks, instead of
 * asking the server once a second.
 */
export type Task = {
  id: number;
  title: string;
  note?: string;
  rank: number;
  status: TaskStatus;
  /** The agent on it right now — the face the bar shows. */
  claimedBy?: string;
  reportedBy?: string;
  reportedAt?: string;
  startedAt?: string;
  doneAt?: string;
  seconds: number;
  createdAt: string;
  /** Detailed kanban: a `todo` task studied (spike) or stuck (blocked). */
  lane?: TaskLane;
  branches?: string[];
  links?: string[];
  /** Conversations opened for this task, oldest first. */
  sessions?: string[];
  /** What those conversations cost so far, at API list price. */
  costUsd?: number;
};

export type TaskLane = "spike" | "blocked";

export type Board = {
  id: number;
  name: string;
  createdAt: string;
  tasks: Task[];
  done: number;
  total: number;
  awaiting: number;
};

/**
 * A list that has been closed. Closed, not deleted — writing a new list ends
 * the previous one and keeps it, because how long each task took is the whole
 * reason the durations are measured.
 */
export type PastBoard = { name: string; closedAt: string; tasks: Task[] };

/**
 * A slice of a conversation and where it starts.
 *
 * `offset` travels with the messages because a turn's `indices` are positions in
 * the stored transcript, and deleting one is "remove line N" — a window read as
 * if it began at zero would delete the wrong message.
 */
export type Window = { messages: SdkMessage[]; offset: number; total: number };

export type ServerEvent =
  | { type: "session"; session: SessionSummary }
  | { type: "state"; state: "idle" | "running" }
  /** Announced before the replay: where the messages that follow begin. */
  | { type: "history"; offset: number; total: number }
  | { type: "message"; message: SdkMessage }
  | {
      type: "permission_request";
      id: string;
      toolName: string;
      input: Record<string, unknown>;
      agent?: string;
    }
  | { type: "permission_resolved"; id: string }
  /** The board changed, somewhere. No payload — the client refetches. */
  | { type: "board" }
  | { type: "stderr"; text: string }
  | { type: "error"; error: string }
  | { type: "closed" };

/** One agent that runs on a schedule, as `autonomos.json` declares it. */
export type AutonomousConfig = {
  agent: string;
  enabled: boolean;
  at: string | string[];
  days?: number[];
  cwd?: string;
  prompt: string;
  description?: string;
  params?: Record<string, string>;
  allow: string[];
};

export type AutonomousRun = {
  id: number;
  agent: string;
  day: string;
  trigger: "agenda" | "manual";
  sessionId?: string;
  status: "rodando" | "ok" | "erro" | "interrompida";
  startedAt: string;
  endedAt?: string;
  summary?: string;
  slot?: string;
  review?: number;
  seenAt?: string;
};

export type AutonomousEntry = {
  config: AutonomousConfig;
  next?: string;
  /** A tool outside the allow list is waiting for your answer, in the running conversation. */
  waiting: boolean;
  runs: AutonomousRun[];
};

export type TimelineItem = {
  at?: string;
  kind: "passo" | "despacho" | "ferramenta" | "aviso";
  text: string;
  who?: string;
  count?: number;
};
