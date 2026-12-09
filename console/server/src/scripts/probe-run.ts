/**
 * Check that the run progress tool reaches the model and lands in the transcript.
 *
 * Three things have to be true for the bubble to show a step, and this probe
 * tells you which one broke: the `run` server is registered, `canUseTool` lets
 * it through without a prompt, and the payload arrives as a `tool_use` block —
 * which is where the UI reads it from. Costs one small turn.
 *
 *   npx tsx src/scripts/probe-run.ts [agente]
 */
import { getAgent } from "../agents.js";
import { RUN_TOOL } from "../run-tools.js";
import { AgentSession, type ServerEvent } from "../session.js";

const agent = await getAgent(process.argv[2] ?? "cj");
if (!agent) {
  console.error("Agente não encontrado.");
  process.exit(1);
}

const session = new AgentSession({ agent, cwd: "/tmp", permissionMode: "default", effort: "low" });

type Call = { name: string; input: Record<string, unknown> };
const calls: Call[] = [];
let prompted = 0;
let idle = false;

session.on("event", (event: ServerEvent) => {
  if (event.type === "permission_request") {
    prompted += 1;
    session.resolvePermission(event.id, { behavior: "deny", message: "Probe: só o step." });
  }
  if (event.type === "message" && event.message.type === "assistant") {
    for (const block of event.message.message.content) {
      if (block.type === "tool_use") {
        calls.push({ name: block.name, input: block.input as Record<string, unknown> });
      }
    }
  }
  if (event.type === "state" && event.state === "idle") idle = true;
});

console.log("Pedindo dois passos de progresso…\n");
session.send(
  "Sem usar nenhuma outra ferramenta: reporte progresso de um procedimento fictício chamado " +
    "'probe-fake' com 3 passos. Chame a ferramenta de progresso duas vezes — passo 1 " +
    "('Preparo') e passo 2 ('Colheita'), e no passo 2 inclua um aviso de que uma tabela foi " +
    "truncada em 500 de 512. Depois responda só 'ok'.",
);

const started = Date.now();
while (!idle && Date.now() - started < 180_000) {
  await new Promise((r) => setTimeout(r, 400));
}

const steps = calls.filter((c) => c.name === RUN_TOOL);
console.log(`Tool calls no turno: ${calls.length} (${steps.length} de progresso)`);
console.log(`Pedidos de permissão: ${prompted} — esperado 0 para o step\n`);

if (steps.length === 0) {
  console.log("=> FALHOU: nenhum step no transcript.");
  console.log(`   Ferramentas chamadas: ${calls.map((c) => c.name).join(", ") || "(nenhuma)"}`);
} else {
  console.log("=> Steps no transcript (é daqui que a bolha lê):");
  for (const step of steps) console.log(`   ${JSON.stringify(step.input)}`);
}

session.close();
process.exit(0);
