import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { knowledgeIndexFull, readKnowledge, refreshKnowledge, searchKnowledge } from "./knowledge.js";

/**
 * The written knowledge, as tools.
 *
 * Deliberately a tool and not a preloaded block: the index is cheap and goes in
 * up front, the documents themselves are only fetched when the task calls for
 * them. What makes this get *used* rather than merely available is the rule in
 * the agents' shared prompt — consult before scanning — not the tool itself.
 */

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }] });

/**
 * Every read starts by bringing `~/.claude/knowledge` up to date.
 *
 * The alternative was the boot-time index alone, and it had a failure mode worth
 * closing: a note written during a conversation stayed invisible to the tool that
 * exists to find it, so "anota isso no conhecimento" only took effect after a
 * restart nobody remembers to do. Steady state costs a walk of one small
 * directory and no writes — see `refreshKnowledge`.
 *
 * Never fatal: a search that still answers from a slightly stale index is worth
 * far more than one that fails because a file moved mid-walk.
 */
async function fresh(): Promise<void> {
  try {
    await refreshKnowledge();
  } catch (error) {
    console.error(`[knowledge] refresh: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const search = tool(
  "search_knowledge",
  "Procura na base de conhecimento escrita do time: memórias, documentos de arquitetura e " +
    "contexto dos repositórios, runbooks. **Consulte isto antes de varrer código** — grep, glob " +
    "ou leitura exploratória de arquivos. Um fluxo já documentado, uma armadilha já registrada ou " +
    "um host de ambiente já anotado custam uma busca aqui e custam dezenas de leituras lá.",
  {
    query: z.string().min(2).describe("Assunto, nome de fluxo, serviço, tabela, erro"),
    limit: z.number().int().min(1).max(20).default(8).describe("Máximo de documentos"),
  },
  async ({ query, limit }) => {
    await fresh();
    const hits = searchKnowledge(query, limit);
    if (hits.length === 0) {
      return text(
        `Nada escrito sobre "${query}". Pode investigar no código — e, se descobrir algo que ` +
          "vale para a próxima vez, sugira ao usuário registrar.",
      );
    }
    return text(
      `${hits.length} documento(s) sobre "${query}":\n\n` +
        hits
          .map((h) => `- **${h.title}** [${h.source}]\n  ${h.summary}\n  …${h.snippet}…\n  \`${h.path}\``)
          .join("\n\n") +
        "\n\nUse read_knowledge com o caminho para ler o documento inteiro.",
    );
  },
);

const read = tool(
  "read_knowledge",
  "Lê um documento inteiro da base de conhecimento. Aceita o caminho completo ou um pedaço dele.",
  { path: z.string().min(3).describe("Caminho do documento, como veio da busca") },
  async ({ path }) => {
    await fresh();
    const doc = readKnowledge(path);
    if (!doc) {
      return text(`Não achei documento em "${path}". Use search_knowledge para localizar.`);
    }
    return text(`# ${doc.title}\n\n_(${doc.path})_\n\n${doc.body}`);
  },
);

const list = tool(
  "list_knowledge",
  "Lista tudo que existe na base de conhecimento, com uma linha de descrição cada. " +
    "Use quando não souber por qual termo buscar.",
  {},
  async () => {
    await fresh();
    const index = knowledgeIndexFull();
    if (index.count === 0) {
      return text("Base de conhecimento vazia. Rode a indexação (`npm run knowledge:index`).");
    }
    return text(`${index.count} documento(s):\n\n${index.text}`);
  },
);

export const KNOWLEDGE_TOOL_PREFIX = "mcp__knowledge__";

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
export function knowledgeServer() {
  return createSdkMcpServer({
    name: "knowledge",
    version: "1.0.0",
    instructions:
      "Conhecimento escrito do time: fluxos, arquitetura, armadilhas conhecidas, hosts e " +
      "credenciais de ambiente. Consulte antes de investigar o código por conta própria.",
    tools: [search, read, list],
    // Always visible: this is the tool whose whole value is being reached for
    // first. One the model has to discover is one it will use after the scan.
    alwaysLoad: true,
  });
}
