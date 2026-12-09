/**
 * Prova a virada de semana: o que sai de vista, o que atravessa, o que fica no
 * banco — e os dois ramos, o que arquiva e o que só renomeia.
 *
 *   AGENT_CONSOLE_HOME=/tmp/prova npx tsx src/scripts/probe-week.ts
 *
 * Aponte o HOME para uma pasta descartável: ele escreve quadro e tarefas.
 */
import {
  addTasks,
  confirmTask,
  currentBoard,
  dropTask,
  pastBoards,
  reportTask,
  stalledTasks,
  startTask,
  writeBoard,
} from "../board.js";
import { openDb } from "../db.js";

const ok = (l: string, p: boolean, d = "") =>
  console.log(`${p ? "OK    " : "FALHOU"} ${l}${d ? ` — ${d}` : ""}`);
const db = openDb();

async function main() {
  writeBoard(
    "Semana passada",
    [
      { title: "Feita e confirmada" },
      { title: "Descartada" },
      { title: "Não foi feita" },
      { title: "Reportada, sem ok" },
      { title: "Em andamento" },
    ],
    true,
  );
  const b = currentBoard()!;
  const id = (t: string) => b.tasks.find((x) => x.title === t)!.id;

  startTask(id("Feita e confirmada"), "cj");
  confirmTask(id("Feita e confirmada"));
  dropTask(id("Descartada"));
  reportTask(id("Reportada, sem ok"), "kratos");
  startTask(id("Em andamento"), "mario");

  // Envelhecer o quadro para a semana passada, e uma tarefa para provar que
  // "parada há N dias" não é zerado pela virada. A semana é a coluna `week`, que
  // é a autoridade — mexer só no `created_at` não viraria nada, e é justamente
  // essa a diferença entre o desenho novo e o primeiro.
  const lastWeek = new Date(Date.now() - 8 * 86400000).toISOString();
  db.prepare("UPDATE boards SET created_at = ?, week = ? WHERE id = ?").run(
    lastWeek,
    lastWeek.slice(0, 10),
    b.id,
  );
  db.prepare("UPDATE board_tasks SET moved_at = ? WHERE id = ?").run(lastWeek, id("Não foi feita"));

  const antes = { id: b.id, n: b.tasks.length, name: b.name };
  console.log(`antes: "${antes.name}" com ${antes.n} tarefas`);

  const depois = currentBoard()!; // primeira leitura na semana nova: vira aqui
  ok(
    "abriu quadro novo da semana",
    depois.id !== antes.id && /^Semana de \d\d\/\d\d/.test(depois.name),
    `"${depois.name}"`,
  );
  const titulos = depois.tasks.map((t) => t.title);
  ok("concluída saiu de vista", !titulos.includes("Feita e confirmada"), titulos.join(" · "));
  ok("descartada saiu de vista", !titulos.includes("Descartada"));
  ok("não feita atravessou", titulos.includes("Não foi feita"));
  ok("reportada sem ok atravessou", titulos.includes("Reportada, sem ok"));
  ok("em andamento atravessou", titulos.includes("Em andamento"));
  ok(
    "id preservado (é a MESMA tarefa)",
    depois.tasks.find((t) => t.title === "Não foi feita")!.id === id("Não foi feita"),
  );
  ok(
    "cronômetro preservado",
    depois.tasks.find((t) => t.title === "Em andamento")!.startedAt !== undefined,
  );
  ok(
    "ranks renumerados 1..n",
    depois.tasks.map((t) => t.rank).join(",") === "1,2,3",
    depois.tasks.map((t) => t.rank).join(","),
  );
  ok(
    "'parada há dias' sobreviveu",
    stalledTasks(3).some((t) => t.title === "Não foi feita"),
    `${stalledTasks(3).length} parada(s)`,
  );

  const total = db.prepare("select count(*) n from board_tasks").get() as { n: number };
  ok("NADA apagado do banco", total.n === 5, `${total.n} linhas de 5`);

  const fechado = pastBoards(5).find((h) => h.name === "Semana passada");
  ok(
    "semana passada no histórico",
    Boolean(fechado),
    fechado ? `${fechado.tasks.length} tarefa(s) com tempos` : "não achei",
  );
  ok(
    "histórico tem só o que ficou pronto",
    fechado?.tasks
      .map((t) => t.title)
      .sort()
      .join(",") === "Descartada,Feita e confirmada",
    fechado?.tasks.map((t) => t.title).join(" · "),
  );

  ok("não vira duas vezes na mesma semana", currentBoard()!.id === depois.id);
  addTasks([{ title: "Tarefa nova desta semana" }]);
  ok("a lista nova aceita tarefas", currentBoard()!.tasks.length === 4);
}

async function nadaConcluido() {
  console.log("\n--- segundo ramo: semana em que NADA foi concluído ---");
  writeBoard("Semana toda pendente", [{ title: "Só essa" }, { title: "E essa" }], true);
  const b = currentBoard()!;
  const quadrosAntes = (db.prepare("select count(*) n from boards").get() as { n: number }).n;
  db.prepare("UPDATE boards SET week = ? WHERE id = ?").run("2020-01-06", b.id);

  const depois = currentBoard()!;
  const quadrosDepois = (db.prepare("select count(*) n from boards").get() as { n: number }).n;
  ok("NÃO criou casca vazia no histórico", quadrosDepois === quadrosAntes, `${quadrosAntes} → ${quadrosDepois} quadros`);
  ok("é o mesmo quadro, renomeado", depois.id === b.id && /^Semana de/.test(depois.name), `"${b.name}" → "${depois.name}"`);
  ok("as duas tarefas continuam lá", depois.tasks.length === 2);
  ok("não vira de novo", currentBoard()!.name === depois.name);
  const vazios = (db.prepare("select count(*) n from boards b where not exists (select 1 from board_tasks t where t.board_id = b.id)").get() as { n: number }).n;
  ok("nenhum quadro vazio no banco", vazios === 0, `${vazios} vazio(s)`);
}

main().then(() => nadaConcluido()).then(
  () => process.exit(0),
  (e) => {
    console.error("ERRO:", e);
    process.exit(1);
  },
);
