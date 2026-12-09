import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import matter from "gray-matter";
import { openDb } from "./db.js";
import { KNOWLEDGE } from "./paths.js";
import { readProfile } from "./profile.js";

/**
 * The team's written knowledge, indexed for lookup.
 *
 * Nothing here owns a document. Claude Code memories, `.product-team/knowledge`
 * docs and skill references stay exactly where they are and remain the source
 * of truth — this makes them findable from any working directory, which is the
 * one thing they are not on their own: a memory written under one project's
 * directory is invisible from every other.
 *
 * Reindex is idempotent; run it whenever the docs change.
 */

/** Where to look, in order. Override with AGENT_CONSOLE_KNOWLEDGE (colon-separated). */
export function knowledgeRoots(): string[] {
  const override = process.env.AGENT_CONSOLE_KNOWLEDGE;
  if (override) return override.split(":").filter(Boolean);

  const home = homedir();
  return [
    // First, and where new notes are meant to land: outside every working tree,
    // so writing something down can never turn into committing it by accident.
    KNOWLEDGE,
    // The folder the person pointed at in Ajustes, when there is one.
    ...(readProfile().pastaConhecimento ? [readProfile().pastaConhecimento!] : []),
    // Every project's memories, not just the current directory's.
    join(home, ".claude", "projects"),
    // Docs that live with the code they describe.
    join(home, "projects"),
    // Runbooks and references already written as skills.
    join(home, ".claude", "skills"),
    // Scripts worth keeping: the ones an agent would otherwise rewrite in /tmp.
    join(home, ".claude", "tools"),
  ];
}

/** Directories worth descending into, by name. Keeps the walk cheap and honest. */
const INTERESTING = new Set([
  "memory",
  "knowledge",
  "references",
  "docs",
  ".product-team",
  "skills",
  // Scripts the team wrote once and keeps reusing. Without an index they get
  // rebuilt from scratch every few months, in /tmp, by an agent that has no
  // idea the last one existed.
  "tools",
  "scripts",
]);

/**
 * Runnable tools count as knowledge too — but only inside a tools directory.
 * Indexing scripts found anywhere would sweep in every source file in a repo.
 */
const SCRIPT_EXTENSIONS = [".py", ".sh", ".mjs", ".js", ".ts"];
const TOOL_DIRS = ["/tools/", "/scripts/"];

function isTool(path: string): boolean {
  return TOOL_DIRS.some((d) => path.includes(d)) && SCRIPT_EXTENSIONS.some((e) => path.endsWith(e));
}
const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", ".venv", "__pycache__"]);
const MAX_DEPTH = 6;
const MAX_BYTES = 400_000;

/**
 * A document only counts as knowledge if it lives in a directory meant for it.
 *
 * Without this, walking a repository sweeps in CHANGELOG, CONTRIBUTING and
 * PULL_REQUEST_TEMPLATE — files that answer no question anyone asks an agent,
 * and that dilute every search they appear in.
 */
function isKnowledgePath(path: string): boolean {
  return inPersonFolder(path) || [...INTERESTING].some((dir) => path.includes(`/${dir}/`));
}

/** Everything in the folder the person chose counts, whatever its subfolders are called. */
function inPersonFolder(path: string): boolean {
  const folder = readProfile().pastaConhecimento;
  return !!folder && path.startsWith(`${folder}/`);
}

const INDEX_FILES = new Set(["MEMORY.MD", "INDEX.MD", "README.MD", "SUMMARY.MD"]);

async function walk(dir: string, depth: number, found: string[]): Promise<void> {
  if (depth > MAX_DEPTH) return;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    let info;
    try {
      info = await stat(full);
    } catch {
      continue;
    }

    if (info.isDirectory()) {
      // Descend freely near the top; deeper, only into directories that are
      // plausibly documentation. Without this the walk becomes a repo scan.
      if (depth < 2 || INTERESTING.has(entry) || inPersonFolder(full)) await walk(full, depth + 1, found);
      continue;
    }
    // Index files are lists of links to the real documents: they match every
    // query and answer none, so they crowd out the document you wanted.
    if (INDEX_FILES.has(entry.toUpperCase())) continue;
    if (info.size > MAX_BYTES) continue;
    if (entry.endsWith(".md") && isKnowledgePath(full)) found.push(full);
    else if (isTool(full)) found.push(full);
  }
}

/** A readable title: the frontmatter name, else the first heading, else the filename. */
function titleOf(path: string, data: Record<string, unknown>, body: string): string {
  if (typeof data.name === "string" && data.name.trim()) return data.name.trim();
  const heading = body.match(/^#\s+(.+)$/m);
  if (heading) return heading[1].trim();
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
}

/** What the document is about, for the index the agent reads first. */
function summaryOf(data: Record<string, unknown>, body: string): string {
  if (typeof data.description === "string" && data.description.trim()) {
    return data.description.trim().slice(0, 300);
  }
  const firstProse = body
    .split("\n")
    .find((line) => line.trim() && !line.startsWith("#") && !line.startsWith("---"));
  return (firstProse ?? "").trim().slice(0, 300);
}

/** Which of the roots a document came from — shown so you know what you're reading. */
function sourceOf(path: string): string {
  // Checked first: what makes this one different is that somebody sat down and
  // wrote it, deliberately, outside any repository.
  if (path.startsWith(`${KNOWLEDGE}/`)) return "conhecimento";
  if (isTool(path)) return "ferramenta";
  if (path.includes("/.claude/projects/") && path.includes("/memory/")) return "memória";
  if (path.includes("/.claude/skills/")) return "skill";
  if (path.includes("/.product-team/")) return "product-team";
  return "doc";
}

/**
 * A script's own header is its documentation: the Python docstring, or the
 * run of `#` comments at the top. A tool whose header says nothing is a tool
 * nobody will find — which is why the indexer reports those separately.
 */
function scriptHeader(body: string): { title: string; summary: string } {
  const doc = body.match(/"""([\s\S]*?)"""|'''([\s\S]*?)'''/);
  let lines: string[] = [];
  if (doc) {
    lines = (doc[1] ?? doc[2] ?? "").trim().split("\n");
  } else {
    for (const line of body.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("#!")) continue;
      if (trimmed.startsWith("#")) lines.push(trimmed.replace(/^#+\s?/, ""));
      else if (lines.length > 0) break;
      else if (trimmed) break;
    }
  }
  const clean = lines.map((l) => l.trim()).filter(Boolean);
  return { title: clean[0] ?? "", summary: clean.join(" ").slice(0, 300) };
}

export type IndexReport = {
  indexed: number;
  skipped: number;
  roots: string[];
  /** Tools whose header says nothing — findable by name only, so worth naming. */
  undocumented: string[];
};

/** One indexable document, read and described. */
type Entry = {
  path: string;
  title: string;
  summary: string;
  source: string;
  body: string;
  bytes: number;
  modified: string | null;
  /** A script whose header says nothing about what it does. */
  undocumented: boolean;
};

/**
 * Read a file and describe it the way the index wants it, or undefined when it
 * does not belong there.
 *
 * Its own function because two callers need to agree on the answer: the full
 * reindex at boot and the incremental refresh below. Two copies of "what counts
 * as knowledge, and what is its title" would drift, and the symptom would be a
 * document that the refresh indexes one way and the next boot indexes another.
 */
async function describe(path: string): Promise<Entry | undefined> {
  let raw: string;
  let modified: string | null = null;
  try {
    raw = await readFile(path, "utf8");
    modified = (await stat(path)).mtime.toISOString();
  } catch {
    return undefined;
  }
  // An index of empty files is worse than no index — it dilutes every search.
  if (raw.trim().length < 40) return undefined;

  let title: string;
  let summary: string;
  let body = raw;
  let undocumented = false;

  if (isTool(path)) {
    const header = scriptHeader(raw);
    title = path.slice(path.lastIndexOf("/") + 1);
    summary = header.summary || "(sem descrição no cabeçalho do script)";
    undocumented = !header.summary;
  } else {
    let data: Record<string, unknown> = {};
    try {
      const parsed = matter(raw);
      data = parsed.data as Record<string, unknown>;
      body = parsed.content;
    } catch {
      /* not frontmatter, index as-is */
    }
    title = titleOf(path, data, body);
    summary = summaryOf(data, body);
  }

  return { path, title, summary, source: sourceOf(path), body, bytes: raw.length, modified, undocumented };
}

export async function reindexKnowledge(): Promise<IndexReport> {
  const roots = knowledgeRoots();
  const files: string[] = [];
  for (const root of roots) await walk(root, 0, files);

  const entries: Entry[] = [];
  let skipped = 0;
  for (const path of files) {
    const entry = await describe(path);
    if (!entry) {
      skipped++;
      continue;
    }
    entries.push(entry);
  }

  const d = openDb();
  d.exec("BEGIN");
  try {
    d.exec("DELETE FROM knowledge_fts");
    d.exec("DELETE FROM knowledge");
    for (const entry of entries) write(d, entry);
    d.exec("COMMIT");
  } catch (error) {
    d.exec("ROLLBACK");
    throw error;
  }

  return {
    indexed: entries.length,
    skipped,
    roots,
    undocumented: entries.filter((e) => e.undocumented).map((e) => e.path),
  };
}

/** Put one described document into both tables, replacing whatever was there. */
function write(d: ReturnType<typeof openDb>, entry: Entry): void {
  d.prepare(`DELETE FROM knowledge_fts WHERE path = ?`).run(entry.path);
  d.prepare(
    `INSERT OR REPLACE INTO knowledge
       (path, title, summary, source, body, bytes, modified_at, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
  ).run(entry.path, entry.title, entry.summary, entry.source, entry.body, entry.bytes, entry.modified);
  d.prepare(`INSERT INTO knowledge_fts (title, summary, body, path) VALUES (?, ?, ?, ?)`).run(
    entry.title,
    entry.summary,
    entry.body,
    entry.path,
  );
}

export type RefreshReport = { added: number; updated: number; removed: number };

/**
 * Bring `~/.claude/knowledge` up to date, now.
 *
 * The full reindex runs once at boot and walks five roots to depth six — too
 * heavy to run before a search. But only one of those roots changes while the
 * console is up: the directory where a note written *today* lands. A document
 * saved during a conversation used to be invisible until the next restart,
 * which made "escreva isso no conhecimento" a thing you had to remember to
 * finish later. So the read tools call this first, and it is written to be cheap
 * enough for that: the directory is walked, but a file is only re-read when its
 * mtime or size stopped matching the row that represents it. Steady state is a
 * few stats and no writes.
 *
 * The catalogue in the system prompt is a separate question — it is built when a
 * session starts, so a note written mid-conversation is findable by the tools
 * immediately and appears in the briefing of the next conversation.
 */
export async function refreshKnowledge(): Promise<RefreshReport> {
  const report: RefreshReport = { added: 0, updated: 0, removed: 0 };
  // The same walk the full reindex uses, so the two agree on what belongs.
  const files: string[] = [];
  await walk(KNOWLEDGE, 0, files);

  const d = openDb();
  const known = new Map(
    (
      d
        .prepare(`SELECT path, modified_at FROM knowledge WHERE path LIKE ?`)
        .all(`${KNOWLEDGE}/%`) as { path: string; modified_at: string | null }[]
    ).map((r) => [r.path, r]),
  );

  for (const path of files) {
    const row = known.get(path);
    known.delete(path);
    let modified: string | undefined;
    try {
      modified = (await stat(path)).mtime.toISOString();
    } catch {
      continue; // vanished between the walk and the stat
    }
    // Unchanged: the row already says what the file says.
    //
    // mtime and nothing else. The obvious second check — does the size still
    // match? — cannot work here: `bytes` holds the length of the decoded text
    // while `stat` reports bytes on disk, and a single accented character makes
    // the two disagree forever. Every document here is in Portuguese, so that
    // check quietly re-indexed the whole directory on every single call.
    if (row && row.modified_at === modified) continue;

    const entry = await describe(path);
    if (!entry) continue;
    write(d, entry);
    if (row) report.updated += 1;
    else report.added += 1;
  }

  // Whatever the walk did not find is gone from disk, so it goes from the index.
  for (const path of known.keys()) {
    d.prepare(`DELETE FROM knowledge_fts WHERE path = ?`).run(path);
    d.prepare(`DELETE FROM knowledge WHERE path = ?`).run(path);
    report.removed += 1;
  }

  return report;
}

export type KnowledgeHit = { path: string; title: string; summary: string; source: string; snippet: string };

/** Words FTS5 would spend effort on that carry no meaning in a question. */
const STOP = new Set([
  "o", "a", "os", "as", "de", "do", "da", "dos", "das", "em", "no", "na", "um", "uma",
  "para", "por", "com", "que", "e", "ou", "como", "qual", "quais", "funciona", "fluxo",
  "the", "of", "for", "and", "how",
]);

/** Terms worth matching on, cleaned of anything FTS5 reads as an operator. */
function terms(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
}

function run(match: string, limit: number): KnowledgeHit[] {
  return openDb()
    .prepare(
      `SELECT k.path, k.title, k.summary, k.source,
              snippet(knowledge_fts, 2, '«', '»', '…', 18) AS snippet
         FROM knowledge_fts f JOIN knowledge k ON k.path = f.path
        WHERE knowledge_fts MATCH ?
        ORDER BY rank LIMIT ?`,
    )
    .all(match, limit) as KnowledgeHit[];
}

/**
 * Search, widening until something comes back.
 *
 * A person asks "como funciona o fluxo de pagamento do checkout?" — as an
 * exact phrase that matches nothing, even when the document is right there.
 * So: try the phrase, then all the meaningful words, then any of them. The
 * first non-empty result wins, which keeps precision when precision is
 * available and finds the document when it isn't.
 */
export function searchKnowledge(query: string, limit = 8): KnowledgeHit[] {
  const words = terms(query);
  const phrase = `"${query.replace(/"/g, '""')}"`;
  const attempts = [
    phrase,
    words.length > 1 ? words.map((w) => `"${w}"`).join(" AND ") : "",
    // OR only for a short query. On a long one it matches almost everything,
    // and a confident answer built on one incidental word is worse than "nada
    // escrito sobre isso" — which is itself useful information.
    words.length > 0 && words.length <= 3 ? words.map((w) => `"${w}"`).join(" OR ") : "",
  ].filter(Boolean);

  for (const match of attempts) {
    try {
      const hits = run(match, limit);
      if (hits.length > 0) return hits;
    } catch {
      continue; // malformed for this shape; the next attempt is simpler
    }
  }
  return [];
}

export function readKnowledge(path: string): { path: string; title: string; body: string } | undefined {
  const d = openDb();
  const row =
    (d.prepare(`SELECT path, title, body FROM knowledge WHERE path = ?`).get(path) as
      | { path: string; title: string; body: string }
      | undefined) ??
    (d.prepare(`SELECT path, title, body FROM knowledge WHERE path LIKE '%' || ? || '%' LIMIT 1`).get(
      path,
    ) as { path: string; title: string; body: string } | undefined);
  return row;
}

/**
 * The whole index as one cheap list — title, source and one line each.
 *
 * This is what goes in front of an agent at the start: enough to know what
 * exists and whether to look, without loading any document.
 */
/** Curated sources first: these are written *for* this, and are worth their tokens. */
const SOURCE_RANK: Record<string, number> = {
  conhecimento: 0,
  memória: 1,
  "product-team": 2,
  skill: 3,
  doc: 4,
};

/**
 * The catalogue, bounded.
 *
 * This rides in every session's system prompt, so it has a budget. Curated
 * sources come first and the rest is summarised as a count — an agent that
 * needs the long tail can call `list_knowledge`, which has no budget at all.
 */
export function knowledgeIndex(maxChars = 4000): { count: number; text: string } {
  const rows = openDb()
    .prepare(`SELECT title, summary, source, path FROM knowledge`)
    .all() as { title: string; summary: string; source: string; path: string }[];

  if (rows.length === 0) return { count: 0, text: "" };

  rows.sort(
    (a, b) => (SOURCE_RANK[a.source] ?? 9) - (SOURCE_RANK[b.source] ?? 9) || a.title.localeCompare(b.title),
  );

  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const r of rows) {
    const short = r.summary ? ` — ${r.summary.slice(0, 110)}` : "";
    const line = `- [${r.source}] ${r.title}${short}`;
    if (used + line.length > maxChars) {
      omitted++;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted > 0) {
    lines.push(
      `- …e mais ${omitted} documento(s) não listados aqui por espaço. ` +
        "Use `list_knowledge` para ver todos, ou `search_knowledge` direto.",
    );
  }
  return { count: rows.length, text: lines.join("\n") };
}

/** The full catalogue, for `list_knowledge` — no budget, because it is on demand. */
export function knowledgeIndexFull(): { count: number; text: string } {
  return knowledgeIndex(Number.MAX_SAFE_INTEGER);
}
