import type { ContentBlock, ImageSource, SdkMessage, TextFile } from "./types";

/** The wrapper the server puts around an attached file. */
const FILE_BLOCK = /^<file name="([^"]*)">\n([\s\S]*)\n<\/file>$/;

/**
 * One line of the conversation as a person reads it: something you said, or
 * everything the agent did between two of your prompts folded into a single
 * reply. The bubble shows `text` and `images`; `blocks` is the work behind it —
 * thinking, tool calls, results — and only ever surfaces in the drawer.
 */
/** The stalled-task notice, as it travels in the transcript. */
export type StalledNotice = {
  /** The threshold it was measured against. */
  days: number;
  tasks: {
    id: number;
    title: string;
    /** Days since anything happened to it. */
    days: number;
    /** `nunca começou` | `travada em andamento` | `esperando seu ok`. */
    kind: string;
    claimedBy: string | null;
  }[];
};

export type Turn = {
  key: string;
  /** `note` is a divider in the thread, not something anyone said. */
  side: "out" | "in" | "note";
  text: string;
  images: ImageSource[];
  /** Files you attached — kept out of `text` so the bubble stays readable. */
  files: TextFile[];
  /** Which stored messages make up this bubble — what deleting it removes. */
  indices: number[];
  /** When it happened, for the dividers. Only the seam markers carry one. */
  at?: string;
  /**
   * Which participant said it — on a reply, and on the "entrou na conversa"
   * note. Absent on replies from before groups existed, which were the
   * conversation's opener.
   */
  agent?: string;
  /**
   * A notice the console wrote on its own — tasks that stopped moving. Present
   * only on those notes, and what tells `Chat` to draw a card instead of a rule.
   */
  stalled?: StalledNotice;
  blocks: ContentBlock[];
  tools: number;
  done: boolean;
  /** What this reply cost, once it finishes. */
  meta?: TurnMeta;
};

/**
 * The bill for one reply.
 *
 * `costUsd` is this turn alone: the SDK reports a running total for the whole
 * run, so it only becomes a per-turn number after subtracting the previous one.
 * Everything else here is already per turn.
 */
export type TurnMeta = {
  subtype: string;
  /** Round trips to the model inside this one reply. */
  steps?: number;
  seconds?: number;
  costUsd?: number;
  /** Everything that travelled: fresh input, cached input, and output. */
  tokens?: number;
  cacheRead?: number;
};

function textOf(blocks: ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => String((block as { text: unknown }).text).trim())
    .filter((text) => text && !FILE_BLOCK.test(text))
    .join("\n\n");
}

/** Attached files, pulled back out of the blocks the server wrapped them in. */
function filesOf(blocks: ContentBlock[]): TextFile[] {
  const files: TextFile[] = [];
  for (const block of blocks) {
    if (block.type !== "text") continue;
    const match = FILE_BLOCK.exec(String((block as { text: unknown }).text).trim());
    if (match) files.push({ name: match[1], text: match[2] });
  }
  return files;
}

function imagesOf(blocks: ContentBlock[]): ImageSource[] {
  return blocks
    .filter((block) => block.type === "image")
    .map((block) => (block as { source: ImageSource }).source)
    .filter(Boolean);
}

/**
 * A `user` message is either your prompt or the results of the tools the agent
 * just ran. Only the latter carries `tool_result` blocks — which is what keeps
 * a prompt with an image attached from being mistaken for the agent's work.
 */
function isToolResults(blocks: ContentBlock[]): boolean {
  return blocks.some((block) => block.type === "tool_result");
}

function resultMeta(
  message: Extract<SdkMessage, { type: "result" }>,
  previousTotal: number | undefined,
): TurnMeta {
  const total = message.total_cost_usd;
  // The running total resets when the agent process restarts; a drop means this
  // turn is the start of a new run and its value is already the turn's own.
  const costUsd =
    total == null
      ? undefined
      : previousTotal == null || total < previousTotal
        ? total
        : total - previousTotal;

  const u = message.usage ?? {};
  const tokens =
    (u.input_tokens ?? 0) +
    (u.output_tokens ?? 0) +
    (u.cache_read_input_tokens ?? 0) +
    (u.cache_creation_input_tokens ?? 0);

  return {
    subtype: message.subtype,
    steps: message.num_turns ?? undefined,
    seconds: message.duration_ms != null ? message.duration_ms / 1000 : undefined,
    costUsd,
    tokens: tokens > 0 ? tokens : undefined,
    cacheRead: u.cache_read_input_tokens,
  };
}

/** Who produced a message, when a participant did. */
function speaker(message: SdkMessage): string | undefined {
  return typeof message.agent === "string" ? message.agent : undefined;
}

export function toTurns(messages: SdkMessage[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | undefined;
  /** Previous running total, to turn the next one into a per-turn cost. */
  let previousTotal: number | undefined;

  /**
   * The reply being folded together. A different participant speaking closes
   * the previous one: in a group, Tony's answer and House's answer to the same
   * message are two bubbles, not one.
   */
  const agentTurn = (index: number, agent: string | undefined): Turn => {
    if (current && agent !== undefined && current.agent !== agent) current = undefined;
    if (!current) {
      current = {
        key: `a${index}`,
        side: "in",
        agent,
        text: "",
        images: [],
        files: [],
        indices: [],
        blocks: [],
        tools: 0,
        done: false,
      };
      turns.push(current);
    }
    return current;
  };

  const prompt = (index: number, blocks: ContentBlock[], text: string): void => {
    current = undefined;
    turns.push({
      key: `u${index}`,
      side: "out",
      text,
      images: imagesOf(blocks),
      files: filesOf(blocks),
      indices: [index],
      blocks,
      tools: 0,
      done: true,
    });
  };

  messages.forEach((message, index) => {
    switch (message.type) {
      case "user": {
        const content = message.message.content;
        if (typeof content === "string") {
          prompt(index, [], content);
          return;
        }
        if (isToolResults(content)) {
          const turn = agentTurn(index, speaker(message));
          turn.blocks.push(...content);
          turn.indices.push(index);
          return;
        }
        prompt(index, content, textOf(content));
        return;
      }
      case "assistant": {
        const turn = agentTurn(index, speaker(message));
        turn.blocks.push(...message.message.content);
        turn.indices.push(index);
        return;
      }
      case "result":
        if (current) {
          current.done = true;
          current.meta = resultMeta(message, previousTotal);
          current.indices.push(index);
        }
        previousTotal = message.total_cost_usd ?? previousTotal;
        current = undefined;
        return;
      case "system":
        // The console's own notice: work that stopped moving. Same family as the
        // seam below — nobody said it — but it carries data, so it gets a card.
        if (message.subtype === "stalled") {
          current = undefined;
          turns.push({
            key: `s${index}`,
            side: "note",
            text: "paradas",
            at: typeof message.at === "string" ? message.at : undefined,
            stalled: {
              days: typeof message.days === "number" ? message.days : 3,
              tasks: Array.isArray(message.tasks) ? (message.tasks as StalledNotice["tasks"]) : [],
            },
            images: [],
            files: [],
            indices: [index],
            blocks: [],
            tools: 0,
            done: true,
          });
          return;
        }
        // Somebody joined the conversation, or a hand-off between agents was
        // refused for having gone around too many times. Dividers either way:
        // the console noticed, nobody said it.
        if (message.subtype === "joined" || message.subtype === "hop_limit") {
          current = undefined;
          turns.push({
            key: `j${index}`,
            side: "note",
            text: message.subtype,
            agent: speaker(message),
            at: typeof message.at === "string" ? message.at : undefined,
            images: [],
            files: [],
            indices: [index],
            blocks: [],
            tools: 0,
            done: true,
          });
          return;
        }
        // Where one agent left off and the next picked up with a blank slate.
        if (message.subtype !== "archived") return;
        current = undefined;
        turns.push({
          key: `n${index}`,
          side: "note",
          text: "archived",
          // The marker was stamped when the previous agent stopped, so the
          // divider can say when the conversation above it ended — which is the
          // one thing you want from a seam you are scrolling past.
          at: typeof message.at === "string" ? message.at : undefined,
          images: [],
          files: [],
          indices: [index],
          blocks: [],
          tools: 0,
          done: true,
        });
        return;
      default:
        return; // stream_event carries nothing a reader needs
    }
  });

  for (const turn of turns) {
    if (turn.side !== "in") continue;
    turn.text = textOf(turn.blocks);
    turn.tools = turn.blocks.filter((block) => block.type === "tool_use").length;
  }

  return turns;
}
