import { useEffect, useState } from "react";

/**
 * Voice in the console: the mic goes to the server (whisper.cpp, local), the
 * reply comes back out of the browser's own speech synthesis, which on a Mac
 * uses the system voices. Neither leaves the machine.
 */

export async function voiceAvailable(): Promise<{ available: boolean; reason?: string }> {
  try {
    return await fetch("/api/voice").then((r) => r.json());
  } catch {
    return { available: false, reason: "servidor fora" };
  }
}

export async function transcribe(audio: Blob): Promise<string> {
  const response = await fetch("/api/transcribe", {
    method: "POST",
    headers: { "Content-Type": audio.type || "audio/webm" },
    body: audio,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `transcrição falhou (${response.status})`);
  return body.text ?? "";
}

/**
 * What a reply sounds like read aloud. Code and tables are for the eyes: read
 * character by character they are noise, so they are announced, not spoken.
 */
export function speakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " (trecho de código na tela) ")
    .replace(/^\|.*\|$/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/[*_>#~]/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\n{2,}/g, ".\n")
    .trim();
}

/** Novelty voices: fine for a joke, tiring as the voice of a colleague. */
const SKIP = /grandma|grandpa|bells|bubbles|jester|organ|whisper|zarvox|bahh|boing|cellos|wobble|superstar|trinoids|albert|bad news|good news/i;

/**
 * Only voices that run on this Mac. Chrome also lists "Google português do
 * Brasil", which sends the text to Google to be spoken: that one is never picked.
 */
function ptVoices(): SpeechSynthesisVoice[] {
  const local = speechSynthesis.getVoices().filter((v) => v.localService && !SKIP.test(v.name));
  const br = local.filter((v) => v.lang.replace("_", "-").toLowerCase() === "pt-br");
  return br.length ? br : local.filter((v) => v.lang.toLowerCase().startsWith("pt"));
}

// The list arrives asynchronously; asking once early means it's there by the first reply.
if (typeof speechSynthesis !== "undefined") speechSynthesis.getVoices();

/** `voice:` from each persona's frontmatter, fed in by whoever loads the agents. */
const chosen = new Map<string, string>();
export function registerVoices(agents: { name: string; voice?: string }[]): void {
  chosen.clear();
  for (const a of agents) if (a.voice) chosen.set(a.name, a.voice);
}

function hashOf(agent: string | undefined): number {
  let hash = 0;
  for (const ch of agent ?? "") hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return hash;
}

/**
 * The persona's own `voice:` when it names a local one; otherwise a stable
 * pick over the voices this Mac has, so the same character always sounds the same.
 */
export function voiceFor(agent: string | undefined): SpeechSynthesisVoice | undefined {
  const voices = ptVoices().sort((a, b) => a.name.localeCompare(b.name));
  if (voices.length === 0) return undefined;
  const wanted = agent ? chosen.get(agent)?.toLowerCase() : undefined;
  const named = wanted && voices.find((v) => v.name.toLowerCase().startsWith(wanted));
  return named || voices[hashOf(agent) % voices.length];
}

/** Two characters on the same voice still differ: the pitch moves with the name. */
function pitchFor(agent: string | undefined): number {
  return 0.9 + ((hashOf(agent) >>> 8) % 5) * 0.05;
}

/** `queue` waits for whatever is being said; otherwise it cuts it off. */
export function speak(text: string, agent?: string, queue = false): void {
  if (!queue) stopSpeaking();
  const said = speakable(text);
  if (!said) return;
  const utterance = new SpeechSynthesisUtterance(said);
  const voice = voiceFor(agent);
  // No local Portuguese voice: stay silent rather than let the browser fall back to a remote one.
  if (!voice) return;
  utterance.voice = voice;
  utterance.lang = voice?.lang ?? "pt-BR";
  utterance.rate = 1.08;
  utterance.pitch = pitchFor(agent);
  speechSynthesis.speak(utterance);
}

export function stopSpeaking(): void {
  if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
}

/**
 * "Modo voz": replies are read aloud as they finish. Kept per browser, shared by the composer and the conversation.
 */
const KEY = "agent-console.voice-mode";
const listeners = new Set<(on: boolean) => void>();

function readMode(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function setVoiceMode(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch {
    /* private window: the toggle still works for this page */
  }
  if (!on) stopSpeaking();
  listeners.forEach((l) => l(on));
}

export function useVoiceMode(): boolean {
  const [on, setOn] = useState(readMode);
  useEffect(() => {
    listeners.add(setOn);
    return () => void listeners.delete(setOn);
  }, []);
  return on;
}
