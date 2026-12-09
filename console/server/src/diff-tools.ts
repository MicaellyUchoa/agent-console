import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

/**
 * Show a side-by-side comparison in the console.
 *
 * The tool itself does almost nothing: it validates and acknowledges. The
 * payload travels in the tool call, which is already part of the transcript,
 * and the UI renders it from there. That means a diff survives a reload,
 * scrolls back with the conversation, and still opens on an archived one —
 * none of which is true of a side channel.
 */

/** Two files of source is plenty; beyond this the transcript pays for nothing. */
const MAX_SIDE = 200_000;

/** Tool names this server exposes, as the agent and the UI see them. */
export const DIFF_TOOL_PREFIX = "mcp__diff__";
export const DIFF_TOOL = `${DIFF_TOOL_PREFIX}show_diff`;

const showDiff = tool(
  "show_diff",
  "Mostra uma comparação lado a lado na tela do console, para o usuário ver as diferenças " +
    "destacadas. Use sempre que ele pedir um diff, uma comparação, ou 'o que mudou entre X e Y' — " +
    "seja entre dois arquivos, dois payloads, duas queries, duas versões de um trecho, ou antes/depois " +
    "de uma alteração. Passe o conteúdo dos dois lados por inteiro; a tela cuida de destacar o que " +
    "difere. Continue explicando a diferença na sua resposta — a comparação visual complementa a " +
    "explicação, não substitui.",
  {
    title: z.string().min(1).max(120).describe("Do que é a comparação, em poucas palavras"),
    left_label: z.string().min(1).max(60).describe("Nome do lado esquerdo (ex: 'produção', 'antes')"),
    right_label: z.string().min(1).max(60).describe("Nome do lado direito (ex: 'stage', 'depois')"),
    left: z.string().describe("Conteúdo completo do lado esquerdo"),
    right: z.string().describe("Conteúdo completo do lado direito"),
    language: z
      .string()
      .max(20)
      .optional()
      .describe("Linguagem para colorir, se fizer sentido: json, kotlin, sql, ts…"),
  },
  async ({ title, left_label, right_label, left, right }) => {
    if (left.length > MAX_SIDE || right.length > MAX_SIDE) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Lado grande demais (limite ${MAX_SIDE} caracteres por lado; ` +
              `recebi ${left.length} e ${right.length}). Recorte para os trechos que interessam ` +
              "e chame de novo — uma comparação de arquivo inteiro raramente é o que a pessoa quer ver.",
          },
        ],
        isError: true,
      };
    }

    // Cheap summary so the agent knows what landed without re-reading both sides.
    const l = left.split("\n");
    const r = right.split("\n");
    const identical = left === right;

    return {
      content: [
        {
          type: "text" as const,
          text: identical
            ? `Comparação "${title}" exibida: os dois lados são idênticos (${l.length} linhas). ` +
              "Diga isso ao usuário — é um resultado, não uma falha."
            : `Comparação "${title}" exibida na tela: ${left_label} (${l.length} linhas) contra ` +
              `${right_label} (${r.length} linhas). O usuário já consegue ver as diferenças destacadas ` +
              "lado a lado. Explique o que muda e por que importa.",
        },
      ],
    };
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
export function diffServer() {
  return createSdkMcpServer({
    name: "diff",
    version: "1.0.0",
    instructions:
      "Comparação visual lado a lado no console. Chame sempre que o usuário pedir para comparar " +
      "duas coisas — arquivos, payloads, queries, versões de um trecho.",
    tools: [showDiff],
    // Always in the prompt: a comparison request is common and phrased a dozen
    // ways, and a tool the model has to go looking for is a tool it won't use.
    alwaysLoad: true,
  });
}
