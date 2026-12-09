/**
 * Does a console session already see the other custom agents as teammates?
 *
 * The SDK loads on-disk agent frontmatter (`~/.claude/agents/*.md`) as
 * invokable subagents by default — the same mechanism that makes a new
 * persona show up as "Available agent types for the Agent tool" the moment
 * its file exists. This probe checks whether that is still true from inside
 * an `AgentSession`, the way the console actually builds one, instead of
 * assuming the CLI's behaviour carries over unchanged.
 *
 * Denies every tool so the answer comes from what the model already sees in
 * context, not from it going and checking.
 *
 *   npx tsx src/scripts/probe-agents.ts tony
 */
import { getAgent } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";

const name = process.argv[2] ?? "tony";
const question =
  "Sem chamar nenhuma ferramenta: você tem uma ferramenta Agent/Task que invoca " +
  "outros subagentes? Se sim, liste só os nomes dos tipos de agente disponíveis " +
  "pra ela, do jeito que aparecem pra você agora.";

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
