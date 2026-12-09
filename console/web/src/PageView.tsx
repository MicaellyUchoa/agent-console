import { useEffect, useState } from "react";

/** Tool names the page server exposes, as the agent and the UI see them. */
export const PAGE_TOOL = "mcp__page__show_page";

/** What the agent sent in the `show_page` call. */
export type PagePayload = {
  title: string;
  path: string;
  note?: string;
};

/**
 * Read a `show_page` tool call, if that is what this block is.
 *
 * The HTML itself is not here and never was — only the path. The server holds a
 * snapshot of the file taken when the call was made, and the frame below asks
 * for it by that path.
 */
export function readPage(input: Record<string, unknown>): PagePayload | undefined {
  const { title, path, note } = input;
  if (typeof path !== "string" || !path.trim()) return undefined;
  return {
    title: typeof title === "string" && title.trim() ? title : "Página",
    path,
    note: typeof note === "string" && note.trim() ? note : undefined,
  };
}

const basename = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

const srcFor = (path: string, nonce: number) =>
  `/api/page?path=${encodeURIComponent(path)}${nonce ? `&r=${nonce}` : ""}`;

/**
 * The page itself, filling the window.
 *
 * `sandbox="allow-scripts"` without `allow-same-origin` is the whole security
 * story on this side: these workspaces need their own scripts to work, and the
 * pair of flags together would hand a generated page the console's origin — an
 * origin whose API starts agents on this machine. Scripts yes; same origin
 * never. The server's CSP closes the other half by forbidding connections.
 */
export function PageView({ page, onClose }: { page: PagePayload; onClose: () => void }) {
  /** Bumped to refetch: the agent may have regenerated the file since. */
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="page-modal" onClick={(e) => e.stopPropagation()}>
        {/* Deliberately not a header: the page has its own title, breadcrumb and
            chips, and repeating them here cost ~90px of chrome that said what
            the page already said — two titles, two rows, one screen. What stays
            is the note (the console knows it, the page doesn't) and three
            controls the page cannot offer. */}
        <div className="page-bar">
          {page.note && (
            <span className="page-note" title={page.note}>
              {page.note}
            </span>
          )}
          <span className="page-controls">
            <button
              className="icon"
              title="Recarregar — pega a versão do arquivo em disco, se for mais nova"
              onClick={() => setNonce((n) => n + 1)}
            >
              ⟳
            </button>
            <a
              className="icon"
              title={`Abrir em aba — ${basename(page.path)}`}
              href={srcFor(page.path, nonce)}
              target="_blank"
              rel="noreferrer"
            >
              ↗
            </a>
            <button className="icon" title="Fechar (Esc)" onClick={onClose}>
              ×
            </button>
          </span>
        </div>

        <iframe
          key={nonce}
          className="page-frame"
          title={page.title}
          src={srcFor(page.path, nonce)}
          sandbox="allow-scripts"
        />
      </div>
    </div>
  );
}

/** The card in the conversation that opens the page. */
export function PageCard({ page, onOpen }: { page: PagePayload; onOpen: () => void }) {
  return (
    <button className="page-card" onClick={onOpen}>
      <span className="page-card-title">▣ {page.title}</span>
      <span className="page-card-meta muted">
        {basename(page.path)}
        {page.note ? ` · ${page.note}` : ""}
        {" · abrir aqui"}
      </span>
    </button>
  );
}
