/**
 * Check that a published page reaches the screen, and that it lands caged.
 *
 * Four things have to hold: the tool is reachable, the snapshot is written, the
 * route serves it, and the response forbids the page from opening a connection
 * back to this server — which has no authentication and an API that starts
 * agents on this machine. Costs one small turn.
 *
 *   npx tsx src/scripts/probe-page.ts [agente]
 */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getAgent } from "../agents.js";
import { PAGE_TOOL, snapshotFor } from "../page-tools.js";
import { AgentSession, type ServerEvent } from "../session.js";

const agent = await getAgent(process.argv[2] ?? "cj");
if (!agent) {
  console.error("Agente não encontrado.");
  process.exit(1);
}

// A stand-in for what a page-writing skill writes: self-contained, inline script.
const file = join(tmpdir(), "probe-desenho.html");
await writeFile(
  file,
  `<!doctype html><title>Probe</title><body style="background:#11141a;color:#e6e8ee">
   <h1 id="h">carregando…</h1>
   <script>document.getElementById("h").textContent = "script rodou dentro do frame";</script>
   </body>`,
);
console.log(`Arquivo de teste: ${file}\n`);

const session = new AgentSession({ agent, cwd: tmpdir(), permissionMode: "default", effort: "low" });

const calls: { name: string; input: Record<string, unknown> }[] = [];
let prompted = 0;
let idle = false;

session.on("event", (event: ServerEvent) => {
  if (event.type === "permission_request") {
    prompted += 1;
    session.resolvePermission(event.id, { behavior: "deny", message: "Probe: só o show_page." });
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

session.send(
  `Sem ler nem escrever arquivo nenhum: mostre a página que já existe em ${file} na tela do ` +
    `console, com o título "Probe do visualizador". Depois responda só 'ok'.`,
);

const started = Date.now();
while (!idle && Date.now() - started < 180_000) {
  await new Promise((r) => setTimeout(r, 400));
}

const shown = calls.filter((c) => c.name === PAGE_TOOL);
console.log(`Tool calls: ${calls.length} (${shown.length} de página) · permissões pedidas: ${prompted}`);
for (const call of shown) console.log(`   ${JSON.stringify(call.input)}`);

const path = typeof shown[0]?.input.path === "string" ? (shown[0].input.path as string) : file;
console.log(`\nSnapshot em disco: ${existsSync(snapshotFor(path)) ? "SIM" : "NÃO"}`);

const url = `http://localhost:${process.env.PORT ?? 4317}/api/page?path=${encodeURIComponent(path)}`;
try {
  const res = await fetch(url);
  const body = await res.text();
  const csp = res.headers.get("content-security-policy") ?? "(ausente)";
  console.log(`Rota: HTTP ${res.status} · ${body.length} bytes · script inline presente: ${body.includes("<script>")}`);
  console.log(`CSP: ${csp}`);
  for (const must of ["connect-src 'none'", "sandbox allow-scripts", "default-src 'none'"]) {
    console.log(`   ${csp.includes(must) ? "OK  " : "FALTA"} ${must}`);
  }
} catch (error) {
  console.log(`Rota inalcançável (o servidor está no ar?): ${error instanceof Error ? error.message : error}`);
}

session.close();
process.exit(0);
