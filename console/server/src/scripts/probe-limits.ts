/**
 * Check whether the plan's rate-limit windows are actually reachable.
 *
 * The SDK method behind this is flagged experimental and may disappear, so
 * this probe exists to tell you which it is today: real numbers, or silently
 * unavailable. Costs one tiny turn.
 *
 *   npx tsx src/scripts/probe-limits.ts [agente]
 */
import { getAgent } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";

const agent = await getAgent(process.argv[2] ?? "cj");
if (!agent) {
  console.error("Agente não encontrado.");
  process.exit(1);
}

const session = new AgentSession({ agent, cwd: "/tmp", permissionMode: "default", effort: "low" });

let idle = false;
session.on("event", (event: ServerEvent) => {
  if (event.type === "permission_request") {
    session.resolvePermission(event.id, { behavior: "deny", message: "Probe: sem ferramentas." });
  }
  if (event.type === "state" && event.state === "idle") idle = true;
});

console.log("Rodando um turno mínimo para abrir a query…\n");
session.send("Responda apenas: ok");

const started = Date.now();
while (!idle && Date.now() - started < 120_000) {
  await new Promise((r) => setTimeout(r, 400));
}

const limits = await session.limits();
if (!limits) {
  console.log("=> Cota INDISPONÍVEL.");
  console.log("   Ou o método experimental sumiu do SDK, ou esta conta não tem limites de plano");
  console.log("   (chave de API, Bedrock, Vertex) — nesses casos não há janela para mostrar.");
} else {
  console.log(`=> Cota disponível. Assinatura: ${limits.subscription ?? "?"}\n`);
  for (const w of limits.windows) {
    const bar = "█".repeat(Math.round(w.utilization / 5)).padEnd(20, "░");
    const reset = w.resetsAt ? new Date(w.resetsAt).toLocaleString("pt-BR") : "?";
    console.log(`   ${w.name.padEnd(22)} ${bar} ${w.utilization.toFixed(1).padStart(5)}%  reseta ${reset}`);
  }
}

session.close();
process.exit(0);
