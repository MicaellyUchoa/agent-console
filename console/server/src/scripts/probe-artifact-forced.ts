/**
 * One-off: does explicitly forcing `settings.enableArtifact` (an inline
 * override the SDK's `Options.settings` field accepts, distinct from what
 * `settingSources` reads off disk) make the Artifact tool appear, when the
 * default (unset) does not? Answers whether this is a client-config gap or
 * an account/backend-side feature gate no client setting can open.
 *
 *   npx tsx src/scripts/probe-artifact-forced.ts tony
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { getAgent } from "../agents.js";

const name = process.argv[2] ?? "tony";
const agent = await getAgent(name);
if (!agent) {
  console.error(`Agente "${name}" não existe.`);
  process.exit(1);
}

async function* prompt() {
  yield {
    type: "user" as const,
    message: {
      role: "user" as const,
      content: "Sem chamar nada: você tem uma ferramenta chamada exatamente 'Artifact'? Responda só sim ou não.",
    },
    parent_tool_use_id: null,
  };
}

const stream = query({
  prompt: prompt(),
  options: {
    cwd: "/tmp",
    systemPrompt: { type: "preset", preset: "claude_code", append: agent.prompt },
    settingSources: ["user", "project", "local"],
    settings: { enableArtifact: true },
    permissionMode: "default",
  },
});

let answer = "";
for await (const message of stream) {
  if (message.type === "assistant") {
    const content = (message as { message?: { content?: unknown } }).message?.content;
    if (Array.isArray(content)) {
      for (const b of content as Record<string, unknown>[]) {
        if (b.type === "text" && typeof b.text === "string") answer += b.text;
      }
    }
  }
  if (message.type === "result") break;
}
console.log(answer.trim() || "(sem resposta)");
process.exit(0);
