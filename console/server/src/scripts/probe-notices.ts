/**
 * Prova a feature de tarefa parada, ponta a ponta.
 *
 *   AGENT_CONSOLE_HOME=/tmp/prova AGENT_CONSOLE_NOTICE_HOUR=0 \
 *     npx tsx src/scripts/probe-notices.ts
 *
 * Aponte o HOME para uma pasta descartável: ele escreve quadro e conversa. O
 * que é coberto, numa base falsa:
 * o relógio `moved_at`, o que conta como movimento, o carregamento entre
 * quadros, a nota na conversa (viva e arquivada), o webhook e o "uma vez ao dia".
 */
import { createServer } from "node:http";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  boardNote,
  currentBoard,
  reorder,
  reportTask,
  stalledTasks,
  startTask,
  writeBoard,
} from "../board.js";
import { getAgent } from "../agents.js";
import { openDb, recordSession } from "../db.js";
import { noticeStalled } from "../notices.js";
import { ROOT } from "../paths.js";
import { SessionRegistry } from "../session.js";
import { ensureStore, readTranscript } from "../store.js";

const ok = (label: string, pass: boolean, detail = "") =>
  console.log(`${pass ? "OK    " : "FALHOU"} ${label}${detail ? ` — ${detail}` : ""}`);

const back = (days: number) => new Date(Date.now() - days * 86400000).toISOString();

async function main() {
  await ensureStore();
  const db = openDb();

  // --- um quadro com tarefas de idades e estados diferentes ---------------
  writeBoard("Quadro de teste", [
    { title: "Na fila há 10 dias" },
    { title: "Travada em andamento" },
    { title: "Reportada há 4 dias" },
    { title: "Começada agora" },
  ]);
  const board = currentBoard()!;
  const byTitle = (t: string) => board.tasks.find((x) => x.title === t)!.id;

  // Envelhecer à mão o que o tempo levaria dias para fazer. `start_task` e
  // `report_task` estampam `moved_at`, então o envelhecimento vem depois deles.
  const age = db.prepare("UPDATE board_tasks SET moved_at = ? WHERE id = ?");
  age.run(back(10), byTitle("Na fila há 10 dias"));

  // Duas tardes de trabalho de verdade nela, para o `pauseActive` ter o que
  // bancar quando a próxima começar — é o cronômetro que a torna "tomada".
  startTask(byTitle("Travada em andamento"), "kratos");
  db.prepare("UPDATE board_tasks SET started_at = ? WHERE id = ?").run(
    back(2),
    byTitle("Travada em andamento"),
  );
  age.run(back(6), byTitle("Travada em andamento"));

  reportTask(byTitle("Reportada há 4 dias"), "snake");
  age.run(back(4), byTitle("Reportada há 4 dias"));

  startTask(byTitle("Começada agora"), "mario");

  let stalled = stalledTasks(3);

  // A regra que este bloco existe para provar: fila intocada não é atraso.
  ok(
    "tarefa NA FILA há 10 dias, sem cronômetro, NÃO é avisada",
    !stalled.some((t) => t.title === "Na fila há 10 dias"),
    stalled.map((t) => `${t.title} (${t.kind}, ${t.days}d)`).join(" · ") || "nenhuma",
  );
  ok("avisa a que espera o ok", stalled.some((t) => t.title === "Reportada há 4 dias"));
  ok("não avisa a começada agora", !stalled.some((t) => t.title === "Começada agora"));
  ok(
    "avisa a que foi começada e largada (voltou pra fila COM tempo)",
    stalled.find((t) => t.title === "Travada em andamento")?.kind === "começada e largada",
    stalled.find((t) => t.title === "Travada em andamento")?.kind ?? "não avisada",
  );
  ok("só essas duas", stalled.length === 2, `${stalled.length}`);
  ok(
    "ordena da mais velha para a mais nova",
    stalled[0].days >= stalled[1].days,
    stalled.map((s) => `${s.days}d`).join(" ≥ "),
  );

  // E a ativa agora, com o cronômetro correndo, é o terceiro tipo.
  startTask(byTitle("Travada em andamento"), "kratos");
  age.run(back(6), byTitle("Travada em andamento"));
  ok(
    "pausar NÃO zera o relógio da pausada",
    stalledTasks(3).some((t) => t.title === "Começada agora") === false,
    "(a pausada aqui é 'Começada agora', sem tempo bancado)",
  );
  ok(
    "a ativa há 6 dias é 'travada em andamento'",
    stalledTasks(3).find((t) => t.title === "Travada em andamento")?.kind === "travada em andamento",
    stalledTasks(3).map((t) => `${t.title}: ${t.kind}`).join(" · "),
  );

  // --- reordenar não é movimento ------------------------------------------
  const antesDeReordenar = stalledTasks(3).length;
  reorder([byTitle("Começada agora"), byTitle("Travada em andamento")]);
  ok(
    "reordenar NÃO zera o relógio",
    stalledTasks(3).length === antesDeReordenar,
    `${antesDeReordenar} → ${stalledTasks(3).length}`,
  );

  // --- iniciar é movimento ------------------------------------------------
  // Numa que ainda não estava ativa: `start_task` sobre uma tarefa já ativa não
  // estampa nada de propósito — nada se moveu, só o dono mudou.
  startTask(byTitle("Na fila há 10 dias"), "mario");
  ok(
    "iniciar zera o relógio da que foi iniciada",
    !stalledTasks(3).some((t) => t.title === "Na fila há 10 dias"),
    stalledTasks(3).map((t) => `${t.title} (${t.kind})`).join(" · "),
  );
  ok(
    "e a que foi pausada por ela continua sendo avisada",
    stalledTasks(3).find((t) => t.title === "Travada em andamento")?.kind === "começada e largada",
    stalledTasks(3).find((t) => t.title === "Travada em andamento")?.kind ?? "não avisada",
  );

  // --- o briefing marca ---------------------------------------------------
  const note = boardNote() ?? "";
  ok(
    "boardNote marca PARADA na que espera o ok",
    note.includes("PARADA há 4 dia(s)"),
    note.split("\n").find((l) => l.includes("PARADA")) ?? note.split("\n")[1],
  );
  ok(
    "e NÃO marca a que está na fila há 10 dias",
    !/Na fila há 10 dias.*PARADA/.test(note),
    note.split("\n").find((l) => l.includes("Na fila")) ?? "(não listada)",
  );

  // --- carregar para um quadro novo preserva a idade ----------------------
  writeBoard(
    "Quadro seguinte",
    [{ title: "Reportada há 4 dias" }, { title: "Tarefa nova de hoje" }],
    true,
  );
  // A carregada volta como `todo` (write_board grava tudo na fila), então ela
  // deixa de ser avisada — mas a idade dela atravessou, que é o que se prova aqui.
  const carregada = currentBoard()!.tasks.find((t) => t.title === "Reportada há 4 dias")!;
  const idade = Math.floor((Date.now() - Date.parse(carregada.movedAt)) / 86400000);
  ok(
    "tarefa carregada mantém a idade real",
    idade === 4,
    `${idade} dia(s) de idade depois de carregada`,
  );

  // Algo avisável no quadro novo, para a nota ter conteúdo: a política agora
  // exige `active` ou `reported`, e `write_board` põe tudo na fila.
  reportTask(currentBoard()!.tasks[0].id, "trevor");
  age.run(back(5), currentBoard()!.tasks[0].id);

  // --- a nota, com webhook de mentira ------------------------------------
  const received: string[] = [];
  const hook = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push(body);
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => hook.listen(4788, r));
  process.env.AGENT_CONSOLE_NOTIFY_WEBHOOK = "http://127.0.0.1:4788/hook";

  // Uma conversa arquivada do gus para a nota ter destino.
  const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  recordSession({ id: sessionId, agent: "gus", createdAt: new Date().toISOString() });

  await rm(join(ROOT, "notices.json"), { force: true });
  const registry = new SessionRegistry();

  const first = await noticeStalled(registry);
  ok("manda a nota", first.sent && first.tasks === 1, JSON.stringify(first));

  // O transcript da conversa do gus tem de conter o marcador.
  await new Promise((r) => setTimeout(r, 200)); // a escrita passa pela fila do store
  const transcript = (await readTranscript(sessionId)) as Record<string, unknown>[];
  const found = transcript.find((m) => m.subtype === "stalled");
  ok(
    "nota gravada no transcript do gus",
    Boolean(found),
    found ? `${(found.tasks as unknown[]).length} tarefa(s) no marcador` : "não achei",
  );

  ok("webhook recebeu", received.length === 1, received[0]?.slice(0, 90));

  const second = await noticeStalled(registry);
  ok("não repete no mesmo dia", !second.sent && second.reason === "já foi hoje", JSON.stringify(second));

  const stamps = JSON.parse(await readFile(join(ROOT, "notices.json"), "utf8"));
  ok("gravou o selo do dia", typeof stamps.stalled === "string", JSON.stringify(stamps));

  // --- e agora o ramo da sessão viva ------------------------------------
  // O que protege contra o defeito que motivou o desenho: escrever numa conversa
  // que o servidor tem em memória sem avisá-lo deixa memória e disco brigando.
  const agent = await getAgent("gus");
  if (!agent) {
    ok("agente gus existe", false, "sem ~/.claude/agents/gus.md — pulei o ramo vivo");
    hook.close();
    return;
  }

  writeBoard("Quadro vivo", [{ title: "Esquecida há dias" }], true);
  const forgotten = currentBoard()!.tasks[0].id;
  // Reportada: um dos três estados que contam. Um item de fila intocado não
  // seria avisado, e o ramo vivo não teria o que entregar.
  reportTask(forgotten, "kratos");
  age.run(back(7), forgotten);

  const session = registry.create({ agent, cwd: process.cwd() });
  recordSession({ id: session.id, agent: "gus", createdAt: new Date().toISOString() });
  const before = session.tail().total;

  const events: string[] = [];
  session.on("event", (e: { type: string; message?: { subtype?: string } }) => {
    if (e.type === "message" && e.message?.subtype) events.push(e.message.subtype);
  });

  await rm(join(ROOT, "notices.json"), { force: true });
  const live = await noticeStalled(registry);
  ok("entrega na sessão viva", live.sent && live.to.live === true, JSON.stringify(live.to));
  ok("memória cresceu", session.tail().total === before + 1, `${before} → ${session.tail().total}`);
  ok("transmitiu no socket", events.includes("stalled"), events.join(",") || "nenhum evento");

  await new Promise((r) => setTimeout(r, 250));
  const disk = (await readTranscript(session.id)) as Record<string, unknown>[];
  ok(
    "memória e disco concordam",
    session.tail().total === disk.length && disk.some((m) => m.subtype === "stalled"),
    `memória ${session.tail().total} · disco ${disk.length}`,
  );

  hook.close();
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error("ERRO:", error);
    process.exit(1);
  },
);
