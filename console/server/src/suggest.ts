import { query } from "@anthropic-ai/claude-agent-sdk";
import { listAgents } from "./agents.js";

const MODEL = "claude-haiku-5-5";

export type Suggestion = { name: string; motivo: string };

/**
 * Who should take a subject, best first: the first opens the conversation and
 * the others are called in with @. Only characters you chose (they carry a
 * `displayName`), and only the ones still shown in your picker.
 */
export async function suggestAgents(subject: string, hidden: string[] = []): Promise<Suggestion[]> {
  const roster = (await listAgents()).filter((a) => a.displayName && !hidden.includes(a.name));
  if (!roster.length) return [];
  let out = "";
  for await (const message of query({
    prompt:
      `Assunto: ${subject}\n\nPersonagens disponíveis:\n` +
      roster.map((a) => `- ${a.name} (${a.displayName}): ${a.description.slice(0, 400)}`).join("\n"),
    options: {
      model: MODEL,
      tools: [],
      maxTurns: 1,
      systemPrompt:
        "Escolha os personagens que mais ajudam a tocar o assunto, do mais indicado ao menos. " +
        "De um a três; só inclua o segundo e o terceiro se acrescentam uma especialidade que o primeiro não cobre. " +
        "O motivo é uma frase curta dizendo o que cada um traz para este assunto. " +
        'Responda só JSON: {"agentes": [{"name": "slug", "motivo": "..."}]}.',
    },
  })) {
    if (message.type !== "assistant") continue;
    for (const block of (message.message.content ?? []) as { type: string; text?: string }[]) {
      if (block.type === "text" && block.text) out += block.text;
    }
  }
  const json = /\{[\s\S]*\}/.exec(out)?.[0];
  const picks = json ? ((JSON.parse(json) as { agentes?: Partial<Suggestion>[] }).agentes ?? []) : [];
  const seen = new Set<string>();
  return picks
    .filter((p): p is Suggestion => typeof p.name === "string" && roster.some((a) => a.name === p.name))
    .filter((p) => !seen.has(p.name) && seen.add(p.name))
    .slice(0, 3)
    .map((p) => ({ name: p.name, motivo: typeof p.motivo === "string" ? p.motivo : "" }));
}
