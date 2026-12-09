import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

/**
 * Report where a long procedure is, so the bubble can say it.
 *
 * A skill is a procedure — numbered steps, gates, artifacts — but a chat is a
 * transcript, and a procedure rendered as prose loses the one thing a person
 * watching it wants: where are we, and did anything go wrong on the way. This
 * tool is how the step gets onto the screen.
 *
 * Same trick as `diff`: the payload travels in the tool call, which is already
 * part of the transcript, so progress survives a reload and comes back with the
 * conversation instead of living in a side channel that dies with the socket.
 *
 * Deliberately not reported here: whether the run is going, waiting, finished
 * or stopped. The console knows all four from what it already has (session
 * state, a pending permission, `n === total`). A field the server can derive is
 * a field that can one day arrive wrong.
 */

/** Tool names this server exposes, as the agent and the UI see them. */
export const RUN_TOOL_PREFIX = "mcp__run__";
export const RUN_TOOL = `${RUN_TOOL_PREFIX}step`;

const step = tool(
  "step",
  "Diz em que passo você está, para a conversa mostrar o progresso na bolha. Chame ao **entrar** " +
    "em cada etapa de um procedimento de várias etapas — uma skill com passos numerados, uma " +
    "migração, uma investigação longa. É barato e o usuário depende dele: sem isso ele vê uma " +
    "parede de texto e não sabe se você está no passo 2 ou no 9. Use `warn` para o que ele " +
    "precisa saber mesmo que o procedimento continue (um teto atingido, um dado truncado, algo " +
    "descartado) — isso sobe para o topo da bolha em vez de se perder no meio da resposta. " +
    "Use `artifacts` no último passo, para o que ficou pronto e ele pode abrir.",
  {
    skill: z
      .string()
      .min(1)
      .max(60)
      .describe("Nome do procedimento, como o usuário o chama (ex: 'deploy-checklist')"),
    n: z.number().int().min(0).describe("Passo atual"),
    total: z.number().int().min(1).describe("Quantos passos o procedimento tem"),
    label: z.string().min(1).max(60).describe("Nome curto do passo (ex: 'Colheita', 'Verificação')"),
    warn: z
      .string()
      .max(200)
      .optional()
      .describe("Um aviso que o usuário precisa ver, se houver — curto, uma linha"),
    artifacts: z
      .array(
        z.object({
          label: z.string().min(1).max(60).describe("O que é (ex: 'Flow Runner', 'relatorio.html')"),
          url: z.string().max(500).optional().describe("Link, se abrir no browser"),
        }),
      )
      .max(8)
      .optional()
      .describe("O que ficou pronto e o usuário pode abrir"),
  },
  async ({ skill, n, total, label, warn }) => {
    if (n > total) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Passo ${n} passou do total (${total}). Corrija o total, ou o número do passo.`,
          },
        ],
        isError: true,
      };
    }
    // The acknowledgement is terse on purpose: this gets called ten times in a
    // procedure, and every word here is paid for in every following turn.
    return {
      content: [
        {
          type: "text" as const,
          text: `${skill} ${n}/${total} ${label}${warn ? " (aviso registrado)" : ""} — na tela.`,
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
export function runServer() {
  return createSdkMcpServer({
    name: "run",
    version: "1.0.0",
    instructions:
      "Progresso de procedimentos longos na tela do console. Reporte cada passo de uma skill de " +
      "várias etapas: é o que o usuário lê para saber onde você está.",
    // The value is in being reached for at the start of step 0, not discovered
    // around step 7 — by then the run is already illegible.
    alwaysLoad: true,
    tools: [step],
  });
}
