/**
 * Print a conversation's digest — what was said and what was done, without the
 * tool output. This is the text you hand an agent picking the work back up.
 *
 *   npx tsx src/scripts/digest.ts               # list sessions
 *   npx tsx src/scripts/digest.ts <id>          # full digest (id or prefix)
 *   npx tsx src/scripts/digest.ts <id> --stats  # size only, no body
 *   npx tsx src/scripts/digest.ts <id> --cap=20000   # try a tighter budget
 */
import { digest, digestText, openDb } from "../db.js";

// `… | head` closes the pipe mid-write; that is the user being done reading,
// not a failure worth a stack trace.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

const [needle, ...flags] = process.argv.slice(2);
const db = openDb();

if (!needle) {
  const rows = db
    .prepare(
      `SELECT s.id, s.agent, s.title, COUNT(m.id) AS n
         FROM sessions s LEFT JOIN messages m ON m.session_id = s.id
        GROUP BY s.id ORDER BY s.created_at DESC`,
    )
    .all() as { id: string; agent: string; title: string | null; n: number }[];

  if (rows.length === 0) {
    console.log("Base vazia — rode `npx tsx src/scripts/import.ts` primeiro.");
    process.exit(0);
  }
  console.log("Sessões na base:\n");
  for (const r of rows) {
    console.log(
      `  ${r.id.slice(0, 8)}  ${String(r.n).padStart(5)} msgs  ${r.agent.padEnd(10)} ${r.title ?? ""}`,
    );
  }
  console.log("\nUse: npx tsx src/scripts/digest.ts <id>");
  process.exit(0);
}

// Accept a prefix so you can paste the short id the listing shows.
const match = db
  .prepare(`SELECT id FROM sessions WHERE id = ? OR id LIKE ? || '%'`)
  .get(needle, needle) as { id: string } | undefined;

if (!match) {
  console.error(`Nenhuma sessão com id ou prefixo "${needle}".`);
  process.exit(1);
}

const capFlag = flags.find((f) => f.startsWith("--cap="));
const cap = capFlag ? Number(capFlag.slice(6)) : undefined;

const d = digest(match.id)!;
const text = (cap ? digestText(match.id, cap) : digestText(match.id))!;
const tokens = (n: number) => `~${Math.round(n / 3.7 / 1000)}k tokens`;

if (flags.includes("--stats")) {
  console.log(`Sessão ${match.id}`);
  console.log(`  mensagens : ${d.session.messages}`);
  console.log(`  turnos    : ${d.turns.length}`);
  console.log(`  ações     : ${d.actions.length}`);
  console.log(
    `  omitido   : ${d.omitted.toolResults} tool_results + ${d.omitted.thinking} thinking ` +
      `(${Math.round(d.omitted.bytes / 1024)} KB, ${tokens(d.omitted.bytes)})`,
  );
  const cut = text.match(/_\((\d+) turno/);
  console.log(
    `  digest    : ${Math.round(text.length / 1024)} KB, ${tokens(text.length)}` +
      (cap ? ` (teto ${cap} chars)` : "") +
      (cut ? ` — ${cut[1]} turno(s) antigo(s) cortado(s)` : ""),
  );
} else {
  console.log(text);
}
