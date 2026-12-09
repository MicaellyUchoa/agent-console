import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { digest, digestText, openDb, searchSessions } from "./db.js";

/**
 * The conversation archive, as tools the agent can reach for.
 *
 * Deliberately *not* injected into context: a restarted agent should start
 * cheap and go look only when you say "we talked about X earlier". Loading a
 * whole past conversation up front costs tens of thousands of tokens on every
 * wake to answer a question you usually aren't asking.
 *
 * All four are read-only over your own local archive.
 */

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

/** FTS5 reads punctuation as operators; a person typing a phrase does not. */
const asPhrase = (q: string) => `"${q.replace(/"/g, '""')}"`;

const listConversations = tool(
  "list_conversations",
  "Lista as conversas anteriores guardadas (id, agente, título, data, tamanho). " +
    "Use quando o usuário se referir a uma conversa passada sem dizer qual, ou para " +
    "descobrir o que existe antes de buscar.",
  { limit: z.number().int().min(1).max(100).default(20).describe("Quantas listar") },
  async ({ limit }) => {
    const rows = openDb()
      .prepare(
        `SELECT s.id, s.agent, s.title, s.created_at, COUNT(m.id) AS n
           FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
          GROUP BY s.id ORDER BY s.created_at DESC LIMIT ?`,
      )
      .all(limit) as { id: string; agent: string; title: string | null; created_at: string | null; n: number }[];

    if (rows.length === 0) return text("Nenhuma conversa guardada.");
    return text(
      rows
        .map(
          (r) =>
            `${r.id.slice(0, 8)} · ${r.agent} · ${r.created_at?.slice(0, 10) ?? "?"} · ` +
            `${r.n} msgs · ${r.title ?? "(sem título)"}`,
        )
        .join("\n"),
    );
  },
);

const searchHistory = tool(
  "search_history",
  "Busca um termo no que foi dito em todas as conversas anteriores. Devolve as conversas " +
    "que casam, com um trecho de cada uma. Use quando o usuário disser 'a gente falou de X' " +
    "e você precisar achar onde. Depois use read_conversation para ler a que interessa.",
  {
    query: z.string().min(2).describe("Termo ou frase a procurar"),
    limit: z.number().int().min(1).max(30).default(10).describe("Máximo de conversas"),
  },
  async ({ query, limit }) => {
    const hits = searchSessions(asPhrase(query), limit);
    if (hits.length === 0) return text(`Nada encontrado para "${query}".`);
    return text(
      `${hits.length} conversa(s) mencionam "${query}":\n\n` +
        hits
          .map(
            (h) =>
              `- ${h.sessionId.slice(0, 8)} · ${h.agent ?? "?"} · ${h.hits} trecho(s)\n` +
              `  ${h.title ?? ""}\n  …${h.snippet}…`,
          )
          .join("\n\n") +
        "\n\nUse read_conversation com um desses ids para ler o resumo completo.",
    );
  },
);

const readConversation = tool(
  "read_conversation",
  "Lê uma conversa anterior: **o que foi dito, verbatim**, mais uma linha dizendo a forma do " +
    "esforço (quantas ações de cada tipo). As saídas de ferramenta e o raciocínio ficam de fora " +
    "de propósito — refletem o estado de então, que pode ter mudado, então releia arquivos em vez " +
    "de confiar neles; a lista ordenada de ações está em `read_actions`. Se não couber no teto, " +
    "vêm o começo e o fim da conversa e o meio é declarado como omitido — peça um `max_chars` " +
    "maior para trazê-lo. Aceita o id completo ou os primeiros caracteres.",
  {
    conversation: z.string().min(4).describe("Id da conversa (ou prefixo, como '46a6714c')"),
    max_chars: z
      .number()
      .int()
      .min(1000)
      .max(200_000)
      .default(40_000)
      .describe("Teto de tamanho em caracteres. Não cabendo, vêm o começo e o fim; o meio é omitido e declarado."),
  },
  async ({ conversation, max_chars }) => {
    const match = openDb()
      .prepare(`SELECT id FROM sessions WHERE id = ? OR id LIKE ? || '%'`)
      .get(conversation, conversation) as { id: string } | undefined;

    if (!match) {
      return text(
        `Nenhuma conversa com id ou prefixo "${conversation}". ` +
          "Use list_conversations para ver o que existe.",
      );
    }
    const d = digest(match.id);
    const body = digestText(match.id, max_chars);
    if (!d || !body) return text(`Conversa ${match.id} está vazia.`);
    return text(body);
  },
);

const readActions = tool(
  "read_actions",
  "A lista completa de ações de uma conversa, em ordem: nome da ferramenta e alvo. " +
    "O `read_conversation` já diz a forma do esforço em uma linha (quantas de cada tipo) — " +
    "chame isto só quando a **ordem** importar: reconstruir o caminho que o agente seguiu, " +
    "auditar o que foi tocado. As saídas continuam de fora; isto é o que foi feito, não o " +
    "que voltou.",
  {
    conversation: z.string().min(4).describe("Id da conversa (ou prefixo)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(2000)
      .default(300)
      .describe("Quantas ações, as mais recentes primeiro na contagem"),
  },
  async ({ conversation, limit }) => {
    const match = openDb()
      .prepare(`SELECT id FROM sessions WHERE id = ? OR id LIKE ? || '%'`)
      .get(conversation, conversation) as { id: string } | undefined;

    if (!match) {
      return text(
        `Nenhuma conversa com id ou prefixo "${conversation}". ` +
          "Use list_conversations para ver o que existe.",
      );
    }
    const d = digest(match.id);
    if (!d || d.actions.length === 0) return text(`Conversa ${match.id} não registrou ações.`);

    // The tail, because the recent end of a long run is the part anyone is
    // reconstructing — and the count of what was cut, so the gap is declared
    // rather than guessed at.
    const dropped = Math.max(0, d.actions.length - limit);
    const shown = d.actions.slice(dropped);

    return text(
      `${d.actions.length} ação(ões) em ${d.session.title ?? match.id}` +
        (dropped > 0 ? ` — mostrando as ${shown.length} últimas` : "") +
        ":\n\n" +
        shown.map((a) => `- ${a.tool}${a.target ? ` ${a.target}` : ""}`).join("\n"),
    );
  },
);

/**
 * Built per session, never shared.
 *
 * These used to be one module-level instance handed to every `query()`. An
 * instance binds to the session that takes it first, and every session after
 * that got the server listed as connected while it served **no tools at all** —
 * silently, with no error anywhere. The first conversation of each server
 * process worked and the rest lost the board, the history, the knowledge and
 * the rest of it. A factory means one instance per session, which is the only
 * lifetime that was ever correct.
 */
export function historyServer() {
  return createSdkMcpServer({
    name: "history",
    version: "1.0.0",
    instructions:
      "Arquivo das conversas anteriores desta plataforma. Consulte sob demanda, quando o " +
      "usuário se referir a algo dito antes — não há necessidade de carregar histórico " +
      "por precaução.",
    tools: [listConversations, searchHistory, readConversation, readActions],
  });
}

  /** Tool names this server exposes, as the agent sees them. */
  export const HISTORY_TOOL_PREFIX = "mcp__history__";
