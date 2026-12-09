import { readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import matter from "gray-matter";

export type AgentSpec = {
  /** Slug from the frontmatter `name:` (falls back to the filename). Stays
   * the stable identifier everywhere it is used as one — session creation,
   * avatar lookup, Task-tool invocation — so it can't drift out of sync with
   * the filename or the console's own bookkeeping. */
  name: string;
  /**
   * How the persona is shown in the UI, when it differs from `name`. `name`
   * stays a lowercase one-word slug because it doubles as the Claude Code
   * subagent identifier; `displayName` is the only place formatting (spaces,
   * capitals) belongs. Falls back to `name` wherever it is missing.
   */
  displayName?: string;
  /** A system voice name ("Luciana") for reading this persona's replies aloud. */
  voice?: string;
  description: string;
  /** Why the character exists, in one line: `motivo:` from the frontmatter, else the gist of the description. */
  why: string;
  /** `inherit` means "use whatever model the session picked". */
  model: string;
  /** Markdown body — this becomes the session's persona. */
  prompt: string;
  source: string;
  /**
   * What this agent is *for*, when it is for something the console itself has to
   * find. Only `manager` means anything today: the console needs to know who
   * keeps the board to know whose conversation the daily notice belongs in.
   *
   * A field on the agent and not a name in the console's configuration, because
   * the persona is whoever installed it — the role is the durable thing and the
   * character is not. Hardcoding a name meant the feature only worked for the
   * one team whose manager happened to be called that.
   */
  role?: "manager";
  /**
   * Tools this role never uses (`Edit`, `Write`, `Bash`), by the name the model
   * calls them. The prompt alone is a request; this is enforced by the harness.
   */
  deniedTools?: string[];
  /**
   * The exception to `deniedTools` for file tools: `[".md"]` lets an agent that
   * does not code still write documents. Anything else stays denied.
   */
  writableExtensions?: string[];
};

const AGENT_DIRS = [
  join(homedir(), ".claude", "agents"),
  join(process.cwd(), ".claude", "agents"),
];

async function readAgentDir(dir: string): Promise<AgentSpec[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return []; // directory is optional
  }

  const agents: AgentSpec[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const source = join(dir, entry);
    const raw = await readFile(source, "utf8");
    // A malformed frontmatter used to take the whole list down with it.
    let data: Record<string, unknown>;
    let content: string;
    try {
      ({ data, content } = matter(raw) as { data: Record<string, unknown>; content: string });
    } catch (error) {
      console.error(`[agentes] ${source} tem frontmatter inválido e ficou de fora:`, error);
      continue;
    }
    const name = typeof data.name === "string" ? data.name : entry.replace(/\.md$/, "");
    agents.push({
      name,
      displayName: typeof data.displayName === "string" ? data.displayName : undefined,
      voice: typeof data.voice === "string" ? data.voice : undefined,
      description: typeof data.description === "string" ? data.description : "",
      why: typeof data.motivo === "string" ? data.motivo : gist(typeof data.description === "string" ? data.description : ""),
      model: typeof data.model === "string" ? data.model : "inherit",
      prompt: content.trim(),
      source,
      role: data.role === "manager" ? "manager" : undefined,
      // `denied_tools` is how agents written for Renan's console spell it.
      deniedTools: toolList(data.deniedTools ?? data.denied_tools),
      writableExtensions: toolList(data.writableExtensions ?? data.writable_extensions)?.map((e) =>
        (e.trim().startsWith(".") ? e.trim() : `.${e.trim()}`).toLowerCase(),
      ),
    });
  }
  return agents;
}

function toolList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tools = value.filter((t): t is string => typeof t === "string" && t.trim() !== "");
  return tools.length ? tools : undefined;
}

/** The description without the routing boilerplate every character file ends with. */
function gist(description: string): string {
  return description
    .replace(/\s*N[ÃA]O use automaticamente.*$/is, "")
    .replace(/\s*Não escreve código.*$/is, "")
    .trim();
}

const USER_AGENTS = AGENT_DIRS[0];

/**
 * A new specialty on a character you already have: a line in its prompt, under
 * its own heading, and a mention in the description so routing and the
 * similar-character search see it too.
 */
export async function addSpecialty(name: string, specialty: string): Promise<AgentSpec> {
  const text = specialty.trim().replace(/\s+/g, " ");
  if (!text) throw new Error("descreva a especialidade");
  const agent = await getAgent(name);
  if (!agent || !agent.source.startsWith(`${USER_AGENTS}/`)) throw new Error(`personagem ${name} não encontrado`);
  const raw = await readFile(agent.source, "utf8");
  const heading = "## Especialidades adicionadas";
  const withBody = raw.includes(heading)
    ? `${raw.trimEnd()}\n- ${text}\n`
    : `${raw.trimEnd()}\n\n${heading}\n\n- ${text}\n`;
  // Edited as text: re-serialising the YAML would fold the long description line.
  // No ": " in it, which would break an unquoted YAML value.
  const mention = ` Também cuida de ${text.replace(/"/g, "'").replace(/:\s/g, ", ").replace(/\.$/, "")}.`;
  const updated = withBody.replace(/^(description:\s*)(.*)$/m, (_line, key: string, value: string) => {
    const quoted = value.endsWith('"') ? '"' : "";
    const inner = quoted ? value.slice(0, -1) : value;
    const cut = inner.search(/\s*N[ÃA]O use automaticamente/i);
    return cut >= 0
      ? `${key}${inner.slice(0, cut)}${mention}${inner.slice(cut)}${quoted}`
      : `${key}${inner}${mention}${quoted}`;
  });
  await writeFile(agent.source, updated);
  return (await getAgent(name))!;
}

/**
 * Project agents win over user agents on a name collision, matching how
 * Claude Code itself resolves `.claude/agents`.
 */
export async function listAgents(): Promise<AgentSpec[]> {
  const byName = new Map<string, AgentSpec>();
  for (const dir of AGENT_DIRS) {
    for (const agent of await readAgentDir(dir)) {
      byName.set(agent.name, agent);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function getAgent(name: string): Promise<AgentSpec | undefined> {
  return (await listAgents()).find((a) => a.name === name);
}

/**
 * Whoever keeps the board, by role rather than by name.
 *
 * Undefined is a normal answer, not a fault: a fresh install has no manager
 * until someone creates one, and everything that asks this has to work without
 * one. Two of them is a configuration mistake — the first by name order wins, so
 * the answer at least stops changing between calls.
 */
export async function managerAgent(): Promise<AgentSpec | undefined> {
  return (await listAgents()).find((a) => a.role === "manager");
}
