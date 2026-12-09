/**
 * Index the team's written knowledge so any agent can find it from anywhere.
 *
 * Reads only — the documents stay where they are and remain the source of
 * truth. Safe to run whenever; it rebuilds the index from scratch.
 *
 *   npx tsx src/scripts/index-knowledge.ts          # index and report
 *   npx tsx src/scripts/index-knowledge.ts --list   # show what got indexed
 */
import { knowledgeIndex, knowledgeRoots, reindexKnowledge } from "../knowledge.js";

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

console.log("Procurando conhecimento escrito em:");
for (const root of knowledgeRoots()) console.log(`  ${root}`);
console.log();

const report = await reindexKnowledge();
console.log(`Indexados: ${report.indexed} documento(s)${report.skipped ? `, ${report.skipped} ignorado(s) (vazios ou ilegíveis)` : ""}.`);

if (report.undocumented.length > 0) {
  // Findable by filename only. Worth a header, or nobody will reach for it.
  console.log(`\n${report.undocumented.length} ferramenta(s) sem descrição no cabeçalho:`);
  for (const path of report.undocumented) console.log(`  ${path}`);
  console.log("  → escreva uma docstring dizendo o que faz e para que serve.");
}

const index = knowledgeIndex();
if (process.argv.includes("--list") && index.count > 0) {
  console.log(`\n${index.text}`);
} else if (index.count > 0) {
  console.log(`\nBriefing que vai para os agentes: ${index.text.length} caracteres ` +
    `(~${Math.round(index.text.length / 3.7)} tokens por sessão).`);
  console.log("Use --list para ver o conteúdo.");
}
