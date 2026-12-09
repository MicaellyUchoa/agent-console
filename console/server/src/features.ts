import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./paths.js";

/**
 * Every optional piece of the console, in one list you can switch from the
 * running instance.
 *
 * The catalog lives in the code; your choices live in `~/.agent-console/config.json`,
 * outside the repository, so a clone ships the defaults and each install keeps its
 * own. Every check reads the file (cached by mtime), so a switch takes effect on
 * the next request with no restart. What an agent is given is fixed when its
 * process starts, so tool switches reach new conversations only, and say so.
 */

export type FeatureId =
  | "quadro"
  | "kanban-detalhado"
  | "pedidos"
  | "nota-diaria"
  | "autonomos"
  | "fixar"
  | "assunto"
  | "busca-inteligente"
  | "pergunta-lateral"
  | "grupo"
  | "conhecimento"
  | "historico"
  | "ferramentas"
  | "codigo-editado"
  | "escrita-documento"
  | "voz"
  | "cota";

export type Feature = {
  id: FeatureId;
  group: string;
  name: string;
  description: string;
  /** "live" changes now; "new-sessions" reaches conversations opened after the switch. */
  applies: "live" | "new-sessions";
  requires?: FeatureId[];
  defaultOn: () => boolean;
};

const on = () => true;

export const FEATURES: Feature[] = [
  {
    id: "quadro",
    group: "Trabalho",
    name: "Quadro de tarefas",
    description:
      "A lista da semana em kanban. Os agentes leem, criam e reportam tarefas nele, e só você confirma o que terminou.",
    applies: "new-sessions",
    defaultOn: on,
  },
  {
    id: "kanban-detalhado",
    group: "Trabalho",
    name: "Kanban detalhado",
    description:
      "Colunas Spike (estudando) e Bloqueado no Quadro, e branches e links em cada cartão. Os agentes também movem cartões para essas colunas e anotam branch e PR; concluir continua sendo só com você.",
    applies: "new-sessions",
    requires: ["quadro"],
    defaultOn: on,
  },
  {
    id: "pedidos",
    group: "Trabalho",
    name: "Pedidos dos chats viram tarefa",
    description:
      "Quando um agente termina esperando algo de você, o pedido entra no Quadro com link para a conversa, e sai sozinho quando você responde. Usa o modelo mais barato a cada resposta.",
    applies: "live",
    requires: ["quadro"],
    defaultOn: on,
  },
  {
    id: "nota-diaria",
    group: "Trabalho",
    name: "Aviso de tarefa parada",
    description:
      "Uma vez por dia, o gestor de tarefas recebe na conversa dele a lista do que está parado há 3 dias ou mais.",
    applies: "live",
    requires: ["quadro"],
    defaultOn: on,
  },
  {
    id: "autonomos",
    group: "Trabalho",
    name: "Agentes autônomos",
    description:
      "Aba Autônomos: agentes que rodam sozinhos num horário, configurados em ~/.agent-console/autonomos.json. Cada um só usa sem perguntar as ferramentas da própria lista; o resto espera você.",
    applies: "live",
    defaultOn: on,
  },
  {
    id: "fixar",
    group: "Conversas",
    name: "Fixar conversas",
    description: "Um 📌 em cada conversa para mantê-la no topo da lista.",
    applies: "live",
    defaultOn: on,
  },
  {
    id: "assunto",
    group: "Conversas",
    name: "Assunto automático",
    description: "Dá um nome curto a cada conversa a partir da primeira mensagem, com o modelo mais barato.",
    applies: "live",
    defaultOn: on,
  },
  {
    id: "busca-inteligente",
    group: "Conversas",
    name: "Busca inteligente",
    description:
      "Acha uma conversa pelo que você lembra dela, não só pelas palavras. Mantém uma ficha de cada conversa, escrita pelo modelo mais barato.",
    applies: "live",
    defaultOn: on,
  },
  {
    id: "pergunta-lateral",
    group: "Conversas",
    name: "Pergunta lateral",
    description:
      "Selecione um trecho da conversa e pergunte ao mesmo agente sobre ele, num balão que some ao fechar e não entra no histórico. O agente só lê, não edita nada.",
    applies: "live",
    defaultOn: on,
  },
  {
    id: "grupo",
    group: "Agentes",
    name: "Conversas em grupo",
    description: "Chame outro personagem com @nome no meio da conversa; ele lê o que perdeu e responde em seguida.",
    applies: "live",
    defaultOn: on,
  },
  {
    id: "conhecimento",
    group: "Agentes",
    name: "Base de conhecimento",
    description: "Os agentes consultam um índice das suas skills, docs e repositórios antes de responder.",
    applies: "new-sessions",
    defaultOn: on,
  },
  {
    id: "historico",
    group: "Agentes",
    name: "Memória das conversas",
    description: "Os agentes podem buscar e ler conversas antigas quando precisam de contexto.",
    applies: "new-sessions",
    defaultOn: on,
  },
  {
    id: "ferramentas",
    group: "Agentes",
    name: "Painéis na conversa",
    description:
      "Os agentes mostram diffs, o progresso de procedimentos longos e páginas HTML direto na conversa.",
    applies: "new-sessions",
    defaultOn: on,
  },
  {
    id: "codigo-editado",
    group: "Agentes",
    name: "Código editado com comentários",
    description:
      "Depois de mexer em arquivos, o agente abre o código na conversa, com cor, linhas numeradas e comentários ao lado (decisão, risco, atenção). Os comentários ficam só na tela, nunca no arquivo.",
    applies: "new-sessions",
    defaultOn: on,
  },
  {
    id: "escrita-documento",
    group: "Agentes",
    name: "Documento para quem não coda",
    description:
      "Um agente que não edita código (deniedTools com Write e Edit) pode escrever só os arquivos das extensões em writableExtensions, como .md para handoff e especificação. O resto continua negado.",
    applies: "new-sessions",
    defaultOn: on,
  },
  {
    id: "voz",
    group: "Voz",
    name: "Voz",
    description:
      "🎙 para ditar, 🔊 para ouvir respostas e modo voz. A transcrição roda na sua máquina (whisper.cpp) e a leitura usa as vozes do sistema.",
    applies: "live",
    defaultOn: on,
  },
  {
    id: "cota",
    group: "Sistema",
    name: "Cota do plano",
    description: "Quanto da janela de 5 horas e da semana do seu plano já foi usado.",
    applies: "live",
    defaultOn: on,
  },
];

const CONFIG = join(ROOT, "config.json");

type ConfigFile = { features?: Partial<Record<FeatureId, boolean>> } & Record<string, unknown>;

let cache: { mtime: number; config: ConfigFile } | undefined;

function readConfig(): ConfigFile {
  try {
    const mtime = statSync(CONFIG).mtimeMs;
    if (cache?.mtime === mtime) return cache.config;
    cache = { mtime, config: JSON.parse(readFileSync(CONFIG, "utf8")) as ConfigFile };
    return cache.config;
  } catch {
    return {};
  }
}

function chosen(feature: Feature): boolean {
  return readConfig().features?.[feature.id] ?? feature.defaultOn();
}

/** Switched on, and so is everything it stands on. */
export function isOn(id: FeatureId): boolean {
  const feature = FEATURES.find((f) => f.id === id);
  if (!feature || !chosen(feature)) return false;
  return (feature.requires ?? []).every(isOn);
}

export type FeatureState = Omit<Feature, "defaultOn"> & {
  chosen: boolean;
  on: boolean;
  /** Why it is not running although chosen. */
  blocked?: string;
};

export function featureStates(): FeatureState[] {
  return FEATURES.map((feature) => {
    const { defaultOn: _default, ...rest } = feature;
    const names = (feature.requires ?? [])
      .filter((r) => !isOn(r))
      .map((r) => FEATURES.find((f) => f.id === r)!.name);
    return {
      ...rest,
      chosen: chosen(feature),
      on: isOn(feature.id),
      ...(names.length ? { blocked: `depende de: ${names.join(", ")}` } : {}),
    };
  });
}

export function setFeature(id: string, value: boolean): FeatureState[] {
  if (!FEATURES.some((f) => f.id === id)) throw new Error(`funcionalidade desconhecida: ${id}`);
  const config = readConfig();
  const next: ConfigFile = { ...config, features: { ...config.features, [id]: value } };
  writeFileSync(CONFIG, `${JSON.stringify(next, null, 2)}\n`);
  return featureStates();
}

/** Other console-wide settings kept in the same file (GitHub target, what was published). */
export function configValue<T>(key: string): T | undefined {
  return readConfig()[key] as T | undefined;
}

export function setConfigValue(key: string, value: unknown): void {
  writeFileSync(CONFIG, `${JSON.stringify({ ...readConfig(), [key]: value }, null, 2)}\n`);
}
