import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where everything lives on disk. Its own module so that `store` and `db` can
 * both reach it without importing each other — they are peers writing the same
 * conversation, not layers.
 */
export const ROOT = process.env.AGENT_CONSOLE_HOME ?? join(homedir(), ".agent-console");
export const UPLOADS = join(ROOT, "uploads");
export const SESSIONS = join(ROOT, "sessions");
export const AVATARS = join(ROOT, "avatars");
/** Snapshots of HTML the agents published, so a card still opens next week. */
export const PAGES = join(ROOT, "pages");

/**
 * Where agents, skills, tools and memory already live.
 *
 * Resolved the same way `agents.ts` resolves `.claude/agents`: from the home
 * directory, with no environment variable in the way. An override here that the
 * rest of the console did not honour would be worse than none — knowledge in one
 * directory and the agents that write it in another.
 */
export const CLAUDE_HOME = join(homedir(), ".claude");

/**
 * Written knowledge that belongs to no repository.
 *
 * A note about how something works is worth keeping, but a note living inside a
 * repo is one `git add .` away from a branch it was never meant to reach. This
 * is outside every working tree, so that cannot happen.
 *
 * It lives under `~/.claude` rather than here because of what the two
 * directories are. `~/.agent-console` holds what the console *produced* —
 * transcripts, uploads, the database, page snapshots — and none of it was
 * authored by anyone. Knowledge was written by hand, like the agents, the
 * skills and the tools it sits beside. `~/.claude` is the unit you copy to a
 * new machine; this belongs in it, and it does not stop existing because the
 * console was uninstalled.
 */
export const KNOWLEDGE = join(CLAUDE_HOME, "knowledge");
export const DB_PATH = join(ROOT, "agent-console.db");
