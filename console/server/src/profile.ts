import { readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ROOT } from "./paths.js";

/**
 * Who uses this console and how they like to be answered.
 *
 * Everything is optional: the first-run wizard lets each question be skipped
 * and answered later in Ajustes. It lives in `~/.agent-console/perfil.json`,
 * outside the repository, so publishing the console never carries anyone's
 * answers along.
 */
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
  /** Characters left out of the picker. Still reachable with @, so old conversations keep working. */
  ocultos?: string[];
  /** The wizard was finished or postponed; it does not open again by itself. */
  onboarded?: boolean;
};

const FILE = join(ROOT, "perfil.json");

let cache: { mtime: number; profile: Profile } | undefined;

export function readProfile(): Profile {
  try {
    const mtime = statSync(FILE).mtimeMs;
    if (cache?.mtime === mtime) return cache.profile;
    cache = { mtime, profile: JSON.parse(readFileSync(FILE, "utf8")) as Profile };
    return cache.profile;
  } catch {
    return {};
  }
}

const TEXT_FIELDS = [
  "nome",
  "profissao",
  "time",
  "ferramentas",
  "horario",
  "tom",
  "idioma",
  "nunca",
  "outros",
  "pastaConhecimento",
  "pastaSaida",
] as const;

const CHOICES = {
  nivelTecnico: ["nao-tecnico", "tecnico", "dev"],
  respostas: ["objetivas", "completas"],
  artefatos: ["nuvem", "local"],
} as const;

function expandHome(path: string): string {
  return resolve(path.replace(/^~(?=\/|$)/, homedir()));
}

/** Merges a patch; an empty string or null clears the answer. */
export function saveProfile(patch: Record<string, unknown>): Profile {
  const next: Record<string, unknown> = { ...readProfile() };
  for (const key of TEXT_FIELDS) {
    if (!(key in patch)) continue;
    const value = typeof patch[key] === "string" ? (patch[key] as string).trim() : "";
    if (!value) delete next[key];
    else next[key] = key.startsWith("pasta") ? expandHome(value) : value;
  }
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if ((allowed as readonly string[]).includes(value as string)) next[key] = value;
    else delete next[key];
  }
  if (Array.isArray(patch.ocultos)) next.ocultos = patch.ocultos.filter((n) => typeof n === "string");
  if (typeof patch.onboarded === "boolean") next.onboarded = patch.onboarded;
  writeFileSync(FILE, `${JSON.stringify(next, null, 2)}\n`);
  return readProfile();
}

const NIVEL: Record<NonNullable<Profile["nivelTecnico"]>, string> = {
  "nao-tecnico": "não é da área técnica: explique sem jargão e sem mostrar código a menos que peça",
  tecnico: "entende de tecnologia, mas não programa no dia a dia",
  dev: "programa: pode falar em termos técnicos e mostrar código",
};

/**
 * The profile as a few lines at the top of every agent's prompt.
 *
 * Same text for every agent, so it sits before the persona and stays inside
 * the shared cache prefix. Only answered questions appear: a blank line saying
 * "unknown" would read as an instruction.
 */
export function profileBriefing(): string {
  const p = readProfile();
  const lines: string[] = [];
  if (p.nome) lines.push(`- Nome: ${p.nome}. Chame pelo nome.`);
  if (p.profissao) lines.push(`- Profissão: ${p.profissao}`);
  if (p.time) lines.push(`- Time e contexto: ${p.time}`);
  if (p.nivelTecnico) lines.push(`- Nível técnico: ${NIVEL[p.nivelTecnico]}`);
  if (p.ferramentas) lines.push(`- Ferramentas que usa: ${p.ferramentas}`);
  if (p.horario) lines.push(`- Horário de trabalho: ${p.horario}`);
  if (p.respostas === "objetivas") lines.push("- Respostas: objetivas, em tópicos curtos; aprofunde só se pedir.");
  if (p.respostas === "completas") lines.push("- Respostas: completas, com contexto e o porquê de cada ponto.");
  if (p.tom) lines.push(`- Tom: ${p.tom}`);
  if (p.idioma) lines.push(`- Idioma das respostas: ${p.idioma}`);
  if (p.nunca) lines.push(`- Nunca: ${p.nunca}`);
  if (p.outros) lines.push(`- Também: ${p.outros}`);

  const files: string[] = [];
  if (p.artefatos === "nuvem")
    files.push(
      "- Páginas, relatórios e apresentações: prefira publicar como artefato no claude.ai. Se essa ferramenta não estiver disponível, diga isso e salve um HTML local.",
    );
  if (p.artefatos === "local")
    files.push("- Páginas, relatórios e apresentações: salve como arquivo HTML local, nunca publique na nuvem sem pedir.");
  if (p.pastaSaida)
    files.push(
      `- Arquivos que você gerar (relatórios, HTML, planilhas, rascunhos) vão em \`${p.pastaSaida}\`, numa subpasta por assunto. Nunca em /tmp, que o sistema apaga.`,
    );
  if (p.pastaConhecimento)
    files.push(`- Material de referência da pessoa fica em \`${p.pastaConhecimento}\`; consulte antes de perguntar.`);

  if (!lines.length && !files.length) return "";
  return [
    "## Quem você atende",
    ...lines,
    ...(files.length ? ["", "## Onde ficam os arquivos", ...files] : []),
  ].join("\n");
}
