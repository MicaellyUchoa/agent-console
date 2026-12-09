import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

/**
 * Show the files an agent just edited, with comments anchored to line ranges.
 *
 * The comments live on screen, never in the file: they ride in the tool call,
 * which is part of the transcript, so the card survives a reload and comes back
 * with an archived conversation. Like `show_diff`, the tool only validates.
 */

const MAX_CODE = 40_000;
const MAX_FILES = 12;
const MAX_COMMENTS = 20;

export const CODE_TOOL_PREFIX = "mcp__code__";
export const CODE_TOOL = `${CODE_TOOL_PREFIX}show_files`;

const comment = z.object({
  from_line: z
    .number()
    .int()
    .positive()
    .describe("Primeira linha a que o comentário se refere, contando de 1 no início do trecho enviado"),
  to_line: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Última linha da faixa. Igual à primeira, ou ausente, para uma linha só."),
  kind: z
    .enum(["decisão", "risco", "atenção", "nota"])
    .describe(
      "decisão: uma escolha que podia ter sido outra, e por que foi essa. " +
        "risco: o que pode dar errado, e quando. " +
        "atenção: o que quem mexer aqui depois precisa saber. " +
        "nota: o resto.",
    ),
  text: z
    .string()
    .min(1)
    .max(600)
    .describe(
      "O comentário. Aparece só na tela, nunca dentro do arquivo — então escreva o " +
        "raciocínio, não o que o código já diz.",
    ),
});

const file = z.object({
  path: z.string().min(1).max(400).describe("Caminho do arquivo como ele existe em disco"),
  code: z
    .string()
    .min(1)
    .describe(
      "O conteúdo do arquivo, ou a região que interessa por inteiro e contínua. As linhas " +
        "são numeradas na tela a partir da primeira que você mandar, e é a essa numeração que " +
        "as faixas dos comentários se referem.",
    ),
  language: z
    .string()
    .max(20)
    .optional()
    .describe(
      "Linguagem para colorir: kotlin, kts, ts, tsx, python, java, sql, yaml, bash… " +
        "Se você não disser, ela é deduzida da extensão do caminho.",
    ),
  comments: z
    .array(comment)
    .max(MAX_COMMENTS)
    .optional()
    .describe(
      "Os comentários deste arquivo, cada um numa faixa de linhas: aponte a decisão, o risco " +
        "e o que exige atenção onde eles moram.",
    ),
  change: z
    .enum(["editado", "criado", "apagado", "renomeado"])
    .optional()
    .describe("O que aconteceu com o arquivo. O padrão é 'editado'."),
});

function refuse(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

const showFiles = tool(
  "show_files",
  "Abre na tela do console um explorador dos arquivos que você mexeu: uma aba por arquivo, o " +
    "código numerado e colorido pela linguagem, e os seus comentários ancorados em faixas de " +
    "linha — cada um com uma categoria (decisão, risco, atenção, nota) que a tela mostra em cor. " +
    "**Chame sempre que terminar de implementar, editar, criar ou refatorar qualquer arquivo** — " +
    "depois de aplicar as mudanças, antes de explicar o resultado. Os comentários aparecem apenas " +
    "na tela e nunca são escritos no arquivo. Aponte a linha, não o arquivo. Continue explicando " +
    "na sua resposta: a tela mostra o código, a resposta diz o que ele significa.",
  {
    summary: z
      .string()
      .min(1)
      .max(200)
      .describe("O que essa leva de mudanças faz, em uma linha. Ex: 'realce de sintaxe no chat'"),
    files: z.array(file).min(1).max(MAX_FILES).describe("Os arquivos que você tocou"),
  },
  async ({ summary, files }) => {
    const big = files.find((f) => f.code.length > MAX_CODE);
    if (big) {
      return refuse(
        `${big.path} tem ${big.code.length} caracteres (limite ${MAX_CODE}). ` +
          "Recorte para a região que interessa, contínua, e lembre que as faixas dos " +
          "comentários contam a partir da primeira linha que você mandar.",
      );
    }

    // The usual mistake is counting lines in the whole file instead of the excerpt sent.
    for (const f of files) {
      const total = f.code.split("\n").length;
      const outside = (f.comments ?? []).find((c) => c.from_line > total || (c.to_line ?? 0) > total);
      if (outside) {
        return refuse(
          `Em ${f.path} um comentário aponta para a linha ${outside.to_line ?? outside.from_line}, ` +
            `mas o trecho que você mandou tem ${total} linha(s). As faixas contam de 1 a partir ` +
            "da primeira linha enviada — não a numeração do arquivo em disco. Ajuste e chame de novo.",
        );
      }
    }

    const lines = files.reduce((total, f) => total + f.code.split("\n").length, 0);
    const notes = files.reduce((total, f) => total + (f.comments?.length ?? 0), 0);
    const bare = files.filter((f) => !f.comments?.length).map((f) => f.path);

    return {
      content: [
        {
          type: "text" as const,
          text:
            `Abri "${summary}" na tela: ${files.length} arquivo(s) em abas, ${lines} linha(s) ` +
            `numeradas e coloridas, ${notes} comentário(s) ancorados. O usuário está vendo ` +
            `${files.map((f) => f.path).join(", ")}.` +
            (bare.length ? ` Atenção: ${bare.join(", ")} ficou sem comentário nenhum.` : "") +
            " Agora explique na resposta o que isso muda para quem usa.",
        },
      ],
    };
  },
);

/** Goes in the system prompt: showing what you edited is a habit, not a request. */
export const CODE_BRIEFING = [
  "## Depois de mexer em código",
  "",
  "Sempre que você editar, criar ou refatorar arquivos, chame `mcp__code__show_files` logo depois",
  "de aplicar as mudanças e antes de explicar o resultado. Um arquivo por entrada, com a região",
  "que interessa por inteiro e contínua, a linguagem, e os comentários ancorados em faixas de",
  "linha — `from_line`/`to_line` contando de 1 a partir da primeira linha que você mandar.",
  "",
  "Cada comentário tem categoria: `decisão` para uma escolha que podia ter sido outra, `risco`",
  "para o que pode dar errado, `atenção` para o que quem mexer depois precisa saber, `nota` para o",
  "resto. Aponte a linha, não o arquivo. Esses comentários aparecem só na tela do console e nunca",
  "são escritos no arquivo, então é ali que vai o raciocínio — em vez de virar comentário no fonte.",
].join("\n");

/** Built per session, never shared — same reason as `diffServer`. */
export function codeServer() {
  return createSdkMcpServer({
    name: "code",
    version: "1.0.0",
    instructions:
      "Mostra na tela os arquivos editados, com realce de sintaxe e comentários por faixa de linha. " +
      "Chame depois de qualquer implementação.",
    tools: [showFiles],
    // A habit tool the model has to go looking for is one it doesn't use.
    alwaysLoad: true,
  });
}
