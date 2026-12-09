/**
 * Does a console session have the Artifact tool at all?
 *
 * The SDK gates it behind `Settings.enableArtifact`/`disableArtifact`
 * (`~/.claude/settings.json`), which `settingSources` already loads — so if
 * it is missing here despite being present in the CLI, the SDK version
 * bundled in `console/server` is the first thing to suspect, not config.
 *
 *   npx tsx src/scripts/probe-artifact.ts tony
 */
import { getAgent } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";

const name = process.argv[2] ?? "tony";
const question =
  "Sem chamar nada: você tem, entre suas ferramentas, uma chamada exatamente " +
  "'Artifact' (para publicar páginas HTML/Markdown como artifact)? Responda só sim ou não, " +
  "e se sim, cite o nome exato como aparece pra você.";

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
