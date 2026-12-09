import { highlight, languageLabel, languageOfPath, normalizeLanguage } from "./highlight";

/** A code block with colour and the language name on top. No known language, no colour. */
export function Code({
  code,
  language,
  path,
  label = true,
}: {
  code: string;
  /** What was written (`kotlin`, `ts`, `yml`); wins over the guess from `path`. */
  language?: string;
  path?: string;
  label?: boolean;
}) {
  const id = normalizeLanguage(language) || (path ? languageOfPath(path) : "");
  const html = highlight(code, id);
  const name = languageLabel(id);

  return (
    <div className="code">
      {label && name && <span className="code-lang">{name}</span>}
      <pre className="code-pre">
        {html ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code className="hljs">{code}</code>
        )}
      </pre>
    </div>
  );
}
