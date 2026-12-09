/**
 * End-to-end check that an agent can reach the conversation archive.
 *
 * Runs one real turn against a real agent with the history MCP server wired in,
 * and reports which tools it called. Costs a small amount of API usage.
 *
 *   npx tsx src/scripts/probe-history.ts [agente] [pergunta]
 */
import { getAgent } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";
import { historyNote } from "../db.js";

const agentName = process.argv[2] ?? "cj";
const question =
  process.argv[3] ??
  "Sem ler arquivos nem rodar comandos: procure no histórico das nossas conversas " +
    "por 'fluxo de pagamento' e me diga em qual conversa isso aparece e do que se tratava, em uma frase.";

const agent = await getAgent(agentName);
if (!agent) {
  console.error(`Agente "${agentName}" não existe.`);
  process.exit(1);
}

const session = new AgentSession({ agent, cwd: "/tmp", permissionMode: "default" });

const toolsUsed: string[] = [];
let answer = "";
let done = false;

session.on("event", (event: ServerEvent) => {
  if (event.type === "permission_request") {
    // Anything that is not a history tool gets refused: this probe is about
    // the archive, and a stray Read would muddy what it proves.
    console.log(`  [permissão negada] ${event.toolName}`);
    session.resolvePermission(event.id, {
      behavior: "deny",
      message: "Este teste só permite as ferramentas de histórico.",
    });
    return;
  }
  if (event.type !== "message") return;
  const m = event.message as { type: string; message?: { content?: unknown } };
  if (m.type !== "assistant" || !Array.isArray(m.message?.content)) return;

  for (const raw of m.message.content as Record<string, unknown>[]) {
    if (raw.type === "tool_use" && typeof raw.name === "string") {
      toolsUsed.push(raw.name);
      console.log(`  [tool] ${raw.name} ${JSON.stringify(raw.input).slice(0, 120)}`);
    }
    if (raw.type === "text" && typeof raw.text === "string") answer += raw.text;
  }
});

session.on("event", (event: ServerEvent) => {
  if (event.type === "state" && event.state === "idle" && answer) done = true;
});

console.log(`Agente: ${agentName}\nPergunta: ${question}\n`);
console.log("--- nota de contexto que ele receberia num wake ---");
console.log(historyNote(session.summary().id) ?? "(sessão nova, sem histórico próprio)");
console.log("\n--- turno ---");

session.send(question);

// Give the turn a bounded window rather than hanging if something stalls.
const started = Date.now();
while (!done && Date.now() - started < 180_000) {
  await new Promise((r) => setTimeout(r, 500));
}

console.log("\n--- resposta ---");
console.log(answer.trim().slice(0, 1200) || "(vazia)");

const history = toolsUsed.filter((t) => t.startsWith("mcp__history__"));
console.log("\n--- veredito ---");
console.log(`ferramentas chamadas : ${toolsUsed.join(", ") || "(nenhuma)"}`);
console.log(`do histórico         : ${history.join(", ") || "(nenhuma)"}`);
console.log(history.length > 0 ? "=> o agente ALCANÇOU o arquivo" : "=> o agente NÃO usou o arquivo");

session.close();
process.exit(0);
