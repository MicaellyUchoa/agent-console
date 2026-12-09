import { useState } from "react";
import { imageSrc } from "./images";
import { Markdown } from "./Markdown";
import type { ContentBlock, ImageSource } from "./types";

function toText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === "object" && block !== null && "text" in block
          ? String((block as { text: unknown }).text)
          : JSON.stringify(block),
      )
      .join("\n");
  }
  return JSON.stringify(content, null, 2);
}

export function summarize(input: Record<string, unknown>): string {
  for (const key of ["command", "file_path", "pattern", "path", "url", "description"]) {
    const value = input[key];
    if (typeof value === "string") return value.length > 90 ? `${value.slice(0, 90)}…` : value;
  }
  return "";
}

function ToolUse({ block }: { block: Extract<ContentBlock, { type: "tool_use" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="tool">
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <span className="tool-caret">{open ? "▾" : "▸"}</span>
        <span className="tool-name">{block.name}</span>
        <span className="tool-hint">{summarize(block.input)}</span>
      </button>
      {open && <pre className="tool-body">{JSON.stringify(block.input, null, 2)}</pre>}
    </div>
  );
}

function ToolResult({ block }: { block: Extract<ContentBlock, { type: "tool_result" }> }) {
  const [open, setOpen] = useState(false);
  const text = toText(block.content);
  const preview = text.split("\n")[0]?.slice(0, 90) ?? "";
  return (
    <div className={`tool result ${block.is_error ? "error" : ""}`}>
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <span className="tool-caret">{open ? "▾" : "▸"}</span>
        <span className="tool-name">{block.is_error ? "error" : "result"}</span>
        <span className="tool-hint">{preview}</span>
      </button>
      {open && <pre className="tool-body">{text}</pre>}
    </div>
  );
}

/** The raw content of a turn, rendered block by block. Drawer-only. */
export function Blocks({ blocks }: { blocks: ContentBlock[] }) {
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.type) {
          case "text":
            return <Markdown key={index}>{String(block.text)}</Markdown>;
          case "thinking":
            return (
              <p key={index} className="thinking">
                {String(block.thinking)}
              </p>
            );
          case "image": {
            const src = imageSrc((block as { source: ImageSource }).source);
            return src ? <img key={index} className="block-image" src={src} alt="" /> : null;
          }
          case "tool_use":
            return (
              <ToolUse key={index} block={block as Extract<ContentBlock, { type: "tool_use" }>} />
            );
          case "tool_result":
            return (
              <ToolResult
                key={index}
                block={block as Extract<ContentBlock, { type: "tool_result" }>}
              />
            );
          default:
            return null;
        }
      })}
    </>
  );
}
