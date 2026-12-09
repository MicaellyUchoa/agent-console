/**
 * Does sending a second prompt while the first is still running actually
 * queue it, and does the count on `summary()` reflect that?
 *
 * Denies tools and asks for something trivial, so the first turn finishes
 * fast — the point is the moment right after both `send()` calls, before
 * either turn has produced a `result`.
 *
 *   npx tsx src/scripts/probe-queue.ts tony
 */
import { getAgent } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";

const name = process.argv[2] ?? "tony";

const agent = await getAgent(name);
if (!agent) {
  console.error(`Agente "${name}" não existe.`);
  process.exit(1);
}

const session = new AgentSession({ agent, cwd: "/tmp", permissionMode: "default", effort: "low" });
const events: string[] = [];
let resultsSeen = 0;

session.on("event", (event: ServerEvent) => {
  if (event.type === "permission_request") {
    session.resolvePermission(event.id, { behavior: "deny", message: "sem ferramentas neste teste" });
  }
  if (event.type === "session") {
    events.push(`session: state=${event.session.state} queuedTurns=${event.session.queuedTurns}`);
  }
  if (event.type === "message" && (event.message as { type: string }).type === "result") {
    resultsSeen += 1;
  }
});

session.send("Diga só 'um' e nada mais.");
console.log("logo após o 1º send:", session.summary().queuedTurns, "(esperado: 0, esse já começou a rodar)");

session.send("Diga só 'dois' e nada mais.");
console.log("logo após o 2º send:", session.summary().queuedTurns, "(esperado: 1, esse ficou esperando)");

const started = Date.now();
while (resultsSeen < 2 && Date.now() - started < 120_000) {
  await new Promise((r) => setTimeout(r, 300));
}

console.log("\nsummary final:", JSON.stringify(session.summary()));
console.log("\neventos 'session' recebidos, em ordem:");
for (const line of events) console.log(" ", line);

session.close();
process.exit(0);
