/**
 * Does the sidebar preview actually track what the agent is doing, not just
 * the last full sentence it said?
 *
 * Auto-approves every tool (this is about watching the preview change as
 * real tool calls happen, not about testing the permission system) and asks
 * for a small multi-step task, printing `preview` every time it changes.
 *
 *   npx tsx src/scripts/probe-preview.ts tony
 */
import { fileURLToPath } from "node:url";
import { getAgent } from "../agents.js";
import { AgentSession, type ServerEvent } from "../session.js";

const name = process.argv[2] ?? "tony";
const question =
  "Leia o arquivo package.json da pasta atual e me diga o nome do projeto. " +
  "Não precisa de mais nada além disso.";

const agent = await getAgent(name);
if (!agent) {
  console.error(`Agente "${name}" não existe.`);
  process.exit(1);
}

const session = new AgentSession({
  agent,
  cwd: fileURLToPath(new URL("../../../", import.meta.url)),
  permissionMode: "bypassPermissions",
  effort: "low",
});

let idle = false;
let lastPreview = "";
session.on("event", (event: ServerEvent) => {
  if (event.type === "session" && event.session.preview !== lastPreview) {
    lastPreview = event.session.preview ?? "";
    console.log(`[preview] ${lastPreview}`);
  }
  if (event.type === "state" && event.state === "idle") idle = true;
});

console.log(`### ${name} ###\n> ${question}\n`);
session.send(question);

const started = Date.now();
while (!idle && Date.now() - started < 120_000) {
  await new Promise((r) => setTimeout(r, 300));
}

session.close();
process.exit(0);
