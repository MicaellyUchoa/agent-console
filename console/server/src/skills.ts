import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import { AsyncQueue } from "./asyncQueue.js";

/**
 * Which skills the console's agents get to see.
 *
 * Every skill installed for Claude Code is listed in every conversation's
 * context, name and description, before the agent has done anything — about
 * eight thousand tokens here, paid again by each agent that joins each
 * conversation. Most of it is one family: the `gsd:` project workflow, forty
 * skills for planning phases and milestones in a repository, which nobody
 * reaches for from a chat about a task. Leaving them out of the listing is the
 * single biggest cut in what an agent costs to start.
 *
 * Hidden here, not uninstalled: they still work in the CLI as before.
 */
const HIDDEN = [/^gsd:/];

let skills: string[] | undefined;

/** The allow-list, once it is known. Until then, every skill — the old behaviour. */
export function consoleSkills(): string[] | undefined {
  return skills;
}

/**
 * Read what is installed, once at boot. Asks a query that is never given a
 * prompt, so it costs no model call: the listing comes from the local process.
 */
export async function loadConsoleSkills(): Promise<void> {
  const input = new AsyncQueue<SDKUserMessage>();
  const probe = query({ prompt: input, options: { cwd: homedir(), settingSources: ["user", "project", "local"] } });
  try {
    const names = (await probe.supportedCommands()).map((c) => c.name);
    skills = names.filter((name) => !HIDDEN.some((pattern) => pattern.test(name)));
    console.log(`[skills] ${names.length - skills.length} skill(s) escondida(s) das conversas do console`);
  } catch (error) {
    console.error(`[skills] lista indisponível, todas ficam visíveis: ${error instanceof Error ? error.message : error}`);
  } finally {
    input.close();
    probe.close();
  }
}
