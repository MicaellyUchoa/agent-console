/**
 * Janela móvel de 30 dias: apaga a mensagem que passou de 30 dias, em toda
 * conversa — inclusive nas que ainda estão abertas.
 *
 * O corte é por mensagem, não por conversa. Uma thread aberta em junho e
 * respondida ontem continua aberta, sem o rabo de junho: o arquivo para de
 * crescer mesmo no trabalho que nunca acaba, e o que sobra é sempre os últimos
 * 30 dias. Quando a conversa inteira passou do corte, ela sai completa em vez de
 * virar casca vazia na barra lateral.
 *
 * Uma conversa não mora num lugar só, e apagar de um deles deixa um rastro pior
 * que a conversa inteira: o transcript sai e a busca continua achando o texto
 * dele, ou o banco esquece a sessão e a pasta segue ocupando disco. São quatro
 * bases, tratadas como uma: a pasta `sessions/<id>/`, as tabelas
 * `sessions`/`messages`/`blocks`, o índice `blocks_fts` e as imagens em
 * `uploads/` que a mensagem apagada citava.
 *
 * O que não é conversa fica: conhecimento, quadro de tarefas, avatares e os
 * snapshots de página.
 *
 * **Isto apara a cópia do console, não a memória do agente.** O contexto que o
 * agente retoma vem da sessão do SDK, que mora em `~/.claude` e não é tocada
 * aqui — a mesma fronteira que o botão de apagar mensagem da UI já respeita.
 *
 * ## Por que ele fala com o servidor
 *
 * Todo índice que o console distribui é uma posição no arquivo, e uma sessão
 * viva responde reconexão pela memória, não pelo disco. Aparar o arquivo por
 * fora deixaria a memória do servidor com mensagens que já não existem, e o
 * próximo delete vindo da UI cairia na linha errada. Então: servidor no ar, a
 * remoção vai pela API dele (`DELETE /api/history/:id/messages`), que é o
 * caminho que chama `forget()` antes de escrever. Servidor fora, não há memória
 * para dessincronizar e a remoção é feita aqui mesmo. O modo escolhido sai no
 * log, porque é o que explica um resultado estranho depois.
 *
 * Apagar exige `--apply`; sem ele o script só conta o que faria.
 *
 *   npx tsx src/scripts/prune.ts                    # dry-run
 *   npx tsx src/scripts/prune.ts --apply
 *   npx tsx src/scripts/prune.ts --days=60 --apply
 *   npx tsx src/scripts/prune.ts --apply --vacuum   # devolve o espaço ao disco
 *   npx tsx src/scripts/prune.ts --apply --quiet    # calado quando nada vence
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { openDb } from "../db.js";
import { SESSIONS } from "../paths.js";
import { removeMessages, removeStored } from "../store.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const QUIET = args.includes("--quiet");
const VACUUM = args.includes("--vacuum");

const flag = (name: string) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);

const DAYS = Number(flag("--days") ?? 30);
if (!Number.isFinite(DAYS) || DAYS < 1) {
  console.error("prune: --days precisa ser um número de dias >= 1");
  process.exit(2);
}

/** Mesma porta que o servidor usa por padrão — é assim que ele é encontrado. */
const PORT = Number(flag("--port") ?? process.env.PORT ?? 4317);
const API = `http://127.0.0.1:${PORT}`;

const STAMP = new Date().toISOString().slice(0, 19).replace("T", " ");
const lines: string[] = [];
/**
 * Acumulado e só impresso no fim: com `--quiet`, uma rodada sem nada vencido não
 * deve deixar entrada nenhuma no log — é o que mantém o arquivo com uma linha
 * por vez que algo aconteceu, e não vinte e quatro por dia.
 */
const log = (text: string) => lines.push(`[${STAMP}] ${text}`);
const flush = () => {
  if (lines.length > 0) console.log(lines.join("\n"));
  lines.length = 0;
};
const fail = (text: string) => {
  flush();
  console.error(`[${STAMP}] ERRO: ${text}`);
};

const CUTOFF = Date.now() - DAYS * 86_400_000;

/**
 * Um instante gravado por aqui, em milissegundos.
 *
 * As duas formas que o console grava não são a mesma coisa: `messages.at` vem de
 * `toISOString()` e traz o fuso, e `saved_at` vem do `datetime('now')` do SQLite,
 * que grava `2026-08-17 13:00:00` — UTC, mas sem dizer. `new Date` nessa segunda
 * forma assume horário local e numa máquina em -03 envelheceria a conversa em
 * três horas, então ela é normalizada antes de virar número.
 */
function when(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value.trim())
    ? `${value.trim().replace(" ", "T")}Z`
    : value;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}

const newest = (...values: (number | undefined)[]): number | undefined => {
  const known = values.filter((v): v is number => v !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
};

const sessionDir = (id: string) => join(SESSIONS, id);

async function touchedAt(path: string): Promise<number | undefined> {
  return stat(path)
    .then((s) => s.mtimeMs)
    .catch(() => undefined);
}

async function dirBytes(path: string): Promise<number> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      total += await dirBytes(full);
      continue;
    }
    total += await stat(full)
      .then((s) => s.size)
      .catch(() => 0);
  }
  return total;
}

const human = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(bytes > 0 ? 1 : 0, Math.round(bytes / 1024))} KB`;

/** Quantas linhas o transcript tem, ou undefined quando não há arquivo. */
async function transcriptLines(id: string): Promise<number | undefined> {
  const raw = await readFile(join(sessionDir(id), "transcript.jsonl"), "utf8").catch(() => undefined);
  if (raw === undefined) return undefined;
  return raw.split("\n").filter((line) => line.trim()).length;
}

/**
 * As conversas que o servidor tem em memória agora, ou undefined se ele não
 * responde. Undefined e conjunto vazio são coisas diferentes: um diz "não sei",
 * o outro diz "nenhuma".
 */
async function liveSessions(): Promise<Set<string> | undefined> {
  try {
    const health = await fetch(`${API}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!health.ok) return undefined;
    const response = await fetch(`${API}/api/sessions`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return undefined;
    const list = (await response.json()) as { id?: string }[];
    return new Set(list.map((s) => s.id).filter((id): id is string => typeof id === "string"));
  } catch {
    return undefined;
  }
}

type Plan = {
  id: string;
  agent?: string;
  /** Posições, no arquivo, das mensagens que passaram do corte. */
  doomed: number[];
  total: number;
  /** A conversa inteira venceu — sai completa em vez de virar casca. */
  whole: boolean;
  live: boolean;
  /** Quantos dias tem a mensagem mais nova entre as condenadas. */
  oldestKeptDays?: number;
  bytes: number;
};

const db = openDb();

async function plan(live: Set<string> | undefined): Promise<{ plans: Plan[]; skipped: number }> {
  const sessions = db
    .prepare(
      `SELECT id, agent, created_at, saved_at FROM sessions ORDER BY COALESCE(saved_at, created_at)`,
    )
    .all() as { id: string; agent: string | null; created_at: string | null; saved_at: string | null }[];

  const plans: Plan[] = [];
  let skipped = 0;
  const seen = new Set<string>();

  const messagesOf = db.prepare(`SELECT id, at FROM messages WHERE session_id = ? ORDER BY id`);

  for (const session of sessions) {
    seen.add(session.id);
    const isLive = live?.has(session.id) ?? false;
    const rows = messagesOf.all(session.id) as { id: number; at: string | null }[];
    const fileLines = await transcriptLines(session.id);

    // A guarda que impede o pior erro possível aqui. Apagar é por posição, e a
    // posição só vale se a linha N do arquivo for a N-ésima linha do banco. O
    // banco é espelho, adicionado depois dos primeiros transcripts, então essa
    // correspondência pode não existir numa conversa antiga — e aparar por
    // índice nela apagaria mensagem errada, calado. Divergiu, não se toca.
    if (fileLines !== undefined && fileLines !== rows.length) {
      skipped += 1;
      log(
        `pulada   : ${session.id.slice(0, 8)} — ${fileLines} linha(s) no arquivo e ${rows.length} no ` +
          "banco; posição não corresponde, reimporte antes de aparar",
      );
      continue;
    }

    const doomed: number[] = [];
    let newestDoomed: number | undefined;
    rows.forEach((row, index) => {
      const at = when(row.at);
      // Mensagem sem data não se apaga: é defeito para olhar, não lixo.
      if (at === undefined || at >= CUTOFF) return;
      doomed.push(index);
      newestDoomed = newest(newestDoomed, at);
    });

    if (rows.length === 0) {
      // Sem mensagem nenhuma: só a casca. Ela sai se os arquivos também
      // envelheceram — e nunca enquanto a sessão estiver viva, porque uma
      // conversa recém-aberta é exatamente isto antes do primeiro turno.
      const age = newest(
        when(session.saved_at),
        when(session.created_at),
        await touchedAt(join(sessionDir(session.id), "transcript.jsonl")),
        await touchedAt(join(sessionDir(session.id), "meta.json")),
      );
      if (!isLive && age !== undefined && age < CUTOFF) {
        plans.push({
          id: session.id,
          agent: session.agent ?? undefined,
          doomed: [],
          total: 0,
          whole: true,
          live: false,
          bytes: await dirBytes(sessionDir(session.id)),
        });
      }
      continue;
    }

    if (doomed.length === 0) continue;

    // A conversa toda venceu. Numa sessão viva ela é só aparada até o osso: o
    // servidor ainda a tem em memória, e arrancá-la por baixo dele deixaria um
    // objeto de sessão sem lastro em disco, que volta a gravar no próximo turno.
    // Vazia e velha, a rodada seguinte com o servidor parado a recolhe.
    const whole = doomed.length === rows.length && !isLive;

    plans.push({
      id: session.id,
      agent: session.agent ?? undefined,
      doomed,
      total: rows.length,
      whole,
      live: isLive,
      oldestKeptDays:
        newestDoomed === undefined ? undefined : Math.floor((Date.now() - newestDoomed) / 86_400_000),
      bytes: whole ? await dirBytes(sessionDir(session.id)) : 0,
    });
  }

  // Pasta sem linha no banco: o outro jeito de uma conversa ficar meio apagada.
  // Não há como datar linha por linha o que o banco não viu, então ela é tratada
  // no todo — pelos arquivos, que é a única data que existe.
  for (const id of await readdir(SESSIONS).catch(() => [] as string[])) {
    if (seen.has(id)) continue;
    const age = newest(
      await touchedAt(join(sessionDir(id), "transcript.jsonl")),
      await touchedAt(join(sessionDir(id), "meta.json")),
    );
    if (age === undefined || age >= CUTOFF) continue;
    plans.push({
      id,
      agent: "(órfã — só arquivos)",
      doomed: [],
      total: 0,
      whole: true,
      live: live?.has(id) ?? false,
      bytes: await dirBytes(sessionDir(id)),
    });
  }

  return { plans, skipped };
}

/** Apara pela API do servidor, que chama `forget()` antes de escrever. */
async function trimViaApi(id: string, indices: number[]): Promise<number> {
  const response = await fetch(`${API}/api/history/${id}/messages`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ indices }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`API respondeu ${response.status} ao aparar ${id.slice(0, 8)}`);
  const result = (await response.json()) as { freed?: number };
  return typeof result.freed === "number" ? result.freed : 0;
}

async function main(): Promise<number> {
  const live = await liveSessions();
  const { plans, skipped } = await plan(live);

  if (plans.length === 0) {
    if (!QUIET) {
      log(
        `nada a apagar — janela de ${DAYS} dia(s), nenhuma mensagem antes de ` +
          `${new Date(CUTOFF).toISOString().slice(0, 10)}` +
          (skipped > 0 ? ` · ${skipped} conversa(s) pulada(s)` : ""),
      );
    }
    flush();
    return skipped > 0 ? 1 : 0;
  }

  log(
    `janela   : ${DAYS} dias (mensagem antes de ${new Date(CUTOFF).toISOString().slice(0, 10)}) · ` +
      `servidor ${live === undefined ? "fora — apagando localmente" : `no ar (${live.size} viva[s]) — apagando pela API`}` +
      (APPLY ? "" : " · DRY-RUN, nada será apagado"),
  );

  let trimmed = 0;
  let dropped = 0;
  let bytes = 0;
  let failures = 0;

  for (const p of plans) {
    const head = p.id.slice(0, 8);
    const verb = p.whole ? (APPLY ? "apagada " : "apagaria") : APPLY ? "aparada " : "apararia";
    const label = p.whole
      ? [head, p.agent ?? "?", `conversa inteira`, `${p.total} msg`, human(p.bytes)].join(" · ")
      : [
          head,
          p.agent ?? "?",
          `${p.doomed.length} de ${p.total} msg`,
          `mais nova com ${p.oldestKeptDays}d`,
          p.live ? "viva" : "parada",
        ].join(" · ");

    if (!APPLY) {
      log(`${verb} : ${label}`);
      if (p.whole) dropped += 1;
      else trimmed += p.doomed.length;
      bytes += p.bytes;
      continue;
    }

    try {
      if (p.whole) {
        // Pela API também quando o servidor está no ar: ele não tem esta em
        // memória (`whole` exige não-viva), mas é ele quem serve o arquivo.
        await removeStored(p.id);
        const left = db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE id = ?`).get(p.id) as {
          n: number;
        };
        const dirLeft = await stat(sessionDir(p.id)).then(
          () => true,
          () => false,
        );
        if (left.n > 0 || dirLeft) {
          throw new Error(`${head} não saiu inteira — ${left.n} linha(s), pasta ${dirLeft ? "presente" : "ok"}`);
        }
        dropped += 1;
        bytes += p.bytes;
      } else {
        // Uma chamada só, com todos os índices. Duas chamadas seriam pior que
        // lentas: `removeMessages` recebe posições no arquivo de agora, e a
        // primeira reescrita deslocaria todas as posições da segunda.
        const freed =
          live === undefined
            ? (await removeMessages(p.id, p.doomed)).freed
            : await trimViaApi(p.id, p.doomed);

        // `removeMessages` é best-effort por dentro: a escrita no banco passa
        // por um guard que loga e engole o erro, porque numa conversa em
        // andamento o transcript é que manda. Aqui é o contrário, então a conta
        // é refeita — e as duas bases têm de continuar batendo entre si.
        const rest = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = ?`).get(p.id) as {
          n: number;
        };
        const restLines = await transcriptLines(p.id);
        const expected = p.total - p.doomed.length;
        if (rest.n !== expected || (restLines !== undefined && restLines !== expected)) {
          throw new Error(
            `${head} ficou torta — esperado ${expected}, banco ${rest.n}, arquivo ${restLines ?? "sem arquivo"}`,
          );
        }
        trimmed += p.doomed.length;
        bytes += freed;
      }
      log(`${verb} : ${label}`);
    } catch (error) {
      failures += 1;
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  if (APPLY && (trimmed > 0 || dropped > 0)) {
    // Manutenção best-effort: o trabalho já está feito e nenhuma destas
    // conseguindo rodar muda o que foi apagado. O VACUUM pede lock exclusivo,
    // então com o servidor no ar ele costuma falhar — daí ser opcional.
    try {
      db.exec(`INSERT INTO blocks_fts(blocks_fts) VALUES('optimize')`);
    } catch (error) {
      log(`fts      : optimize não rodou (${error instanceof Error ? error.message : error})`);
    }
    try {
      db.exec(`PRAGMA wal_checkpoint(TRUNCATE)`);
    } catch {
      /* o WAL encolhe no próximo checkpoint do servidor */
    }
    if (VACUUM) {
      try {
        db.exec("VACUUM");
        log("vacuum   : espaço devolvido ao disco");
      } catch (error) {
        log(
          `vacuum   : não rodou (${error instanceof Error ? error.message : error}) — ` +
            "pare o servidor e rode de novo se quiser o arquivo menor",
        );
      }
    }
  }

  log(
    `${APPLY ? "concluído" : "dry-run  "}: ${trimmed} mensagem(ns) aparada(s), ` +
      `${dropped} conversa(s) inteira(s), ${human(bytes)}` +
      (skipped > 0 ? ` · ${skipped} pulada(s)` : "") +
      (failures > 0 ? ` · ${failures} falha(s)` : ""),
  );
  flush();
  return failures > 0 || skipped > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    fail(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
