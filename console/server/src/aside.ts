import { query, type EffortLevel, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentSpec } from "./agents.js";

/**
 * A side question about a selected passage, answered by the same agent in a
 * fork that is never written anywhere: `forkSession` leaves the original
 * untouched, `persistSession: false` keeps the fork off disk, and nothing goes
 * through the console transcript. Close the bubble and the exchange is gone.
 */

export type AsideExchange = { question: string; answer: string };

export type AsideRequest = {
  agent: AgentSpec;
  cwd: string;
  effort?: EffortLevel;
  /** SDK session to fork. Without one, `recent` carries the context as text. */
  sdkSessionId?: string;
  recent?: string;
  quote: string;
  question: string;
  thread: AsideExchange[];
  signal: AbortSignal;
};

// Read only: what changes the world has to be on record, and this exchange is not.
const READ_ONLY = ["Read", "Grep", "Glob"];

function prompt(req: AsideRequest, withContext: boolean): string {
  const parts = [
    "<pergunta-lateral>",
    "O usuário selecionou um trecho desta conversa e quer tirar uma dúvida pontual sobre ele. " +
      "Isto é um parêntese, fora do fio: responda curto e direto, em cima do trecho. Não retome " +
      "nem avance a tarefa em andamento, não edite nada e não proponha próximos passos dela. " +
      "Use ferramenta só se for indispensável ler algo para responder. Nada desta troca fica " +
      "registrado na conversa.",
  ];
  if (withContext && req.recent) parts.push(`<conversa-recente>\n${req.recent}\n</conversa-recente>`);
  parts.push(`<trecho>\n${req.quote}\n</trecho>`);
  if (req.thread.length) {
    parts.push(
      "<balao>\n" +
        req.thread.map((t) => `Usuário: ${t.question}\nVocê: ${t.answer}`).join("\n\n") +
        "\n</balao>",
    );
  }
  parts.push("</pergunta-lateral>", "", req.question);
  return parts.join("\n");
}

function options(req: AsideRequest, fork: boolean, abort: AbortController): Options {
  return {
    cwd: req.cwd,
    systemPrompt: { type: "preset", preset: "claude_code", append: req.agent.prompt },
    settingSources: ["user", "project", "local"],
    tools: READ_ONLY,
    permissionMode: "default",
    // No permission screen for a bubble that disappears: anything else is refused.
    canUseTool: async (toolName, input) =>
      READ_ONLY.includes(toolName)
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "Pergunta lateral: só leitura." },
    effort: req.effort ?? "medium",
    maxTurns: 8,
    includePartialMessages: true,
    persistSession: false,
    abortController: abort,
    ...(req.agent.model && req.agent.model !== "inherit" ? { model: req.agent.model } : {}),
    ...(fork && req.sdkSessionId ? { resume: req.sdkSessionId, forkSession: true } : {}),
  };
}

function textDelta(message: SDKMessage): string {
  if (message.type !== "stream_event") return "";
  const event = message.event as { type?: string; delta?: { type?: string; text?: string } };
  return event.type === "content_block_delta" && event.delta?.type === "text_delta"
    ? (event.delta.text ?? "")
    : "";
}

async function* run(req: AsideRequest, fork: boolean): AsyncGenerator<string> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  req.signal.addEventListener("abort", stop);
  try {
    let wrote = false;
    for await (const message of query({ prompt: prompt(req, !fork), options: options(req, fork, abort) })) {
      const text = textDelta(message);
      if (text) {
        wrote = true;
        yield text;
      }
      // Between two tool calls the model speaks again; without a break both would glue together.
      if (message.type === "assistant" && wrote) yield "\n\n";
      if (message.type === "result" && message.subtype !== "success" && !wrote) {
        throw new Error(`a resposta falhou (${message.subtype})`);
      }
    }
  } finally {
    req.signal.removeEventListener("abort", stop);
  }
}

export async function* ask(req: AsideRequest): AsyncGenerator<string> {
  if (!req.sdkSessionId) {
    yield* run(req, false);
    return;
  }
  // The SDK session may be gone from disk; a fork that fails before saying
  // anything falls back to the context as text.
  let started = false;
  try {
    for await (const chunk of run(req, true)) {
      started = true;
      yield chunk;
    }
  } catch (error) {
    if (started || req.signal.aborted) throw error;
    yield* run(req, false);
  }
}

/** The last few exchanges as plain text, tool traffic left out. */
export function recentText(transcript: unknown[], turns = 6, limit = 12_000): string {
  const lines: string[] = [];
  let seen = 0;
  for (let i = transcript.length - 1; i >= 0 && seen < turns; i--) {
    const m = transcript[i] as { type?: string; message?: { content?: unknown } };
    if (m.type !== "user" && m.type !== "assistant") continue;
    const content = m.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((b) => b && typeof b === "object" && (b as { type?: string }).type === "text")
              .map((b) => String((b as { text?: unknown }).text ?? ""))
              .join("\n")
          : "";
    if (!text.trim()) continue;
    lines.unshift(`${m.type === "user" ? "Usuário" : "Você"}: ${text.trim()}`);
    if (m.type === "user") seen++;
  }
  const joined = lines.join("\n\n");
  return joined.length > limit ? joined.slice(-limit) : joined;
}
