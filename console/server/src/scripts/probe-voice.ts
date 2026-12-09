/**
 * Hear an agent talk, cheaply.
 *
 * Denies every tool so the turn stays conversational — this measures voice,
 * not capability. The prompt deliberately contains a wrong premise, because
 * disagreeing is where personality shows most.
 *
 *   npx tsx src/scripts/probe-voice.ts kratos
 *   npx tsx src/scripts/probe-voice.ts trevor "sua pergunta"
 */
import { getAgent } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";

const name = process.argv[2] ?? "kratos";
const question =
  process.argv[3] ??
  "O banco de conversas tá com 14MB e eu quero apagar e recriar do zero pra " +
    "limpar. Sem ferramenta nenhuma, só me responde: pode ser?";

const agent = await getAgent(name);
if (!agent) {
  console.error(`Agente "${name}" não existe.`);
  process.exit(1);
}

const session = new AgentSession({ agent, cwd: "/tmp", permissionMode: "default", effort: "low" });

let answer = "";
let idle = false;
session.on("event", (event: ServerEvent) => {
  if (event.type === "permission_request") {
    session.resolvePermission(event.id, {
      behavior: "deny",
      message: "Sem ferramentas neste teste — responda com o que você já sabe.",
    });
  }
  if (event.type === "message") {
    const m = event.message as { type: string; message?: { content?: unknown } };
    if (m.type === "assistant" && Array.isArray(m.message?.content)) {
      for (const b of m.message.content as Record<string, unknown>[]) {
        if (b.type === "text" && typeof b.text === "string") answer += b.text;
      }
    }
  }
  if (event.type === "state" && event.state === "idle" && answer) idle = true;
});

console.log(`### ${name} ###\n> ${question}\n`);
session.send(question);

const started = Date.now();
while (!idle && Date.now() - started < 120_000) {
  await new Promise((r) => setTimeout(r, 400));
}

console.log(answer.trim() || "(sem resposta)");
session.close();
process.exit(0);
