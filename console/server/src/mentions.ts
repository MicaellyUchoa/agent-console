import type { AgentSpec } from "./agents.js";

/** Lowercase, no accents, no spaces — "Homem-Aranha" and "homem aranha" meet here. */
function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, "");
}

/**
 * Who a message calls, by `@`, in the order they were called.
 *
 * Only names that belong to an agent count: `@anthropic-ai/sdk` in a pasted
 * import or an e-mail address is not a summons, and treating every `@` as one
 * would start conversations with characters that do not exist. Matches the slug
 * (`@tony`) and the display name with its spaces taken out (`@TonyStark`).
 *
 * The lookbehind keeps `fulano@empresa.com.br` from reading as `@empresa`.
 */
export function mentionsIn(text: string, agents: AgentSpec[]): string[] {
  const byKey = new Map<string, string>();
  for (const agent of agents) {
    byKey.set(fold(agent.name), agent.name);
    if (agent.displayName) byKey.set(fold(agent.displayName), agent.name);
  }

  const found: string[] = [];
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_@])@([\p{L}\p{N}_.-]+)/gu)) {
    // A sentence can end right after a name: "@tony." is still Tony.
    const key = fold(match[1].replace(/[.-]+$/, ""));
    const name = byKey.get(key);
    if (name && !found.includes(name)) found.push(name);
  }
  return found;
}
