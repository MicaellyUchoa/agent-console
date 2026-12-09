/**
 * Full-text search across every conversation — the thing the JSONL files
 * could never answer.
 *
 *   npx tsx src/scripts/search.ts checkout
 *   npx tsx src/scripts/search.ts "bank statement"     # phrase
 *   npx tsx src/scripts/search.ts "pagamento AND extrato"   # FTS5 operators work
 */
import { search } from "../db.js";

// `… | head` closes the pipe mid-write; that is the user being done reading,
// not a failure worth a stack trace.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

const query = process.argv.slice(2).join(" ").trim();
if (!query) {
  console.error("Uso: npx tsx src/scripts/search.ts <termo>");
  process.exit(1);
}

const hits = search(query, 25);
if (hits.length === 0) {
  console.log(`Nada encontrado para "${query}".`);
  process.exit(0);
}

console.log(`${hits.length} resultado(s) para "${query}":\n`);
for (const h of hits) {
  const where = `${h.sessionId.slice(0, 8)}${h.agent ? ` · ${h.agent}` : ""}`;
  console.log(`[${where}] ${h.snippet.replace(/\s+/g, " ")}`);
}
