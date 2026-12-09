/**
 * Show the note a woken agent receives — the cheap pointer that replaced
 * loading the whole digest into context.
 *
 *   npx tsx src/scripts/note.ts <id>
 */
import { historyNote, openDb } from "../db.js";

const needle = process.argv[2];
if (!needle) {
  console.error("Uso: npx tsx src/scripts/note.ts <id ou prefixo>");
  process.exit(1);
}

const match = openDb()
  .prepare(`SELECT id FROM sessions WHERE id = ? OR id LIKE ? || '%'`)
  .get(needle, needle) as { id: string } | undefined;

if (!match) {
  console.error(`Nenhuma conversa com id ou prefixo "${needle}".`);
  process.exit(1);
}

const note = historyNote(match.id);
if (!note) {
  console.log("(sem histórico — nada é injetado)");
  process.exit(0);
}
console.log(note);
console.log(`\n[${note.length} chars · ~${Math.round(note.length / 3.7)} tokens]`);
