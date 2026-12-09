import { query } from "@anthropic-ai/claude-agent-sdk";
import { addFromBoard, confirmTask, currentBoard, linkSession, updateTask } from "./board.js";
import { openDb } from "./db.js";
import { isOn } from "./features.js";
import type { AgentSession, SessionRegistry } from "./session.js";

/**
 * What a conversation asks of you lands on the board, linked to it.
 *
 * Every time a conversation stops talking, the cheap model reads your last
 * message and the replies after it, and answers one question: is it now
 * waiting on you? A yes becomes one task per conversation, titled as the thing
 * to do. A later ask in the same conversation rewrites that task instead of
 * stacking a second one. When you answer and the conversation stops asking,
 * the task closes itself: your reply is the human yes the board asks for.
 */

const MODEL = "claude-haiku-5-5";

/** The tail of a long reply is where the question sits. */
const REPLY_CHARS = 6_000;

const PROMPT = [
  "Você lê o fim de uma conversa entre uma pessoa e agentes de IA e diz se os agentes",
  "terminaram esperando algo DA PESSOA para seguir.",
  "",
  "Conta como pedido: uma decisão ou aprovação que a pessoa precisa dar; uma informação,",
  "arquivo ou acesso que só ela tem; algo que ela precisa fazer fora do chat (rodar, revisar,",
  "mandar mensagem, ligar a VPN). Um 'posso aplicar?' que bloqueia o trabalho conta.",
  "",
  "Só vale o que os agentes pediram com todas as letras. Nunca deduza um pedido que eles",
  "não fizeram: um trabalho dado como concluído, sem pergunta, é {\"pedido\": null}, mesmo",
  "que pareça prudente conferir.",
  "",
  "Não conta: oferta opcional no fim de um trabalho concluído ('se quiser, posso...'),",
  "pergunta retórica, resumo do que foi feito, perguntas sobre o próprio quadro de tarefas.",
  "",
  "Responda só com JSON, sem texto fora dele:",
  '{"pedido": "<o que a pessoa precisa fazer, no imperativo, até 70 caracteres, objetivo>", "detalhe": "<uma frase curta, até 140 caracteres, com o contexto mínimo>"}',
  'ou {"pedido": null} quando nada espera a pessoa.',
  "Se houver vários pedidos, junte no título o principal e cite os outros no detalhe.",
].join("\n");

type Verdict = { pedido: string | null; detalhe?: string };

async function readAsk(exchange: ReturnType<AgentSession["lastExchange"]>): Promise<Verdict | undefined> {
  const said = [
    `Assunto da conversa: ${exchange.subject}`,
    exchange.person ? `\nPessoa:\n${exchange.person.slice(0, 2_000)}` : "",
    ...exchange.replies.map((r) => `\n${r.who}:\n${r.text.slice(-REPLY_CHARS)}`),
  ].join("\n");
  try {
    let text = "";
    for await (const message of query({
      prompt: said,
      options: { model: MODEL, tools: [], maxTurns: 1, systemPrompt: PROMPT },
    })) {
      if (message.type !== "assistant") continue;
      for (const block of (message.message.content ?? []) as { type: string; text?: string }[]) {
        if (block.type === "text" && block.text) text += block.text;
      }
    }
    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    if (!json) return undefined;
    const parsed = JSON.parse(json) as Verdict;
    return typeof parsed.pedido === "string" && parsed.pedido.trim() ? parsed : { pedido: null };
  } catch {
    return undefined;
  }
}

function table() {
  const db = openDb();
  db.exec(
    `CREATE TABLE IF NOT EXISTS chat_requests (
       session_id TEXT PRIMARY KEY,
       task_id INTEGER NOT NULL,
       person_count INTEGER NOT NULL DEFAULT 0,
       created_at TEXT NOT NULL DEFAULT (datetime('now'))
     )`,
  );
  return db;
}

/** The task this conversation's ask lives in, while it is still open on the current board. */
function openTaskOf(sessionId: string): { id: number; personCount: number } | undefined {
  const row = table()
    .prepare("SELECT task_id AS id, person_count AS personCount FROM chat_requests WHERE session_id = ?")
    .get(sessionId) as { id: number; personCount: number } | undefined;
  if (!row) return undefined;
  const task = currentBoard()?.tasks.find((t) => t.id === row.id);
  return task && task.status !== "done" && task.status !== "dropped" ? row : undefined;
}

export async function syncRequest(session: AgentSession): Promise<void> {
  const exchange = session.lastExchange();
  if (exchange.replies.length === 0) return;
  const verdict = await readAsk(exchange);
  if (!verdict) return;

  const open = openTaskOf(session.id);
  const title = verdict.pedido?.trim().slice(0, 120);
  const note = [verdict.detalhe?.trim(), `conversa: ${exchange.subject}`].filter(Boolean).join(" · ");

  if (!title) {
    // Only your own answer closes it; a turn started by anything else leaves it open.
    if (open && exchange.personCount > open.personCount) confirmTask(open.id);
    return;
  }
  if (open) {
    updateTask(open.id, { title, note });
    table().prepare("UPDATE chat_requests SET person_count = ? WHERE session_id = ?").run(exchange.personCount, session.id);
    return;
  }
  const before = new Set(currentBoard()?.tasks.map((t) => t.id) ?? []);
  const board = addFromBoard({ title, note });
  const created = board.tasks.find((t) => !before.has(t.id));
  if (!created) return;
  linkSession(created.id, session.id);
  table()
    .prepare("INSERT OR REPLACE INTO chat_requests (session_id, task_id, person_count) VALUES (?, ?, ?)")
    .run(session.id, created.id, exchange.personCount);
}

export function watchRequests(registry: SessionRegistry): void {
  registry.on("settled", (session: AgentSession) => {
    if (!isOn("pedidos")) return;
    syncRequest(session).catch((error) => console.error(`[pedidos] ${error instanceof Error ? error.message : error}`));
  });
}
