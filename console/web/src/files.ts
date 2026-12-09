import type { Attachment } from "./types";

/**
 * Text attachments are inlined into the prompt, so their size is context the
 * agent has to carry. 64 KB is roughly 16k tokens — a big log still fits, and
 * anything past it would crowd out the conversation itself.
 */
const MAX_BYTES = 64 * 1024;

/** Extensions browsers routinely report with an empty or misleading type. */
const TEXTISH = new Set([
  "txt", "md", "markdown", "log", "csv", "tsv", "json", "jsonl", "ndjson",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "properties",
  "sql", "sh", "bash", "zsh", "fish", "ps1", "bat",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte",
  "py", "rb", "go", "rs", "java", "kt", "kts", "scala", "c", "h", "cpp", "hpp",
  "cs", "php", "swift", "dart", "ex", "exs", "erl", "clj", "lua", "r", "pl",
  "html", "htm", "css", "scss", "less", "xml", "svg", "graphql", "gql",
  "diff", "patch", "gitignore", "dockerfile", "makefile", "gradle", "tf",
]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? name.toLowerCase() : name.slice(dot + 1).toLowerCase();
}

export function looksTextual(file: File): boolean {
  if (file.type.startsWith("image/")) return false;
  if (file.type.startsWith("text/")) return true;
  if (/^application\/(json|xml|x-yaml|yaml|javascript|sql|toml)$/.test(file.type)) return true;
  // An unknown type is common for source files; fall back to the extension,
  // and let the NUL check below catch anything binary that slips past.
  return TEXTISH.has(extensionOf(file.name));
}

function readAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("não consegui ler o arquivo"));
    reader.readAsText(file);
  });
}

export async function toTextAttachment(file: File): Promise<Attachment> {
  const name = file.name || "arquivo.txt";

  if (file.size > MAX_BYTES) {
    throw new Error(
      `${name}: ${(file.size / 1024).toFixed(0)} KB é grande demais para anexar ` +
        `(limite ${MAX_BYTES / 1024} KB). Manda o caminho do arquivo que o agente lê direto.`,
    );
  }

  const text = await readAsText(file);
  // A NUL byte means this was never text, whatever the extension said.
  if (text.includes("\u0000")) throw new Error(`${name} não parece um arquivo de texto`);
  if (!text.trim()) throw new Error(`${name} está vazio`);

  return { kind: "text", id: crypto.randomUUID(), name, text, bytes: file.size };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
}

/** Every file off a paste, a drop or the picker — images and text alike. */
export function allFiles(list: FileList | DataTransferItemList | null): File[] {
  if (!list) return [];
  const files: File[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const file = entry instanceof File ? entry : (entry as DataTransferItem).getAsFile();
    if (file) files.push(file);
  }
  return files;
}
