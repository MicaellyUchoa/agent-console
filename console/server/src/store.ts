import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { deleteMessagesAt, deleteSession, openDb, recordMessage, recordSession } from "./db.js";
import type { SessionSummary } from "./session.js";

/**
 * Conversations on disk: one directory per session with a `meta.json` and an
 * append-only `transcript.jsonl`. These files remain the source of truth — a
 * session survives a server restart because its lines are already written, and
 * the worst a crash can cost is the last line.
 *
 * Every write here is mirrored into `db.ts`, which holds the same conversations
 * in a queryable shape. The mirror is best-effort and never blocks the file.
 */
export { ROOT, UPLOADS } from "./paths.js";
import { AVATARS, KNOWLEDGE, SESSIONS, UPLOADS } from "./paths.js";

export type StoredSession = SessionSummary & { archived: true; savedAt?: string };

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const MEDIA_TYPES: Record<string, ImageMediaType> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export function isImageMediaType(value: string): value is ImageMediaType {
  return value in EXTENSIONS;
}

export async function ensureStore(): Promise<void> {
  await mkdir(SESSIONS, { recursive: true });
  await mkdir(UPLOADS, { recursive: true });
  await mkdir(AVATARS, { recursive: true });
  // Exists from the first boot: an agent told to write here should find a
  // directory, not a reason to fall back to the repo it happens to be in.
  await mkdir(KNOWLEDGE, { recursive: true });
  openDb(); // creates the file and applies the schema on first run
}

/** Ids come off the URL; keep them to the shape `randomUUID` produces. */
function safeId(id: string): string | undefined {
  return /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;
}

function safeName(name: string): string {
  return name.replace(/[^a-z0-9._-]/gi, "_").slice(0, 80) || "_";
}

const sessionDir = (id: string) => join(SESSIONS, id);
const metaPath = (id: string) => join(sessionDir(id), "meta.json");
const transcriptPath = (id: string) => join(sessionDir(id), "transcript.jsonl");

/**
 * Writes for one session run in order and never block the caller — a session
 * should not stall because the disk is slow, and a failed write should not take
 * the conversation down with it.
 */
const chains = new Map<string, Promise<unknown>>();

function enqueue<T>(id: string, task: () => Promise<T>): Promise<T> {
  const next = (chains.get(id) ?? Promise.resolve()).then(task, task);
  // The chain must survive a failed task, or one bad write stops every write
  // after it. Callers that care about the outcome await the returned promise.
  chains.set(
    id,
    next.catch((error) => {
      console.error(`[store] ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }),
  );
  return next;
}

export function saveMeta(summary: SessionSummary): void {
  enqueue(summary.id, async () => {
    await mkdir(sessionDir(summary.id), { recursive: true });
    // A session read back from disk is never running.
    const meta = { ...summary, state: "idle", savedAt: new Date().toISOString() };
    await writeFile(metaPath(summary.id), JSON.stringify(meta, null, 2));
    recordSession(summary);
  });
}

export function appendMessage(id: string, message: SDKMessage): void {
  enqueue(id, async () => {
    await mkdir(sessionDir(id), { recursive: true });
    // Dehydrated once and written to both: the file stays authoritative, the
    // database mirrors it. Same queue, so the two never disagree on order.
    const stored = await dehydrate(message);
    await appendFile(transcriptPath(id), `${JSON.stringify(stored)}\n`);
    recordMessage(id, stored);
  });
}

/**
 * Pull base64 images out of a message and leave a URL behind. A screenshot is
 * megabytes of base64 that would otherwise land in every transcript line and
 * be re-read on every open; on disk it belongs in `uploads/`, once.
 */
async function dehydrate(value: unknown): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map(dehydrate));
  if (!value || typeof value !== "object") return value;

  const record = value as Record<string, unknown>;
  const source = record.source as Record<string, unknown> | undefined;
  if (record.type === "image" && source?.type === "base64" && typeof source.data === "string") {
    const mediaType = String(source.media_type ?? "image/png");
    const file = `${randomUUID()}.${EXTENSIONS[mediaType] ?? "bin"}`;
    await writeFile(join(UPLOADS, file), Buffer.from(source.data, "base64"));
    return { type: "image", source: { type: "url", url: `/api/uploads/${file}` } };
  }

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) out[key] = await dehydrate(item);
  return out;
}

/** Every `/api/uploads/<file>` a chunk of transcript mentions. */
function uploadsIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(/\/api\/uploads\/([\w.-]+)/g)) found.add(match[1]);
  return found;
}

/**
 * Drop messages from a conversation and reclaim what they held.
 *
 * Indices are positions in the stored transcript. Appends only ever add to the
 * end, so an index stays valid while the agent keeps talking — but two removals
 * at once would shift each other, which is why this runs on the session's write
 * queue rather than beside it.
 */
export async function removeMessages(
  id: string,
  indices: number[],
): Promise<{ removed: number; freed: number }> {
  const safe = safeId(id);
  if (!safe || indices.length === 0) return { removed: 0, freed: 0 };

  return enqueue(safe, async () => {
    const raw = await readFile(transcriptPath(safe), "utf8").catch(() => "");
    if (!raw) return { removed: 0, freed: 0 };

    const lines = raw.split("\n").filter((line) => line.trim());
    const doomed = new Set(indices);
    const kept: string[] = [];
    let dropped = "";
    let removed = 0;

    lines.forEach((line, index) => {
      if (!doomed.has(index)) return kept.push(line);
      dropped += line;
      removed += 1;
    });
    if (removed === 0) return { removed: 0, freed: 0 };

    // Same positions, same queue — the table drops exactly what the file does.
    deleteMessagesAt(safe, indices);

    const before = raw.length;
    const text = kept.length ? `${kept.join("\n")}\n` : "";
    await writeFile(transcriptPath(safe), text);
    let freed = before - text.length;

    // An upload still mentioned by a surviving line is still in use — only the
    // ones that leave with these messages get deleted.
    const survivors = uploadsIn(kept.join("\n"));
    for (const file of uploadsIn(dropped)) {
      if (survivors.has(file)) continue;
      const path = join(UPLOADS, file);
      const size = await stat(path)
        .then((s) => s.size)
        .catch(() => 0);
      await rm(path, { force: true });
      freed += size;
    }

    return { removed, freed };
  });
}

const lastActivity = (s: SessionSummary) => s.lastActivityAt ?? s.createdAt;

export async function listStored(): Promise<StoredSession[]> {
  const ids = await readdir(SESSIONS).catch(() => [] as string[]);
  const sessions: StoredSession[] = [];

  for (const id of ids) {
    const raw = await readFile(metaPath(id), "utf8").catch(() => undefined);
    if (!raw) continue;
    try {
      sessions.push({ ...(JSON.parse(raw) as SessionSummary), archived: true });
    } catch {
      continue; // a half-written meta is not worth failing the whole listing
    }
  }

  return sessions.sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)));
}

export async function readMeta(id: string): Promise<SessionSummary | undefined> {
  const safe = safeId(id);
  if (!safe) return undefined;
  const raw = await readFile(metaPath(safe), "utf8").catch(() => undefined);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as SessionSummary;
  } catch {
    return undefined;
  }
}

/**
 * Patch a stored conversation's meta with no agent behind it to carry the
 * change. Used for fields a person can set on an archived topic directly —
 * `topicStatus` today — where waking the whole session just to flip one flag
 * would be a heavier operation than the click that asked for it.
 */
export async function patchMeta(
  id: string,
  patch: Partial<SessionSummary>,
): Promise<SessionSummary | undefined> {
  const current = await readMeta(id);
  if (!current) return undefined;
  const merged = { ...current, ...patch };
  saveMeta(merged);
  return merged;
}

export async function readTranscript(id: string): Promise<unknown[]> {
  const safe = safeId(id);
  if (!safe) return [];
  const raw = await readFile(transcriptPath(safe), "utf8").catch(() => "");
  const messages: unknown[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      messages.push(JSON.parse(line));
    } catch {
      continue; // a torn final line from a crash; everything before it stands
    }
  }
  return messages;
}

/**
 * A slice of a conversation, with the offset it starts at.
 *
 * The offset is not a detail: `turn.indices` in the client are positions in the
 * stored transcript, and deleting a message is "remove line N". Hand back a
 * slice without saying where it began and the first delete would take the wrong
 * message off the disk. Every window carries its own origin for that reason.
 */
export type Window = { messages: unknown[]; offset: number; total: number };

/** How much of a conversation is worth shipping to open it. */
const WINDOW_BYTES = 600 * 1024;
const MAX_TURNS = 8;
const MIN_TURNS = 2;

/**
 * Does this line start one of your prompts — the boundary between two bubbles?
 *
 * A string test rather than a parse. A transcript is tens of thousands of lines
 * and the whole point of this module is to stop paying for all of them; parsing
 * every line to find eight boundaries would put the cost back where it was.
 * The shape is ours (`JSON.stringify` of a message we built), so the prefix is
 * stable, and the worst a pasted `"type":"tool_result"` inside a prompt can do
 * is miss a boundary and make the window one turn bigger.
 */
function startsATurn(line: string): boolean {
  return line.startsWith('{"type":"user"') && !line.includes('"type":"tool_result"');
}

/**
 * The tail of a conversation, cut at a turn boundary.
 *
 * Cut by turns, not by messages: one reply here runs to a hundred messages of
 * tool traffic, so "the last 200 messages" lands in the middle of somebody's
 * work, while "the last few turns" is what a person means by where they left
 * off. The byte budget is the second half of that — turns vary from a sentence
 * to a megabyte, and a count alone would ship either too little or far too much.
 *
 * `before` walks further back, one page at a time, for reading older history.
 */
export async function readWindow(
  id: string,
  options: { before?: number } = {},
): Promise<Window> {
  const safe = safeId(id);
  if (!safe) return { messages: [], offset: 0, total: 0 };

  const raw = await readFile(transcriptPath(safe), "utf8").catch(() => "");
  const lines = raw.split("\n").filter((line) => line.trim());
  const total = lines.length;

  const until = Math.max(0, Math.min(options.before ?? total, total));
  if (until === 0) return { messages: [], offset: 0, total };

  // Back from the cut, taking whole turns until either budget runs out.
  let from = 0;
  let turns = 0;
  let bytes = 0;
  for (let index = until - 1; index >= 0; index--) {
    bytes += lines[index].length;
    if (!startsATurn(lines[index])) continue;
    turns += 1;
    from = index;
    if (turns >= MIN_TURNS && (turns >= MAX_TURNS || bytes >= WINDOW_BYTES)) break;
  }

  // A window that advanced nowhere would leave "load more" pointing at itself.
  // Happens on a conversation with no prompt boundary above the cut at all.
  if (from >= until) from = Math.max(0, until - 50);

  const messages: unknown[] = [];
  for (const line of lines.slice(from, until)) {
    try {
      messages.push(JSON.parse(line));
    } catch {
      continue; // a torn line from a crash; everything around it still stands
    }
  }
  return { messages, offset: from, total };
}

export async function removeStored(id: string): Promise<boolean> {
  const safe = safeId(id);
  if (!safe) return false;
  await rm(sessionDir(safe), { recursive: true, force: true });
  deleteSession(safe);
  return true;
}

// --- avatars ------------------------------------------------------------
// Keyed by agent name, so every conversation with `cj` wears the same face.

export async function findAvatar(agent: string): Promise<{ path: string; mediaType: string } | undefined> {
  // Case-insensitively: the name reaching here is not always the one the agent
  // was configured with. An agent reporting board work signs it however it
  // writes its own name — `CJ` — and that must still find `cj.png`.
  const base = safeName(agent).toLowerCase();
  const files = await readdir(AVATARS).catch(() => [] as string[]);
  const match = files.find((file) => file.slice(0, file.lastIndexOf(".")).toLowerCase() === base);
  if (!match) return undefined;
  const ext = match.slice(match.lastIndexOf(".") + 1).toLowerCase();
  return { path: join(AVATARS, match), mediaType: MEDIA_TYPES[ext] ?? "application/octet-stream" };
}

export async function writeAvatar(agent: string, mediaType: ImageMediaType, data: Buffer): Promise<void> {
  await removeAvatar(agent);
  await writeFile(join(AVATARS, `${safeName(agent)}.${EXTENSIONS[mediaType]}`), data);
}

export async function removeAvatar(agent: string): Promise<void> {
  const existing = await findAvatar(agent);
  if (existing) await rm(existing.path, { force: true });
}
