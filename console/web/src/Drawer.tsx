import { useEffect, useMemo, useState } from "react";
import { Blocks, summarize } from "./Blocks";
import type { Turn } from "./turns";
import {
  readQuestions,
  type PermissionRequest,
  type Question,
  type RespondToPermission,
} from "./types";

/** The free-text choice the tool never sends: the UI always adds it. */
const OTHER = "__other__";

/**
 * A question the agent asked. Answers travel back as `updatedInput.answers`,
 * keyed by the question text exactly as it was asked — the model matches on it.
 */
function Questions({
  permission,
  questions,
  onRespond,
}: {
  permission: PermissionRequest;
  questions: Question[];
  onRespond: RespondToPermission;
}) {
  // Selected labels per question. `OTHER` is a sentinel; the text lives in `other`.
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [sent, setSent] = useState(false);

  const answers = useMemo(() => {
    const out: Record<string, string> = {};
    for (const q of questions) {
      const chosen = (picked[q.question] ?? [])
        .map((label) => (label === OTHER ? other[q.question]?.trim() ?? "" : label))
        .filter(Boolean);
      // Multi-select comes back comma-separated — the contract the tool expects.
      if (chosen.length > 0) out[q.question] = chosen.join(", ");
    }
    return out;
  }, [questions, picked, other]);

  const answered = questions.every((q) => answers[q.question]);

  const toggle = (q: Question, label: string) =>
    setPicked((prev) => {
      const current = prev[q.question] ?? [];
      if (!q.multiSelect) return { ...prev, [q.question]: [label] };
      return {
        ...prev,
        [q.question]: current.includes(label)
          ? current.filter((l) => l !== label)
          : [...current, label],
      };
    });

  const submit = () => {
    if (!answered || sent) return;
    setSent(true); // the request disappears on `permission_resolved`; don't double-send
    onRespond(permission.id, "allow", {
      updatedInput: { ...permission.input, answers },
    });
  };

  return (
    <div className="perm perm-ask">
      <div className="perm-head">
        <strong>Pergunta do agente</strong>
        <span className="muted">
          {questions.length > 1 ? `${questions.length} perguntas` : "aguardando sua resposta"}
        </span>
      </div>

      {questions.map((q) => {
        const chosen = picked[q.question] ?? [];
        return (
          <fieldset key={q.question} className="ask-q">
            <legend>
              {q.header && <span className="ask-chip">{q.header}</span>}
              {q.question}
            </legend>
            {q.multiSelect && <p className="muted ask-note">Pode escolher mais de uma.</p>}

            {[...q.options, { label: OTHER, description: undefined, preview: undefined }].map(
              (option) => {
                const isOther = option.label === OTHER;
                const on = chosen.includes(option.label);
                return (
                  <label key={option.label} className={`ask-opt${on ? " on" : ""}`}>
                    <input
                      type={q.multiSelect ? "checkbox" : "radio"}
                      name={q.question}
                      checked={on}
                      onChange={() => toggle(q, option.label)}
                    />
                    <span className="ask-opt-body">
                      <strong>{isOther ? "Outro" : option.label}</strong>
                      {option.description && <span className="ask-desc">{option.description}</span>}
                      {option.preview && <pre className="ask-preview">{option.preview}</pre>}
                      {isOther && on && (
                        <input
                          className="ask-other"
                          autoFocus
                          placeholder="Escreva sua resposta"
                          value={other[q.question] ?? ""}
                          onChange={(e) =>
                            setOther((prev) => ({ ...prev, [q.question]: e.target.value }))
                          }
                        />
                      )}
                    </span>
                  </label>
                );
              },
            )}
          </fieldset>
        );
      })}

      <div className="perm-actions">
        <button className="primary" disabled={!answered || sent} onClick={submit}>
          Responder
        </button>
        <button
          className="danger"
          disabled={sent}
          onClick={() => {
            setSent(true);
            // Declining a question isn't "you may not ask" — spell that out, or
            // the agent treats it as a blocked tool and stops asking altogether.
            onRespond(permission.id, "deny", {
              message:
                "The user chose not to answer these questions. Use your best judgement, state the assumption you made, and carry on.",
            });
          }}
        >
          Não responder
        </button>
      </div>
      {!answered && <p className="muted ask-note">Responda todas as perguntas para enviar.</p>}
    </div>
  );
}

function Permission({
  permission,
  onRespond,
}: {
  permission: PermissionRequest;
  onRespond: RespondToPermission;
}) {
  // A question is answered, not approved — it gets a form instead of allow/deny.
  const questions = readQuestions(permission);
  if (questions) {
    return <Questions permission={permission} questions={questions} onRespond={onRespond} />;
  }

  const hint = summarize(permission.input);
  return (
    <div className="perm">
      <div className="perm-head">
        <strong>{permission.toolName}</strong>
        <span className="muted">
          {permission.agent ? `${permission.agent} quer rodar` : "wants to run"}
        </span>
      </div>
      {hint && <p className="perm-hint">{hint}</p>}
      <pre className="perm-body">{JSON.stringify(permission.input, null, 2)}</pre>
      <div className="perm-actions">
        <button className="primary" onClick={() => onRespond(permission.id, "allow")}>
          Allow
        </button>
        <button className="danger" onClick={() => onRespond(permission.id, "deny")}>
          Deny
        </button>
      </div>
    </div>
  );
}

/**
 * Everything the chat deliberately hides: the full content of one reply, and
 * any permission the agent is blocked on. Permissions stay pinned at the top
 * whatever else the drawer is showing — they're the only thing here you must
 * answer.
 */
export function Drawer({
  turn,
  permissions,
  onRespond,
  onDelete,
  onClose,
}: {
  turn?: Turn;
  permissions: PermissionRequest[];
  onRespond: (id: string, behavior: "allow" | "deny") => void;
  onDelete?: (turn: Turn) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <aside className="drawer">
      <header className="drawer-head">
        <strong>{turn?.side === "out" ? "Your message" : "Activity"}</strong>
        <button className="icon" title="Close (Esc)" onClick={onClose}>
          ×
        </button>
      </header>

      <div className="drawer-body">
        {permissions.length > 0 && (
          <section className="perms">
            {permissions.map((permission) => (
              <Permission key={permission.id} permission={permission} onRespond={onRespond} />
            ))}
          </section>
        )}

        {turn?.side === "out" && (
          <>
            {turn.files.map((file, index) => (
              <details key={index} className="file" open={turn.files.length === 1}>
                <summary>
                  📄 {file.name} <span className="muted">· {file.text.length} caracteres</span>
                </summary>
                <pre className="file-body">{file.text}</pre>
              </details>
            ))}
            {turn.blocks.length > 0 ? (
              <Blocks blocks={turn.blocks.filter((b) => b.type !== "text")} />
            ) : null}
            {turn.text && <p className="text">{turn.text}</p>}
          </>
        )}
        {turn?.side === "in" && <Blocks blocks={turn.blocks} />}
        {turn?.meta && (
          <div className="turn meta">
            {[
              turn.meta.subtype,
              turn.meta.steps != null && `${turn.meta.steps} idas ao modelo`,
              turn.meta.seconds != null && `${turn.meta.seconds.toFixed(1)}s`,
              turn.meta.tokens != null && `${turn.meta.tokens.toLocaleString()} tokens`,
              turn.meta.cacheRead != null && `${turn.meta.cacheRead.toLocaleString()} do cache`,
              turn.meta.costUsd != null && `$${turn.meta.costUsd.toFixed(4)}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
        )}

        {!turn && permissions.length === 0 && (
          <p className="muted">Nothing here yet — the agent hasn't started this reply.</p>
        )}

        {/* Destructive, so it lives here rather than on every bubble: you get
            to see exactly what you are deleting before you can delete it. */}
        {turn && onDelete && turn.indices.length > 0 && (
          <div className="drawer-danger">
            <button className="danger" onClick={() => onDelete(turn)}>
              Apagar esta mensagem
            </button>
            <p className="muted">
              Some da conversa e libera o espaço em disco. O que o agente lembra não muda — o
              contexto dele é outro.
            </p>
          </div>
        )}
        {turn?.side === "in" && turn.blocks.length === 0 && permissions.length === 0 && (
          <p className="muted">Nothing here yet — the agent hasn't started this reply.</p>
        )}
      </div>
    </aside>
  );
}
