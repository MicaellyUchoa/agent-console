import type { ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { Code } from "./Code";

/**
 * Agents answer in markdown, so the chat reads it.
 *
 * Raw HTML is deliberately not enabled: this text includes whatever a tool
 * read off disk, and the page it renders into holds a socket that can approve
 * permissions. Markdown-only keeps that from ever being a question.
 */
const COMPONENTS: Components = {
  // `node` is react-markdown's AST handle, not an attribute — keep it off the DOM.
  a: ({ children, node: _node, ...props }) => (
    <a
      {...props}
      target="_blank"
      rel="noopener noreferrer"
      // The bubble around this opens the drawer; following a link shouldn't.
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </a>
  ),
  // Long output shouldn't stretch the bubble; it scrolls inside it. Caught at
  // `pre`, not `code`, so inline `code` stays inline.
  pre: ({ children }) => {
    const fence = readFence(children);
    if (fence) return <Code code={fence.code} language={fence.language} />;
    return <pre className="md-pre">{children}</pre>;
  },
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  ),
};

/** A fenced block with a declared language; anything else keeps the plain `pre`. */
function readFence(children: ReactNode): { code: string; language: string } | undefined {
  const child = Array.isArray(children) ? children[0] : children;
  if (!child || typeof child !== "object" || !("props" in child)) return undefined;
  const props = (child as { props?: { className?: unknown; children?: unknown } }).props;
  if (!props || typeof props.children !== "string") return undefined;
  const match = /language-([\w+#.-]+)/.exec(typeof props.className === "string" ? props.className : "");
  if (!match) return undefined;
  return { code: props.children.replace(/\n$/, ""), language: match[1] };
}

export function Markdown({ children }: { children: string }) {
  return (
    <div className="md">
      {/* `breaks` because this is a chat: a newline someone typed is a newline. */}
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={COMPONENTS}>
        {children}
      </ReactMarkdown>
    </div>
  );
}
