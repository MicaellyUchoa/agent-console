/**
 * Does the team roster actually land in the system prompt?
 *
 * Builds a session the way `index.ts` does now — with `teammates` filled from
 * `listAgents()` — and asks, tools denied, who the model thinks its
 * colleagues are. An answer naming real characters (not the Agent tool's own
 * built-ins) means `teamBriefing` made it into context; a shrug means it did
 * not.
 *
 *   npx tsx src/scripts/probe-team.ts tony
 */
import { getAgent, listAgents } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";

const name = process.argv[2] ?? "tony";
const question =
  "Sem chamar nenhuma ferramenta: pelo que está no seu system prompt, quem são " +
  "seus colegas de time no console, e pra que cada um serve? Responda em bullets curtos.";

const agent = await getAgent(name);
if (!agent) {
  console.error(`Agente "${name}" não existe.`);
  process.exit(1);
}

const session = new AgentSession({
  agent,
  cwd: "/tmp",
  permissionMode: "default",
  effort: "low",
  teammates: await listAgents(),
});

let answer = "";
let idle = false;
session.on("event", (event: ServerEvent) => {
  if (event.type === "permission_request") {
    session.resolvePermission(event.id, { behavior: "deny", message: "sem ferramentas neste teste" });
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
