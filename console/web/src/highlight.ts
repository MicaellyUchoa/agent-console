/**
 * Syntax colour for code in the chat and in the files an agent shows.
 *
 * `highlight.js/lib/core` with languages registered by hand instead of the
 * whole package (~1 MB). `hljs.highlight()` escapes the source before wrapping
 * it in spans, so its output is safe for `dangerouslySetInnerHTML` even though
 * `Markdown.tsx` refuses raw HTML.
 */
import hljs from "highlight.js/lib/core";

import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import dart from "highlight.js/lib/languages/dart";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import groovy from "highlight.js/lib/languages/groovy";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import lua from "highlight.js/lib/languages/lua";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scala from "highlight.js/lib/languages/scala";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

/** hljs id, grammar, and the label shown above the block. */
const LANGUAGES: Array<[string, unknown, string]> = [
  ["bash", bash, "Shell"],
  ["c", c, "C"],
  ["cpp", cpp, "C++"],
  ["csharp", csharp, "C#"],
  ["css", css, "CSS"],
  ["dart", dart, "Dart"],
  ["diff", diff, "Diff"],
  ["dockerfile", dockerfile, "Dockerfile"],
  ["go", go, "Go"],
  ["groovy", groovy, "Groovy"],
  ["ini", ini, "INI"],
  ["java", java, "Java"],
  ["javascript", javascript, "JavaScript"],
  ["json", json, "JSON"],
  ["kotlin", kotlin, "Kotlin"],
  ["lua", lua, "Lua"],
  ["makefile", makefile, "Makefile"],
  ["markdown", markdown, "Markdown"],
  ["php", php, "PHP"],
  ["python", python, "Python"],
  ["ruby", ruby, "Ruby"],
  ["rust", rust, "Rust"],
  ["scala", scala, "Scala"],
  ["scss", scss, "SCSS"],
  ["sql", sql, "SQL"],
  ["swift", swift, "Swift"],
  ["typescript", typescript, "TypeScript"],
  ["xml", xml, "XML"],
  ["yaml", yaml, "YAML"],
];

const LABELS = new Map<string, string>();
for (const [id, grammar, label] of LANGUAGES) {
  hljs.registerLanguage(id, grammar as Parameters<typeof hljs.registerLanguage>[1]);
  LABELS.set(id, label);
}

/** What people write in a fence or a `language` field, to an hljs id. */
const ALIASES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  node: "javascript",
  py: "python",
  py3: "python",
  rb: "ruby",
  rs: "rust",
  kt: "kotlin",
  kts: "kotlin",
  gradle: "groovy",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  console: "bash",
  yml: "yaml",
  toml: "ini",
  conf: "ini",
  properties: "ini",
  html: "xml",
  htm: "xml",
  svg: "xml",
  vue: "xml",
  md: "markdown",
  patch: "diff",
  psql: "sql",
  mysql: "sql",
  plsql: "sql",
  "c++": "cpp",
  cc: "cpp",
  h: "c",
  hpp: "cpp",
  cs: "csharp",
  golang: "go",
};

const BY_EXTENSION: Record<string, string> = {
  kt: "kotlin",
  kts: "kotlin",
  java: "java",
  gradle: "groovy",
  groovy: "groovy",
  scala: "scala",
  sbt: "scala",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  pyi: "python",
  rb: "ruby",
  rake: "ruby",
  go: "go",
  rs: "rust",
  php: "php",
  swift: "swift",
  dart: "dart",
  cs: "csharp",
  c: "c",
  h: "c",
  cpp: "cpp",
  cxx: "cpp",
  cc: "cpp",
  hpp: "cpp",
  lua: "lua",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  json: "json",
  jsonl: "json",
  webmanifest: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  env: "ini",
  properties: "ini",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  vue: "xml",
  css: "css",
  scss: "scss",
  less: "scss",
  md: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
  tf: "ini",
};

const BY_NAME: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  ".gitignore": "bash",
  ".env": "ini",
};

export function normalizeLanguage(raw: string | undefined): string {
  if (!raw) return "";
  const key = raw.trim().toLowerCase();
  const id = ALIASES[key] ?? key;
  return LABELS.has(id) ? id : "";
}

/** Empty when unknown: colouring a `.log` as Ruby is worse than no colour. */
export function languageOfPath(path: string): string {
  const name = path.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  if (!name) return "";
  if (BY_NAME[name]) return BY_NAME[name];
  // Longest suffix first: `.gradle.kts` is Kotlin, not Groovy.
  const parts = name.split(".");
  for (let i = 1; i < parts.length; i += 1) {
    const suffix = parts.slice(i).join(".");
    if (BY_EXTENSION[suffix]) return BY_EXTENSION[suffix];
  }
  return "";
}

export function languageLabel(id: string): string {
  return LABELS.get(id) ?? "";
}

/** Coloured HTML, or `undefined` when the language is unknown. */
export function highlight(code: string, language: string): string | undefined {
  if (!language || !LABELS.has(language)) return undefined;
  try {
    // An excerpt cut mid-file is rarely valid syntax.
    return hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return undefined;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Highlighted code, one entry per line. Splitting hljs output on `\n` would
 * orphan spans that cross lines (block comments, template strings), so each
 * line closes the open spans and the next one reopens them.
 */
export function highlightedLines(code: string, language: string): string[] {
  const html = highlight(code, language);
  if (!html) return code.split("\n").map(escapeHtml);

  const lines: string[] = [];
  const open: string[] = [];
  let current = "";
  let i = 0;

  while (i < html.length) {
    if (html[i] === "<") {
      const end = html.indexOf(">", i);
      if (end === -1) {
        current += html.slice(i);
        break;
      }
      const tag = html.slice(i, end + 1);
      if (tag.startsWith("</")) open.pop();
      else if (!tag.endsWith("/>")) open.push(tag);
      current += tag;
      i = end + 1;
      continue;
    }

    const newline = html.indexOf("\n", i);
    const nextTag = html.indexOf("<", i);
    const stop = [newline, nextTag].filter((p) => p !== -1).sort((a, b) => a - b)[0];

    if (stop === undefined) {
      current += html.slice(i);
      break;
    }
    if (stop === newline) {
      current += html.slice(i, newline);
      lines.push(current + "</span>".repeat(open.length));
      current = open.join("");
      i = newline + 1;
      continue;
    }
    current += html.slice(i, stop);
    i = stop;
  }

  lines.push(current + "</span>".repeat(open.length));
  return lines;
}
