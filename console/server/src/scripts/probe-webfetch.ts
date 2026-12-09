/**
 * Quick check: does a console session have WebFetch (for reading an existing
 * artifact by URL, since the dedicated Artifact tool is unavailable to it)?
 *   npx tsx src/scripts/probe-webfetch.ts tony
 */
import { getAgent } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";

const name = process.argv[2] ?? "tony";
const agent = await getAgent(name);
if (!agent) { console.error("no agent"); process.exit(1); }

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
session.send("Sem chamar nada: você tem uma ferramenta WebFetch ou equivalente pra ler o conteúdo de uma URL? Responda só sim ou não.");
const started = Date.now();
while (!idle && Date.now() - started < 120_000) await new Promise((r) => setTimeout(r, 400));
console.log(answer.trim() || "(sem resposta)");
session.close();
process.exit(0);
