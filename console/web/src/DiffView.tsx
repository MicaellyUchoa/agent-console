import { useEffect, useState } from "react";
import { collapse, diffLines, type Row } from "./diff";

/** What the agent sent in the `show_diff` call. */
export type DiffPayload = {
  title: string;
  leftLabel: string;
  rightLabel: string;
  left: string;
  right: string;
  language?: string;
};

/**
 * Read a `show_diff` tool call, if that is what this block is.
 *
 * Tolerant on purpose: a diff that fails to render because one label was
 * missing is worse than one that renders with a placeholder.
 */
export function readDiff(input: Record<string, unknown>): DiffPayload | undefined {
  const { title, left, right, left_label, right_label, language } = input;
  if (typeof left !== "string" || typeof right !== "string") return undefined;
  return {
    title: typeof title === "string" && title.trim() ? title : "Comparação",
    leftLabel: typeof left_label === "string" && left_label.trim() ? left_label : "esquerda",
    rightLabel: typeof right_label === "string" && right_label.trim() ? right_label : "direita",
    left,
    right,
    language: typeof language === "string" ? language : undefined,
  };
}

function Side({ no, text, kind }: { no?: number; text?: string; kind: Row["kind"] }) {
  return (
    <>
      <span className="diff-no">{no ?? ""}</span>
      <span className={`diff-cell ${kind}`}>{text ?? ""}</span>
    </>
  );
}

/**
 * The comparison itself: two columns, aligned line by line, with untouched
 * stretches folded away so the differences are what you actually see.
 */
export function DiffView({ diff, onClose }: { diff: DiffPayload; onClose: () => void }) {
  const [full, setFull] = useState(false);
  const result = diffLines(diff.left, diff.right);
  const rows = full ? result.rows : collapse(result.rows);
  const hiddenTotal = result.rows.length - rows.filter((r) => !("count" in r)).length;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="diff-modal" onClick={(e) => e.stopPropagation()}>
        <header className="diff-head">
          <div>
            <strong>{diff.title}</strong>
            <span className="muted">
              {result.identical
                ? " · os dois lados são idênticos"
                : ` · ${result.changed} alterada(s), ${result.added} só à direita, ${result.removed} só à esquerda`}
            </span>
          </div>
          <div className="diff-actions">
            {hiddenTotal > 0 && (
              <button onClick={() => setFull((v) => !v)}>
                {full ? "Ocultar iguais" : `Mostrar tudo (+${hiddenTotal})`}
              </button>
            )}
            <button className="icon" title="Fechar (Esc)" onClick={onClose}>
              ×
            </button>
          </div>
        </header>

        <div className="diff-cols">
          <span className="diff-label">{diff.leftLabel}</span>
          <span className="diff-label">{diff.rightLabel}</span>
        </div>

        <div className="diff-body">
          {rows.map((row, index) =>
            "count" in row ? (
              <div key={index} className="diff-gap">
                ⋯ {row.count} linha{row.count > 1 ? "s" : ""} igual
                {row.count > 1 ? "is" : ""}
              </div>
            ) : (
              <div key={index} className="diff-row">
                <Side no={row.leftNo} text={row.left} kind={row.kind === "added" ? "same" : row.kind} />
                <Side no={row.rightNo} text={row.right} kind={row.kind === "removed" ? "same" : row.kind} />
              </div>
            ),
          )}
        </div>
      </div>
    </div>
  );
}

/** The card in the conversation that opens the comparison. */
export function DiffCard({ diff, onOpen }: { diff: DiffPayload; onOpen: () => void }) {
  const result = diffLines(diff.left, diff.right);
  return (
    <button className="diff-card" onClick={onOpen}>
      <span className="diff-card-title">⇄ {diff.title}</span>
      <span className="diff-card-meta muted">
        {diff.leftLabel} × {diff.rightLabel} ·{" "}
        {result.identical
          ? "idênticos"
          : `${result.changed + result.added + result.removed} diferença(s)`}
        {" · ver lado a lado"}
      </span>
    </button>
  );
}
