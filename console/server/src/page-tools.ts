import { createHash } from "node:crypto";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { PAGES } from "./paths.js";

/**
 * Open an HTML the agent produced, inside the console.
 *
 * Two deliberate departures from how `diff` works, both of which matter.
 *
 * **The HTML does not travel in the tool call.** A generated HTML workspace
 * is a whole interactive page; putting it in the transcript would re-send it to
 * the model on every following turn, and the reply that generated it would be
 * the most expensive thing in the conversation forever. Only the path travels.
 *
 * **The file is snapshotted, not linked.** This is the same decision the store
 * already makes for pasted images: copy once, keep the reference. A page opened
 * from a live path breaks the moment the agent regenerates or deletes the file,
 * and a conversation reopened next week would show nothing. The snapshot is
 * keyed by the path's hash, so showing the same path again replaces it — you
 * always get the newest render of that file, and never a dead card.
 *
 * The hash is also what keeps the serving route from being an arbitrary file
 * reader: the request carries a path, but the server only ever uses it to
 * compute a key. Nothing outside `PAGES` is reachable, so there is no traversal
 * to defend against.
 */

/** A generous workspace is a couple of MB; past this something is wrong. */
export const MAX_PAGE_BYTES = 12 * 1024 * 1024;

export const PAGE_TOOL_PREFIX = "mcp__page__";
export const PAGE_TOOL = `${PAGE_TOOL_PREFIX}show_page`;

/**
 * A path's snapshot, as a bare filename and as a full path.
 *
 * The route needs the name and not the path: `res.sendFile` inspects every
 * segment for dotfiles and refuses them, and `ROOT` is `~/.agent-console` — so
 * serving the absolute path 404s while serving the name under a root works.
 */
export function snapshotName(path: string): string {
  return `${createHash("sha256").update(path).digest("hex")}.html`;
}

export function snapshotFor(path: string): string {
  return join(PAGES, snapshotName(path));
}

const showPage = tool(
  "show_page",
  "Abre um HTML que você gerou dentro da própria conversa, sem o usuário precisar sair para o " +
    "browser. Use sempre que produzir um arquivo `.html` para ele ver — um workspace " +
    "interativo, um relatório, uma tabela grande. Passe o caminho absoluto do arquivo que " +
    "você acabou de escrever. Uma cópia é guardada na hora, então pode regerar o arquivo depois: " +
    "chame de novo e o card passa a mostrar a versão nova. Continue explicando o conteúdo na sua " +
    "resposta — a página é o detalhe, o texto é a conclusão.",
  {
    title: z.string().min(1).max(120).describe("O que a página mostra, em poucas palavras"),
    path: z.string().min(3).describe("Caminho absoluto do arquivo .html"),
    note: z
      .string()
      .max(160)
      .optional()
      .describe("Uma linha sobre o que olhar primeiro, se ajudar"),
  },
  async ({ path }) => {
    const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

    if (!isAbsolute(path)) return fail(`"${path}" não é caminho absoluto. Passe o caminho completo.`);
    if (!path.toLowerCase().endsWith(".html")) {
      return fail(`"${path}" não é .html. Esta ferramenta abre página, não arquivo qualquer.`);
    }

    let bytes: number;
    try {
      const info = await stat(path);
      if (!info.isFile()) return fail(`"${path}" não é um arquivo.`);
      bytes = info.size;
    } catch {
      return fail(`Não achei "${path}". Grave o arquivo antes de mandar mostrar.`);
    }

    if (bytes > MAX_PAGE_BYTES) {
      return fail(
        `"${path}" tem ${(bytes / 1024 / 1024).toFixed(1)} MB, acima do limite de 12 MB. ` +
          "Uma página desse tamanho travaria a aba.",
      );
    }

    try {
      await mkdir(PAGES, { recursive: true });
      await copyFile(path, snapshotFor(path));
    } catch (error) {
      return fail(`Não consegui guardar a cópia: ${error instanceof Error ? error.message : error}`);
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `Na tela, como card na conversa (${Math.round(bytes / 1024)} KB). O usuário abre ali mesmo.`,
        },
      ],
    };
  },
);

/**
 * Built per session, never shared.
 *
 * These used to be one module-level instance handed to every `query()`. An
 * instance binds to the session that takes it first, and every session after
 * that got the server listed as connected while it served **no tools at all** —
 * silently, with no error anywhere. The first conversation of each server
 * process worked and the rest lost the board, the history, the knowledge and
 * the rest of it. A factory means one instance per session, which is the only
 * lifetime that was ever correct.
 */
export function pageServer() {
  return createSdkMcpServer({
    name: "page",
    version: "1.0.0",
    instructions:
      "Abre HTML gerado por você dentro do console, como card na conversa. Use sempre que escrever " +
      "um .html para o usuário ver, em vez de só informar o caminho.",
    alwaysLoad: true,
    tools: [showPage],
  });
}
