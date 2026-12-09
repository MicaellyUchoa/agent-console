import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { listAgents } from "./agents.js";
import { ROOT } from "./paths.js";

/**
 * Speech to text, on this machine. The audio never leaves it: whisper.cpp
 * reads a file that lives for the length of one request.
 *
 * Text to speech is not here. The browser already speaks with the system's own
 * voices, which are just as local and need no round trip.
 */

const run = promisify(execFile);
const MODELS = join(ROOT, "models");
const BINARIES = ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli"];

export class VoiceError extends Error {}

function whisperBinary(): string | undefined {
  return process.env.AGENT_CONSOLE_WHISPER_BIN ?? BINARIES.find((p) => existsSync(p));
}

function whisperModel(): string | undefined {
  if (process.env.AGENT_CONSOLE_WHISPER_MODEL) return process.env.AGENT_CONSOLE_WHISPER_MODEL;
  try {
    const found = readdirSync(MODELS).filter((f) => f.startsWith("ggml-") && f.endsWith(".bin")).sort();
    return found.length ? join(MODELS, found[found.length - 1]) : undefined;
  } catch {
    return undefined;
  }
}

export function voiceStatus(): { available: boolean; reason?: string } {
  if (!whisperBinary()) return { available: false, reason: "whisper-cli não instalado (brew install whisper-cpp)" };
  if (!whisperModel()) return { available: false, reason: `nenhum modelo em ${MODELS}` };
  return { available: true };
}

/**
 * Words whisper would otherwise spell like Portuguese: the team's names and the
 * jargon of the job. The prompt biases spelling, it does not force it.
 */
async function vocabulary(): Promise<string> {
  const names = (await listAgents().catch(() => [])).map((a) => a.displayName ?? a.name);
  return ["Jira", "PR", "deploy", "Slack", "Grafana", ...names].join(", ");
}

export async function transcribe(audio: Buffer): Promise<string> {
  const bin = whisperBinary();
  const model = whisperModel();
  if (!bin || !model) throw new VoiceError(voiceStatus().reason ?? "voz indisponível");
  if (audio.length < 1000) throw new VoiceError("áudio vazio");

  const dir = await mkdtemp(join(tmpdir(), "agent-console-voz-"));
  try {
    const input = join(dir, "in.webm");
    const wav = join(dir, "in.wav");
    await writeFile(input, audio);
    // whisper.cpp reads 16 kHz mono WAV and nothing else.
    await run("ffmpeg", ["-loglevel", "error", "-y", "-i", input, "-ar", "16000", "-ac", "1", wav]);
    const { stdout } = await run(
      bin,
      ["-m", model, "-l", "pt", "-nt", "-np", "-fa", "--prompt", await vocabulary(), "-f", wav],
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
    );
    return stdout.replace(/\s+/g, " ").trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Same text for every agent, so it stays in the shared cache prefix. */
export const SPOKEN_BRIEFING =
  "## Conversa por voz\n" +
  "Mensagens que começam com 🎙 foram faladas, numa conversa em voz, e a resposta pode ser lida em voz alta. " +
  "Nelas, responda como numa conversa: curto (duas a cinco frases), em frases completas, sem tabela, sem bloco de código " +
  "e sem lista longa. Se a resposta pede algo longo, diga o essencial e avise que o detalhe está na tela. " +
  "A transcrição pode errar nomes e termos: se algo não fizer sentido, pergunte antes de agir.";
