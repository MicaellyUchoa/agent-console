/**
 * Load every conversation already on disk into the database.
 *
 * Idempotent: it wipes and rebuilds each session it imports, so running it
 * twice is safe and re-running after a schema change is the way to rebuild.
 * The JSONL files are only read — nothing here can lose a conversation.
 *
 *   npx tsx src/scripts/import.ts          # import all
 *   npx tsx src/scripts/import.ts <id>...  # import specific sessions
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { deleteSession, openDb, recordMessage, recordSession, stats } from "../db.js";
import { SESSIONS } from "../paths.js";

const only = new Set(process.argv.slice(2));

async function importSession(id: string): Promise<{ messages: number; skipped: number }> {
  const dir = join(SESSIONS, id);

  const metaRaw = await readFile(join(dir, "meta.json"), "utf8").catch(() => undefined);
  if (!metaRaw) return { messages: 0, skipped: 0 };
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(metaRaw);
  } catch {
    console.error(`  ${id}: meta.json ilegível — pulando`);
    return { messages: 0, skipped: 0 };
  }

  // Rebuild from scratch so a re-run can't double-insert.
  deleteSession(id);
  recordSession({
    id,
    agent: String(meta.agent ?? "unknown"),
    cwd: meta.cwd as string | undefined,
    model: meta.model as string | undefined,
    sdkSessionId: meta.sdkSessionId as string | undefined,
    title: meta.title as string | undefined,
    preview: meta.preview as string | undefined,
    createdAt: meta.createdAt as string | undefined,
  });

  const raw = await readFile(join(dir, "transcript.jsonl"), "utf8").catch(() => "");
  let messages = 0;
  let skipped = 0;

  const db = openDb();
  db.exec("BEGIN");
  try {
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        skipped += 1; // a torn final line from a crash
        continue;
      }
      recordMessage(id, parsed);
      messages += 1;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return { messages, skipped };
}

const ids = (await readdir(SESSIONS).catch(() => [] as string[])).filter(
  (id) => only.size === 0 || only.has(id),
);

if (ids.length === 0) {
  console.log(only.size ? "Nenhuma das sessões pedidas existe." : "Nenhuma sessão em disco.");
  process.exit(0);
}

console.log(`Importando ${ids.length} sessão(ões) de ${SESSIONS}\n`);
let total = 0;
let torn = 0;
for (const id of ids) {
  const { messages, skipped } = await importSession(id);
  total += messages;
  torn += skipped;
  const note = skipped ? `  (${skipped} linha(s) corrompida(s) ignorada(s))` : "";
  console.log(`  ${id.slice(0, 8)}  ${String(messages).padStart(5)} mensagens${note}`);
}

const s = stats();
console.log(
  `\nPronto: ${total} mensagens importadas${torn ? `, ${torn} linha(s) corrompida(s) ignorada(s)` : ""}.`,
);
console.log(`Base agora: ${s.sessions} sessões · ${s.messages} mensagens · ${s.blocks} blocos.`);
