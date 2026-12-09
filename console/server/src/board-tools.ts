import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  addTasks,
  BoardError,
  confirmTask,
  currentBoard,
  dropTask,
  elapsed,
  human,
  pastBoards,
  reopenTask,
  reorder,
  reportTask,
  setTaskLane,
  setTaskRefs,
  startTask,
  writeBoard,
  type Board,
} from "./board.js";
import { isOn } from "./features.js";

/**
 * The board, as the agents reach it.
 *
 * Two audiences, deliberately unequal. Every agent needs `report_task` — it is
 * how "I finished the thing" gets onto the board from whatever conversation the
 * work happened in. Everything else is the manager's: writing the list,
 * repriorising it, moving the clock, confirming.
 *
 * `confirm_task` is not auto-approved in `session.ts`, unlike the rest of this
 * server. That is the whole design: the console asks before a task is closed, so
 * "only I say a task is done" is enforced by the harness rather than promised by
 * a prompt file.
 */

export const BOARD_TOOL_PREFIX = "mcp__board__";
/** Closing a task is the one call here that must reach a human. */
export const BOARD_CONFIRM_TOOL = `${BOARD_TOOL_PREFIX}confirm_task`;

const ICONS: Record<string, string> = {
  done: "✅",
  active: "⏳",
  reported: "🔔",
  todo: "·",
  dropped: "✕",
};

const LANE_LABELS = { spike: "spike", blocked: "bloqueada" } as const;

/** The board as a few lines of text — the answer to "where are we?". */
function render(board: Board | undefined): string {
  if (!board) return "Nenhuma lista aberta. Crie uma com `write_board`.";

  const head =
    `${board.name} · ${board.done}/${board.total} confirmadas` +
    (board.awaiting > 0 ? ` · ${board.awaiting} aguardando o ok do usuário` : "");

  const lines = board.tasks.map((task) => {
    const time =
      task.status === "done"
        ? task.seconds > 0
          ? ` — levou ${human(task.seconds)}`
          : " — sem tempo medido"
        : task.status === "active"
          ? ` — rodando há ${human(elapsed(task))}`
          : task.seconds > 0
            ? ` — ${human(task.seconds)} acumulados, pausada`
            : "";
    const who =
      task.status === "reported" && task.reportedBy
        ? ` (${task.reportedBy} reportou pronta)`
        : task.claimedBy && task.status !== "done"
          ? ` (com ${task.claimedBy})`
          : "";
    const lane = task.lane ? ` [${LANE_LABELS[task.lane]}]` : "";
    const refs = [...(task.branches ?? []), ...(task.links ?? [])].join(" · ");
    return (
      `${String(task.rank).padStart(2)} ${ICONS[task.status] ?? "?"} #${task.id} ${task.title}${lane}${time}${who}` +
      (refs ? ` — ${refs}` : "")
    );
  });

  return [head, ...lines].join("\n");
}

/** Wrap a mutation: the new board back as text, a BoardError back as an error. */
function reply(run: () => Board): { content: { type: "text"; text: string }[]; isError?: true } {
  try {
    return { content: [{ type: "text" as const, text: render(run()) }] };
  } catch (error) {
    if (error instanceof BoardError) {
      return { content: [{ type: "text" as const, text: error.message }], isError: true };
    }
    throw error;
  }
}

const TASK_SHAPE = z.object({
  title: z.string().min(1).max(200).describe("A tarefa, como o usuário a chamaria"),
  note: z
    .string()
    .max(300)
    .optional()
    .describe("Por que está nessa posição, ou o que precisa acontecer — opcional"),
});

const read_board = tool(
  "read_board",
  "A lista como está agora: ordem de prioridade, o que falta, o que já foi confirmado e quanto " +
    "tempo cada uma levou. Chame antes de responder qualquer coisa sobre progresso — a lista muda " +
    "por fora desta conversa.",
  {
    history: z
      .boolean()
      .optional()
      .describe("Incluir listas já fechadas, para comparar com semanas anteriores"),
  },
  async ({ history }) => {
    const parts = [render(currentBoard())];
    if (history) {
      for (const past of pastBoards()) {
        const done = past.tasks.filter((t) => t.status === "done");
        const total = done.reduce((sum, t) => sum + t.seconds, 0);
        parts.push(
          `\n[fechada] ${past.name} — ${done.length} concluída(s), ${human(total)} no total\n` +
            done.map((t) => `   ${t.title}: ${t.seconds > 0 ? human(t.seconds) : "sem tempo"}`).join("\n"),
        );
      }
    }
    return { content: [{ type: "text" as const, text: parts.join("\n") }] };
  },
);

const write_board = tool(
  "write_board",
  "Põe uma lista nova no quadro, **na ordem de prioridade** que você definiu com o usuário. " +
    "Fecha a lista anterior (que fica no histórico, com os tempos). Se a atual tiver tarefa em " +
    "aberto, isso falha até você passar replace: true — para acrescentar, use `add_tasks`.",
  {
    name: z.string().min(1).max(60).describe("Nome da lista (ex: 'Sprint 12', 'Hoje')"),
    tasks: z.array(TASK_SHAPE).min(1).max(50).describe("As tarefas, da mais prioritária para a menos"),
    replace: z
      .boolean()
      .optional()
      .describe("Substituir uma lista que ainda tem tarefa em aberto. Só com o aval do usuário."),
  },
  async ({ name, tasks, replace }) => reply(() => writeBoard(name, tasks, replace ?? false)),
);

const add_tasks = tool(
  "add_tasks",
  "Acrescenta tarefas à lista aberta, sem mexer no resto. Use `at` quando a nova entra na frente " +
    "de outras — uma urgência que chegou no meio do dia.",
  {
    tasks: z.array(TASK_SHAPE).min(1).max(20),
    at: z.number().int().min(1).optional().describe("Posição 1-based; o fim da lista por padrão"),
  },
  async ({ tasks, at }) => reply(() => addTasks(tasks, at)),
);

const reorder_tasks = tool(
  "reorder_tasks",
  "Reprioriza. Passe os ids na ordem nova; o que você não listar mantém a ordem relativa embaixo, " +
    "então 'essas três primeiro' não exige repetir a lista inteira.",
  {
    ids: z.array(z.number().int()).min(1).describe("Ids (#n) na ordem de prioridade nova"),
  },
  async ({ ids }) => reply(() => reorder(ids)),
);

const start_task = tool(
  "start_task",
  "Marca a tarefa como em andamento e **liga o cronômetro** dela. Várias tarefas podem estar " +
    "em andamento ao mesmo tempo (o quadro é um kanban), cada uma com o próprio cronômetro. " +
    "Chame quando o usuário disser que está começando algo — e **chame com o seu nome em `by` " +
    "quando quem vai fazer é você**, ao pegar uma tarefa da lista: é assim que a sua cara aparece " +
    "na barra e o usuário sabe quem está com aquilo, sem perguntar.",
  {
    id: z.number().int().describe("Id da tarefa (#n)"),
    by: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .describe("Seu nome, se quem vai fazer é você. Deixe vazio se quem faz é o usuário."),
  },
  async ({ id, by }) => reply(() => startTask(id, by)),
);

const report_task = tool(
  "report_task",
  "Avisa que você terminou uma tarefa. **Não a conclui** — ela fica marcada como aguardando o ok " +
    "do usuário, que é a única pessoa que fecha tarefa. Chame ao acabar um trabalho que está na " +
    "lista, mesmo que a conversa seja sobre outra coisa: é assim que o quadro fica em dia.",
  {
    id: z.number().int().describe("Id da tarefa (#n). Descubra com `read_board` se não souber."),
    by: z.string().min(1).max(40).describe("Seu nome — quem fez o trabalho"),
    note: z.string().max(300).optional().describe("O que ficou pronto, em uma linha"),
  },
  async ({ id, by, note }) => reply(() => reportTask(id, by, note)),
);

const confirm_task = tool(
  "confirm_task",
  "Fecha a tarefa: para o cronômetro e grava quanto ela levou. **Só chame quando o próprio " +
    "usuário disser que está concluída** — não quando outro agente reportar, não quando você achar " +
    "que acabou. Reportar é `report_task`; confirmar é dele.",
  { id: z.number().int().describe("Id da tarefa (#n)") },
  async ({ id }) => reply(() => confirmTask(id)),
);

const reopen_task = tool(
  "reopen_task",
  "Desfaz uma conclusão — o ok saiu errado, ou a tarefa voltou. O tempo já contado é mantido.",
  { id: z.number().int().describe("Id da tarefa (#n)") },
  async ({ id }) => reply(() => reopenTask(id)),
);

const drop_task = tool(
  "drop_task",
  "A tarefa não vai mais acontecer. Sai da conta de progresso e continua visível na lista, " +
    "riscada — descartar não é concluir, e o quadro não deve fingir que foi.",
  { id: z.number().int().describe("Id da tarefa (#n)") },
  async ({ id }) => reply(() => dropTask(id)),
);

const set_task_lane = tool(
  "set_task_lane",
  "Kanban detalhado: põe a tarefa em spike (estudando), blocked (travada, explique o motivo na " +
    "nota) ou de volta em todo. As três são a fila: uma tarefa em andamento é pausada, com o tempo " +
    "guardado. Não conclui nem reabre nada.",
  {
    id: z.number().int().describe("Id da tarefa (#n)"),
    lane: z.enum(["todo", "spike", "blocked"]),
  },
  async ({ id, lane }) => reply(() => setTaskLane(id, lane === "todo" ? null : lane)),
);

const set_task_refs = tool(
  "set_task_refs",
  "Kanban detalhado: anota branches e links (PR, ticket) no cartão da tarefa. Uma lista passada " +
    "substitui a atual; lista vazia limpa.",
  {
    id: z.number().int().describe("Id da tarefa (#n)"),
    branches: z.array(z.string().min(1).max(120)).max(10).optional(),
    links: z.array(z.string().min(1).max(300)).max(10).optional(),
  },
  async ({ id, branches, links }) => reply(() => setTaskRefs(id, { branches, links })),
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
export function boardServer() {
  return createSdkMcpServer({
    name: "board",
    version: "1.0.0",
    instructions:
      "A lista de tarefas do usuário, compartilhada por todos os agentes e visível na barra do " +
      "console. Ao pegar uma tarefa da lista, anuncie-se com `start_task` passando seu nome em " +
      "`by` — a sua cara aparece na barra enquanto você trabalha. Só o usuário conclui tarefa: " +
      "agente que termina um trabalho chama `report_task`.",
    // Every agent has to know `report_task` exists at the moment it finishes
    // something — which is exactly the moment nobody goes looking for a tool.
    alwaysLoad: true,
    tools: [
      read_board,
      write_board,
      add_tasks,
      reorder_tasks,
      start_task,
      report_task,
      confirm_task,
      reopen_task,
      drop_task,
      ...(isOn("kanban-detalhado") ? [set_task_lane, set_task_refs] : []),
    ],
  });
}
