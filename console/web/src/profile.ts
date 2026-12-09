import { useEffect, useState } from "react";
import type { SessionSummary } from "./types";

/** Who uses the console, sharing on GitHub and character creation: the calls behind Ajustes and the wizard. */

export type Profile = {
  nome?: string;
  profissao?: string;
  time?: string;
  nivelTecnico?: "nao-tecnico" | "tecnico" | "dev";
  ferramentas?: string;
  horario?: string;
  respostas?: "objetivas" | "completas";
  tom?: string;
  idioma?: string;
  nunca?: string;
  outros?: string;
  artefatos?: "nuvem" | "local";
  pastaConhecimento?: string;
  pastaSaida?: string;
  ocultos?: string[];
  onboarded?: boolean;
};

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const response = await fetch(path, {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : undefined;
  if (!response.ok) throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
  return body as T;
}

let current: Profile | undefined;
const listeners = new Set<(p: Profile) => void>();
const publish = (p: Profile) => {
  current = p;
  listeners.forEach((l) => l(p));
};

export async function loadProfile(): Promise<void> {
  try {
    publish(await call<Profile>("/api/profile"));
  } catch {
    /* server restarting */
  }
}

export async function saveProfile(patch: Partial<Profile>): Promise<Profile> {
  const next = await call<Profile>("/api/profile", { method: "PUT", body: patch });
  publish(next);
  return next;
}

export function useProfile(): Profile | undefined {
  const [profile, setProfile] = useState(current);
  useEffect(() => {
    listeners.add(setProfile);
    if (!current) void loadProfile();
    return () => void listeners.delete(setProfile);
  }, []);
  return profile;
}

export type Similar = { name: string; displayName: string; source: "seu" | "repositório"; motivo: string };

export const suggestAgents = (subject: string) =>
  call<{ name: string; motivo: string }[]>("/api/agents/suggest", { method: "POST", body: { subject } });
export const findSimilar = (description: string) =>
  call<Similar[]>("/api/agents/similar", { method: "POST", body: { description } });
export const addSpecialty = (name: string, specialty: string) =>
  call<unknown>(`/api/agents/${encodeURIComponent(name)}/specialty`, { method: "POST", body: { specialty } });
export const installCharacter = (name: string) => call<unknown>("/api/agents/install", { method: "POST", body: { name } });
export const createCharacter = (description: string) =>
  call<SessionSummary>("/api/agents/create", { method: "POST", body: { description } });

export type ShareItem = {
  kind: "personagem" | "funcionalidade";
  id: string;
  name: string;
  state: "publicado" | "mudou" | "novo";
  ask: boolean;
};
export type ShareState = {
  target?: { repo: string; branch: string };
  code: { head?: string; publishedHead?: string; dirty: boolean };
  items: ShareItem[];
};
export type ShareRequest = { codigo?: boolean; personagens?: string[]; textos?: Record<string, string> };
export type Preview = {
  target: { repo: string; branch: string };
  files: string[];
  findings: { file: string; problem: string; blocks: boolean }[];
  blocked: boolean;
  uncommitted: boolean;
  characters: { name: string; original: string; public: string }[];
};

export const fetchShare = () => call<ShareState>("/api/share");
export const setShareTarget = (repo: string, branch: string) =>
  call<{ repo: string; branch: string }>("/api/share/target", { method: "PUT", body: { repo, branch } });
export const declineShare = (kind: string, id: string) =>
  call<unknown>("/api/share/decline", { method: "POST", body: { kind, id } });
export const previewShare = (request: ShareRequest) => call<Preview>("/api/share/preview", { method: "POST", body: request });
export const publishShare = (request: ShareRequest) =>
  call<{ commit: string; url: string }>("/api/share/publish", { method: "POST", body: request });
