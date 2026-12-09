import { query } from "@anthropic-ai/claude-agent-sdk";
import { digestText, messageCounts, readCards, writeCard } from "./db.js";
import { listStored } from "./store.js";

/**
 * Finding a conversation by what it was about, not by the words in it.
 *
 * The content search matches text: it finds "draft" if you type "draft". What
 * it cannot do is take "aquela conversa sobre a métrica de review que estava
 * errada" and land on the one where those words never appear together. This
 * does that in two steps, both on the cheapest model:
 *
 * 1. Each conversation gets a card — subject, what happened, the names worth
 *    searching by — written once from the conversation's text (no tool output)
 *    and rewritten when the conversation has grown since.
 * 2. A search hands every card and your description to the model and asks
 *    which ones fit, best first, with a line on why.
 *
 * Cards, not transcripts, because the archive is tens of megabytes and the
 * cards for all of it fit in one request.
 */

const MODEL = "claude-haiku-5-5";

/** Enough of a conversation to say what it was about: its start and its end. */
const CARD_SOURCE_CHARS = 24_000;

/** A card is rewritten once its conversation has grown by this much. */
const STALE_AFTER_MESSAGES = 40;

/** At most this many conversations shown back. */
const MAX_RESULTS = 5;

const CARD_PROMPT = [
  "Você recebe o texto de uma conversa entre uma pessoa e um ou mais agentes de IA.",
  "Escreva uma ficha curta em português para ajudar a pessoa a reencontrar essa conversa depois,",
  "lembrando só vagamente do que era. Use exatamente este formato, sem nada antes ou depois:",
  "",
  "Assunto: <uma linha>",
  "Resumo: <2 a 3 frases: o que a pessoa queria e o que aconteceu>",
  "Decisões e resultados: <o que foi decidido, entregue ou ficou pendente; 'nenhum' se nada>",
  "Termos: <nomes próprios que alguém usaria para buscar: sistemas, repositórios, PRs, tickets, pessoas, canais, métricas, produtos>",
].join("\n");

const SEARCH_PROMPT = [
  "Você ajuda uma pessoa a reencontrar uma conversa antiga. Ela descreve do que lembra,",
  "de forma vaga, e você recebe a ficha de cada conversa.",
  "Escolha as conversas que mais combinam com a descrição, da mais provável para a menos.",
  `No máximo ${MAX_RESULTS}. Deixe de fora as que não têm relação; pode não haver nenhuma.`,
  "Considere sinônimos, o assunto por trás das palavras e pistas de data ou de quem participou.",
  "Responda só com um array JSON, sem texto fora dele:",
  '[{"id": "<id de 8 caracteres>", "why": "<uma frase curta em português dizendo por que combina>"}]',
].join("\n");

export type SmartHit = {
  sessionId: string;
  why: string;
  title?: string;
  preview?: string;
  agent: string;
  participants?: string[];
  createdAt: string;
};

/** One turn on the cheap model, no tools, text back. Throws on failure. */
async function ask(system: string, prompt: string): Promise<string> {
  let text = "";
  for await (const message of query({
    prompt,
    options: { model: MODEL, tools: [], maxTurns: 1, systemPrompt: system, effort: "low" },
  })) {
    if (message.type !== "assistant") continue;
    const blocks = (message as { message: { content?: unknown } }).message.content;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks as Record<string, unknown>[]) {
      if (block.type === "text" && typeof block.text === "string") text += block.text;
    }
  }
  return text.trim();
}

let refreshing: Promise<void> | undefined;

/**
 * Write the cards that are missing or stale. One run at a time — a search
 * landing mid-run joins it instead of starting a second pass over the same
 * conversations — and one conversation at a time inside it, since this runs
 * in the background and has no reason to compete with anyone's real turn.
 *
 * Best-effort: a conversation whose card fails keeps its old card (or none,
 * and the search falls back to its title) and is tried again next run.
 */
export function refreshCards(): Promise<void> {
  refreshing ??= (async () => {
    try {
      const cards = readCards();
      const counts = messageCounts();
      for (const session of await listStored()) {
        const messages = counts.get(session.id) ?? 0;
        if (messages === 0) continue;
        const card = cards.get(session.id);
        if (card && messages - card.messages < STALE_AFTER_MESSAGES) continue;

        const source = digestText(session.id, CARD_SOURCE_CHARS);
        if (!source) continue;
        try {
          const text = await ask(CARD_PROMPT, source);
          if (text) writeCard(session.id, text, messages);
        } catch (error) {
          console.error(
            `[cards] ${session.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } finally {
      refreshing = undefined;
    }
  })();
  return refreshing;
}

/** The first JSON array in a reply, tolerating a fence or a sentence around it. */
function parseHits(text: string): { id: string; why: string }[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((h): h is { id: string; why?: unknown } => typeof h?.id === "string")
      .map((h) => ({ id: h.id, why: typeof h.why === "string" ? h.why : "" }));
  } catch {
    return [];
  }
}

/**
 * The conversations that best fit a description, best first.
 *
 * A conversation with no card yet still takes part, on its title and subject
 * — new ones would otherwise be invisible until the background pass reaches
 * them. Each search also nudges that pass along, so the next one is sharper.
 */
export async function smartSearch(description: string): Promise<SmartHit[]> {
  void refreshCards();

  const sessions = await listStored();
  if (sessions.length === 0) return [];
  const cards = readCards();

  const listing = sessions
    .map((s) => {
      const who = (s.participants?.length ? s.participants : [s.agent]).join(", ");
      const card = cards.get(s.id)?.text ?? `Assunto: ${s.preview ?? s.title ?? "(sem título)"}`;
      return `### id ${s.id.slice(0, 8)} · ${s.createdAt.slice(0, 10)} · com ${who}\n${card}`;
    })
    .join("\n\n");

  const reply = await ask(SEARCH_PROMPT, `Descrição da pessoa: ${description}\n\nFichas:\n\n${listing}`);

  const byShortId = new Map(sessions.map((s) => [s.id.slice(0, 8), s]));
  const hits: SmartHit[] = [];
  for (const { id, why } of parseHits(reply)) {
    const session = byShortId.get(id.slice(0, 8));
    if (!session || hits.some((h) => h.sessionId === session.id)) continue;
    hits.push({
      sessionId: session.id,
      why,
      title: session.title,
      preview: session.preview,
      agent: session.agent,
      participants: session.participants,
      createdAt: session.createdAt,
    });
    if (hits.length >= MAX_RESULTS) break;
  }
  return hits;
}
