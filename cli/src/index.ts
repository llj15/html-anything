#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assemblePrompt } from "../../next/src/lib/templates/shared";
import { summarizeForAgent } from "../../next/src/lib/parsers/auto";
import { AGENTS, detectAgents } from "../../next/src/lib/agents/detect";
import { invokeAgent } from "../../next/src/lib/agents/invoke";
import { VERSION } from "./generated-build-info";
import { BUNDLED_SKILLS } from "./generated-skills";

const EXIT = {
  ok: 0,
  general: 1,
  usage: 2,
  notFound: 3,
  permission: 4,
  conflict: 5,
  dryRun: 10,
} as const;

const INPUT_FORMATS = ["auto", "markdown", "html", "json", "csv", "tsv", "sql", "yaml", "text"] as const;
const OUTPUT_FORMATS = ["json", "table", "text"] as const;
const INVOKABLE_AGENT_IDS = AGENTS
  .filter((agent) => {
    const protocol = agent.protocol ?? "stdin";
    return protocol !== "acp" && protocol !== "pi-rpc";
  })
  .map((agent) => agent.id);
const SENSITIVE_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".azure"]);

type InputFormat = (typeof INPUT_FORMATS)[number];
type OutputFormat = (typeof OUTPUT_FORMATS)[number];
type CliErrorInput = Record<string, unknown> | undefined;

class CliError extends Error {
  readonly type: string;
  readonly exitCode: number;
  readonly suggestion: string;
  readonly retryable: boolean;
  readonly input: CliErrorInput;

  constructor(args: {
    type: string;
    message: string;
    exitCode?: number;
    suggestion?: string;
    retryable?: boolean;
    input?: CliErrorInput;
  }) {
    super(args.message);
    this.type = args.type;
    this.exitCode = args.exitCode ?? EXIT.general;
    this.suggestion = args.suggestion ?? "";
    this.retryable = args.retryable ?? false;
    this.input = args.input;
  }
}

type ParsedArgs = {
  positionals: string[];
  flags: Map<string, string | boolean>;
};

const BOOLEAN_FLAGS = new Set([
  "all",
  "body",
  "dry-run",
  "force",
  "help",
  "json",
  "no-color",
  "no-interactive",
  "version",
  "yes",
]);
const VALUE_FLAGS = new Set([
  "agent",
  "agent-bin",
  "cwd",
  "format",
  "input-format",
  "model",
  "output",
  "skills-dir",
]);
const SHORT_FLAGS: Record<string, string> = {
  h: "help",
  o: "output",
};

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const raw = arg.slice(2);
      const eq = raw.indexOf("=");
      const key = eq >= 0 ? raw.slice(0, eq) : raw;
      if (BOOLEAN_FLAGS.has(key)) {
        if (eq >= 0) {
          throw usageError(`Boolean flag --${key} does not accept a value`, `Remove the value after --${key}.`);
        }
        flags.set(key, true);
        continue;
      }
      if (!VALUE_FLAGS.has(key)) throw usageError(`Unknown flag: --${key}`, "Run: html-anything --help");
      const value = eq >= 0 ? raw.slice(eq + 1) : argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw usageError(`Missing value for --${key}`, `Pass a value, for example --${key} <value>.`);
      }
      flags.set(key, value);
      if (eq < 0) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1 && arg !== "-") {
      const short = arg.slice(1);
      const long = SHORT_FLAGS[short];
      if (!long) throw usageError(`Unknown short flag: -${short}`, "Use long flags, for example --output.");
      if (BOOLEAN_FLAGS.has(long)) {
        flags.set(long, true);
      } else {
        const value = argv[i + 1];
        if (!value || value.startsWith("-")) {
          throw usageError(`Missing value for -${short}`, `Pass a value after -${short}.`);
        }
        flags.set(long, value);
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }
  if (flags.get("json") === true) flags.set("format", "json");
  return { positionals, flags };
}

function usageError(message: string, suggestion: string, input?: CliErrorInput): CliError {
  return new CliError({
    type: "invalid_arguments",
    message,
    suggestion,
    exitCode: EXIT.usage,
    retryable: false,
    input,
  });
}

function notFound(message: string, suggestion: string, input?: CliErrorInput): CliError {
  return new CliError({
    type: "not_found",
    message,
    suggestion,
    exitCode: EXIT.notFound,
    retryable: false,
    input,
  });
}

function conflict(message: string, suggestion: string, input?: CliErrorInput): CliError {
  return new CliError({
    type: "conflict",
    message,
    suggestion,
    exitCode: EXIT.conflict,
    retryable: false,
    input,
  });
}

function writeJson(stream: NodeJS.WriteStream, value: unknown): void {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

function output(value: unknown, format: OutputFormat): void {
  if (format === "json") {
    writeJson(process.stdout, value);
    return;
  }
  if (format === "table") {
    if (Array.isArray(value)) console.table(value);
    else console.table([value]);
    return;
  }
  process.stdout.write(String(value));
  if (!String(value).endsWith("\n")) process.stdout.write("\n");
}

function fail(err: unknown): never {
  const cliErr =
    err instanceof CliError
      ? err
      : new CliError({
          type: "internal_error",
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
        });
  writeJson(process.stderr, {
    error: cliErr.type,
    message: cliErr.message,
    suggestion: cliErr.suggestion,
    retryable: cliErr.retryable,
    ...(cliErr.input ? { input: cliErr.input } : {}),
  });
  process.exit(cliErr.exitCode);
}

function flagString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function flagBool(args: ParsedArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

function enumFlag<T extends readonly string[]>(
  args: ParsedArgs,
  name: string,
  values: T,
  defaultValue: T[number],
): T[number] {
  const value = flagString(args, name) ?? defaultValue;
  if (!values.includes(value)) {
    throw usageError(`Invalid --${name}: ${value}`, `Use one of: ${values.join("|")}.`, { [name]: value });
  }
  return value;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolvePath(p: string, cwd = process.cwd()): string {
  const expanded = expandHome(p);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
}

function assertSafePath(p: string, purpose: string): void {
  const parts = path.normalize(p).split(/[\\/]+/).map((part) => part.toLowerCase());
  for (const [index, part] of parts.entries()) {
    if (SENSITIVE_SEGMENTS.has(part)) {
      throw new CliError({
        type: "permission_denied",
        message: `Refusing to ${purpose} inside sensitive directory segment: ${part}`,
        suggestion: "Choose a non-sensitive input/output path.",
        exitCode: EXIT.permission,
        retryable: false,
        input: { path: p },
      });
    }
    if (part === ".config" && parts[index + 1] === "gcloud") {
      throw new CliError({
        type: "permission_denied",
        message: "Refusing to access Google Cloud configuration paths",
        suggestion: "Choose a non-sensitive input/output path.",
        exitCode: EXIT.permission,
        retryable: false,
        input: { path: p },
      });
    }
  }
}

function readInput(inputArg: string): { content: string; source: string; extension?: string } {
  if (inputArg === "-") {
    if (process.stdin.isTTY) {
      throw usageError("Input '-' requires piped stdin", 'Pipe content in, for example: echo "notes" | html-anything html generate dashboard -');
    }
    const content = fs.readFileSync(0, "utf8");
    return { content, source: "stdin" };
  }
  const inputPath = resolvePath(inputArg);
  assertSafePath(inputPath, "read input");
  if (!fs.existsSync(inputPath)) {
    throw notFound(`Input file not found: ${inputPath}`, "Check the path or use '-' to read from stdin.", { input: inputArg });
  }
  const stat = fs.statSync(inputPath);
  if (!stat.isFile()) {
    throw usageError(`Input path is not a file: ${inputPath}`, "Pass a text-like file or '-' for stdin.", { input: inputArg });
  }
  return {
    content: fs.readFileSync(inputPath, "utf8"),
    source: inputPath,
    extension: path.extname(inputPath).slice(1).toLowerCase(),
  };
}

function detectFormat(content: string, extension?: string): Exclude<InputFormat, "auto"> {
  switch (extension) {
    case "md":
    case "markdown":
      return "markdown";
    case "html":
    case "htm":
      return "html";
    case "json":
      return "json";
    case "csv":
      return "csv";
    case "tsv":
      return "tsv";
    case "sql":
      return "sql";
    case "yaml":
    case "yml":
      return "yaml";
    case "txt":
      return "text";
  }
  const t = content.trim();
  if (!t) return "text";
  if (/^<!DOCTYPE\s+html/i.test(t) || /^<html[\s>]/i.test(t)) return "html";
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      JSON.parse(t);
      return "json";
    } catch {
      // continue detection
    }
  }
  if (/^\s*(select|insert|update|delete|create|drop|alter|with)\s+/i.test(t)) return "sql";
  if (/^#{1,6}\s+\S/m.test(t) || /```[\s\S]*?```/.test(t) || /!\[[^\]]*\]\([^)]+\)/.test(t)) return "markdown";
  const lines = t.split(/\r?\n/).slice(0, 10);
  if (lines.length >= 2) {
    const first = lines[0] ?? "";
    const second = lines[1] ?? "";
    const tabs = (first.match(/\t/g) ?? []).length;
    if (tabs > 0 && tabs === (second.match(/\t/g) ?? []).length) return "tsv";
    const commas = (first.match(/,/g) ?? []).length;
    if (commas > 0 && Math.abs((second.match(/,/g) ?? []).length - commas) <= 1) return "csv";
  }
  if (/^[a-zA-Z_][\w-]*\s*:\s+\S/m.test(t.split(/\r?\n/).slice(0, 5).join("\n"))) return "yaml";
  return "text";
}

type SkillMeta = {
  id: string;
  name: string;
  zhName: string;
  enName: string;
  description: string;
  category: string;
  scenario: string;
  aspectHint: string;
  source: string;
};

type LoadedSkill = SkillMeta & {
  body: string;
};

function parseFrontmatter(raw: string): { fm: Record<string, string>; body: string } {
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/m.exec(raw);
  if (!match) return { fm: {}, body: raw.trim() };
  const fm: Record<string, string> = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const kv = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    if (!key) continue;
    let value = (kv[2] ?? "").trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).replace(/\\"/g, '"');
    }
    fm[key] = value;
  }
  return { fm, body: (match[2] ?? "").trim() };
}

function metaFromFile(id: string, skillPath: string): LoadedSkill | null {
  let raw: string;
  try {
    raw = fs.readFileSync(skillPath, "utf8");
  } catch {
    return null;
  }
  return metaFromRaw(id, raw, path.dirname(skillPath));
}

function metaFromRaw(id: string, raw: string, source: string): LoadedSkill {
  const { fm, body } = parseFrontmatter(raw);
  return {
    id,
    name: fm.name || id,
    zhName: fm.zh_name || fm.name || id,
    enName: fm.en_name || id,
    description: fm.description || "",
    category: fm.category || "other",
    scenario: fm.scenario || "",
    aspectHint: fm.aspect_hint || "",
    source,
    body,
  };
}

function uniqueExistingDirs(candidates: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    const resolved = resolvePath(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) out.push(resolved);
  }
  return out;
}

function findRepoRoot(start: string): string | null {
  let current = path.resolve(start);
  while (true) {
    if (
      fs.existsSync(path.join(current, "package.json")) &&
      fs.existsSync(path.join(current, "next", "src", "lib", "templates", "skills"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function skillsRoots(extra?: string): string[] {
  const repoRoot = findRepoRoot(process.cwd());
  const envRoots = (process.env.HTML_ANYTHING_SKILLS_DIR ?? "")
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  return uniqueExistingDirs([
    ...(extra ? [extra] : []),
    ...envRoots,
    ...(repoRoot ? [path.join(repoRoot, "next", "src", "lib", "templates", "skills")] : []),
    path.resolve(__dirname, "..", "assets", "skills"),
    path.resolve(__dirname, "assets", "skills"),
    path.resolve(__dirname, "..", "..", "next", "src", "lib", "templates", "skills"),
    path.join(os.homedir(), ".html-anything", "skills"),
  ]);
}

function safeDirents(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function listSkills(extraRoot?: string): LoadedSkill[] {
  const skills = new Map<string, LoadedSkill>();
  for (const bundled of BUNDLED_SKILLS) {
    skills.set(bundled.id, metaFromRaw(bundled.id, bundled.raw, "bundled"));
  }
  for (const root of skillsRoots(extraRoot)) {
    for (const ent of safeDirents(root)) {
      if (!ent.isDirectory()) continue;
      const directSkill = metaFromFile(ent.name, path.join(root, ent.name, "SKILL.md"));
      if (directSkill) {
        skills.set(directSkill.id, directSkill);
        continue;
      }
      const nestedSkillsRoot = path.join(root, ent.name, "skills");
      for (const nested of safeDirents(nestedSkillsRoot)) {
        if (!nested.isDirectory()) continue;
        const id = `pkg-${ent.name}--${nested.name}`;
        const nestedSkill = metaFromFile(id, path.join(nestedSkillsRoot, nested.name, "SKILL.md"));
        if (nestedSkill) skills.set(nestedSkill.id, nestedSkill);
      }
    }
  }
  return [...skills.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function loadSkill(id: string, extraRoot?: string): LoadedSkill {
  if (!/^[a-z0-9][a-z0-9._-]*(?:--[a-z0-9][a-z0-9._-]*)?$/i.test(id)) {
    throw usageError("Invalid skill id", "Use an id from: html-anything skill list", { skill: id });
  }
  const skill = listSkills(extraRoot).find((candidate) => candidate.id === id);
  if (!skill) throw notFound(`Unknown skill: ${id}`, "Run: html-anything skill list", { skill: id });
  return skill;
}

function chooseAgent(explicit?: string): string {
  if (explicit) {
    if (!INVOKABLE_AGENT_IDS.includes(explicit)) {
      throw usageError(`Unknown or unsupported agent: ${explicit}`, `Use one of: ${INVOKABLE_AGENT_IDS.join("|")}.`, { agent: explicit });
    }
    return explicit;
  }
  const envAgent = process.env.HTML_ANYTHING_AGENT;
  if (envAgent) return chooseAgent(envAgent);
  const available = detectAgents().filter((agent) => agent.available && !agent.unsupported);
  const preferred = ["claude", "codex", "cursor-agent", "gemini", "copilot", "opencode", "qwen", "qoder", "deepseek", "aider"];
  const picked = preferred.find((id) => available.some((agent) => agent.id === id));
  if (!picked) {
    throw notFound("No supported coding-agent CLI found on PATH", "Install or login to one supported agent, or pass --agent-bin with --agent.");
  }
  return picked;
}

function prepareContentForPrompt(content: string): { content: string; format: Exclude<InputFormat, "auto"> } {
  const summary = summarizeForAgent(content);
  const enrichedContent =
    summary.preview && summary.format !== "markdown" && summary.format !== "html" && summary.format !== "text"
      ? `${summary.preview}\n\n--- 原始内容 ---\n${summary.raw}`
      : summary.raw;
  return { content: enrichedContent, format: summary.format };
}

function normalizeHtml(text: string): string {
  let t = text.trim();
  const fenced = /^```(?:html)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fenced?.[1]) t = fenced[1].trim();
  const doctypeStart = t.search(/<!DOCTYPE\s+html/i);
  const htmlStart = t.search(/<html[\s>]/i);
  const start = doctypeStart >= 0 ? doctypeStart : htmlStart;
  if (start > 0) t = t.slice(start);
  const end = t.toLowerCase().lastIndexOf("</html>");
  if (end >= 0) t = t.slice(0, end + "</html>".length);
  if (!/^<(?:!DOCTYPE\s+html|html[\s>])/i.test(t)) {
    throw new CliError({
      type: "invalid_agent_output",
      message: "Agent output did not contain a complete HTML document",
      suggestion: "Retry with a stronger model or run prompt build and inspect the prompt.",
      retryable: true,
    });
  }
  return t;
}

async function collectAgentHtml(args: {
  agent: string;
  prompt: string;
  model?: string;
  cwd?: string;
  binOverride?: string;
}): Promise<{ html: string; meta: Record<string, unknown>; code: number | null }> {
  const stream = invokeAgent(args);
  const reader = stream.getReader();
  let text = "";
  let replacementHtml = "";
  let code: number | null = null;
  const meta: Record<string, unknown> = {};
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    switch (value.type) {
      case "delta":
        text += value.text;
        break;
      case "html":
        replacementHtml = value.text;
        break;
      case "meta":
        meta[value.key] = value.value;
        break;
      case "stderr":
        process.stderr.write(value.text);
        break;
      case "error":
        throw new CliError({
          type: "agent_error",
          message: value.message,
          suggestion: "Check the selected agent CLI, authentication, and --agent-bin path.",
          retryable: true,
        });
      case "done":
        code = value.code;
        break;
      case "start":
        meta.bin = value.bin;
        meta.argv = value.argv;
        meta.promptBytes = value.promptBytes;
        break;
      case "raw":
        break;
    }
  }
  if (code !== null && code !== EXIT.ok) {
    throw new CliError({
      type: "agent_failed",
      message: `Agent exited with code ${code}`,
      suggestion: "Read stderr above, then retry after fixing the agent error.",
      retryable: true,
    });
  }
  return { html: normalizeHtml(replacementHtml || text), meta, code };
}

function schema() {
  const commonFlags = [
    { name: "--format", type: "enum", values: OUTPUT_FORMATS, default: "json" },
    { name: "--json", type: "boolean", default: false },
    { name: "--help", type: "boolean", default: false },
  ];
  return {
    name: "html-anything",
    version: VERSION,
    exitCodes: {
      0: "success",
      1: "general error",
      2: "invalid arguments or usage error",
      3: "resource not found",
      4: "permission denied",
      5: "conflict",
      10: "dry-run passed",
    },
    commands: [
      {
        command: "html generate",
        description: "Generate a single-file HTML artifact from a template skill and content input.",
        positionals: ["skill <required>", "input <required, file path or '-'>", "output <optional, default: output.html>"],
        flags: [
          ...commonFlags,
          { name: "--output", type: "path", required: false },
          { name: "--agent", type: "enum", values: INVOKABLE_AGENT_IDS, required: false },
          { name: "--agent-bin", type: "path", required: false },
          { name: "--model", type: "string", required: false },
          { name: "--cwd", type: "path", required: false },
          { name: "--skills-dir", type: "path", required: false },
          { name: "--input-format", type: "enum", values: INPUT_FORMATS, default: "auto" },
          { name: "--dry-run", type: "boolean", default: false },
          { name: "--force", type: "boolean", default: false },
          { name: "--no-interactive", type: "boolean", default: true },
          { name: "--no-color", type: "boolean", default: true },
        ],
        examples: [
          "html-anything html generate dashboard data.md --output ~/Desktop/output.html",
          "echo \"AI Agent 架构演进的5个阶段...\" | html-anything html generate deck-tech-sharing - --output ~/Desktop/deck.html",
          "html-anything html generate card-xiaohongshu notes.md",
        ],
      },
      {
        command: "prompt build",
        description: "Assemble the canonical prompt without invoking an agent.",
        positionals: ["skill <required>", "input <required, file path or '-'>"],
        flags: [
          ...commonFlags,
          { name: "--skills-dir", type: "path", required: false },
          { name: "--input-format", type: "enum", values: INPUT_FORMATS, default: "auto" },
        ],
      },
      {
        command: "skill list",
        description: "List bundled and installed template skills.",
        flags: [...commonFlags, { name: "--skills-dir", type: "path", required: false }],
      },
      {
        command: "skill show",
        description: "Show one template skill's metadata, optionally including prompt body.",
        positionals: ["skill <required>"],
        flags: [...commonFlags, { name: "--body", type: "boolean", default: false }],
      },
      {
        command: "schema",
        description: "Print the machine-readable command schema.",
        flags: [{ name: "--all", type: "boolean", default: true }, ...commonFlags],
      },
    ],
  };
}

function rootHelp(): string {
  return `Examples:
  html-anything html generate dashboard data.md --output ~/Desktop/output.html
  echo "AI Agent 架构演进的5个阶段..." | html-anything html generate deck-tech-sharing - --output ~/Desktop/deck.html
  html-anything skill list --format json

Usage:
  html-anything <noun> <verb> [args] [flags]

Commands:
  html generate   Generate a single-file HTML artifact
  prompt build    Assemble the prompt without invoking an agent
  skill list      List template skills
  skill show      Show one template skill
  schema          Print machine-readable command schema
  version         Print version

Global flags:
  --format json|table|text   Output format (default: json)
  --json                     Alias for --format json
  --help, -h                 Show help
  --version                  Show version
`;
}

function generateHelp(): string {
  return `Examples:
  html-anything html generate dashboard data.md --output ~/Desktop/output.html
  echo "AI Agent 架构演进的5个阶段..." | html-anything html generate deck-tech-sharing - --output ~/Desktop/deck.html
  html-anything html generate card-xiaohongshu notes.md

Usage:
  html-anything html generate <skill> <input|-> [output] [flags]

Required:
  <skill>                    Template skill id
  <input>                    Text-like input file, or '-' for stdin

Flags:
  --output, -o <path>        Output HTML path (default: output.html)
  --agent <id>               ${INVOKABLE_AGENT_IDS.join("|")}
  --agent-bin <path>         Absolute path to selected agent binary
  --model <id>               Model id passed through to the agent
  --input-format <format>    ${INPUT_FORMATS.join("|")} (default: auto)
  --skills-dir <path>        Extra flat skill directory
  --dry-run                  Print JSON change preview and exit 10
  --force                    Overwrite an existing output file
  --format json|table        CLI result format (default: json)
  --json                     Alias for --format json
`;
}

async function runHtmlGenerate(args: ParsedArgs): Promise<void> {
  if (flagBool(args, "help")) {
    process.stdout.write(generateHelp());
    return;
  }
  const [skillId, inputArg, positionalOutput, extra] = args.positionals.slice(2);
  if (!skillId || !inputArg || extra) {
    throw usageError("html generate requires <skill> <input> [output]", "Run: html-anything html generate --help");
  }
  const flagOutput = flagString(args, "output");
  if (flagOutput && positionalOutput) {
    throw usageError("Output path was provided twice", "Use either positional [output] or --output, not both.");
  }
  const outFormat = enumFlag(args, "format", OUTPUT_FORMATS, "json");
  const requestedInputFormat = enumFlag(args, "input-format", INPUT_FORMATS, "auto");
  const input = readInput(inputArg);
  const detectedFormat = detectFormat(input.content, input.extension);
  const prepared = prepareContentForPrompt(input.content);
  const inputFormat = requestedInputFormat === "auto" ? detectedFormat : requestedInputFormat;
  const promptContent = requestedInputFormat === "auto" && prepared.format === detectedFormat ? prepared.content : input.content;
  const skill = loadSkill(skillId, flagString(args, "skills-dir"));
  const prompt = assemblePrompt({ body: skill.body, content: promptContent, format: inputFormat });
  const outputPath = resolvePath(flagOutput ?? positionalOutput ?? "output.html");
  assertSafePath(outputPath, "write output");
  const outputDir = path.dirname(outputPath);
  if (!fs.existsSync(outputDir)) {
    throw notFound(`Output directory not found: ${outputDir}`, "Create the directory first or choose an existing directory.", { output: outputPath });
  }
  const preview = {
    action: "generate",
    resource: "html",
    skill: skill.id,
    input: input.source,
    inputFormat,
    output: outputPath,
    promptBytes: Buffer.byteLength(prompt, "utf8"),
    reversible: fs.existsSync(outputPath),
  };
  if (flagBool(args, "dry-run")) {
    output(preview, "json");
    process.exit(EXIT.dryRun);
  }
  if (fs.existsSync(outputPath) && !flagBool(args, "force")) {
    throw conflict(
      `Output file already exists: ${outputPath}`,
      "Pass --force to overwrite it, or choose a different --output path.",
      { output: outputPath },
    );
  }
  const agent = chooseAgent(flagString(args, "agent"));
  const cwd = flagString(args, "cwd") ? resolvePath(flagString(args, "cwd")!) : process.cwd();
  const result = await collectAgentHtml({
    agent,
    prompt,
    model: flagString(args, "model"),
    cwd,
    binOverride: flagString(args, "agent-bin"),
  });
  fs.writeFileSync(outputPath, result.html, "utf8");
  output(
    {
      ok: true,
      action: "generate",
      resource: "html",
      skill: skill.id,
      agent,
      input: input.source,
      inputFormat,
      output: outputPath,
      bytes: Buffer.byteLength(result.html, "utf8"),
      agentExitCode: result.code,
      meta: result.meta,
    },
    outFormat === "text" ? "json" : outFormat,
  );
}

function runSkillList(args: ParsedArgs): void {
  const outFormat = enumFlag(args, "format", OUTPUT_FORMATS, "json");
  const skills = listSkills(flagString(args, "skills-dir")).map(({ body: _body, ...meta }) => meta);
  output({ skills, count: skills.length }, outFormat);
}

function runSkillShow(args: ParsedArgs): void {
  const outFormat = enumFlag(args, "format", OUTPUT_FORMATS, "json");
  const skillId = args.positionals[2];
  if (!skillId) throw usageError("skill show requires <skill>", "Run: html-anything skill list");
  const skill = loadSkill(skillId, flagString(args, "skills-dir"));
  const { body, ...meta } = skill;
  output(flagBool(args, "body") ? { ...meta, body } : meta, outFormat);
}

function runPromptBuild(args: ParsedArgs): void {
  const [skillId, inputArg, extra] = args.positionals.slice(2);
  if (!skillId || !inputArg || extra) {
    throw usageError("prompt build requires <skill> <input>", "Run: html-anything prompt build dashboard data.md");
  }
  const outFormat = enumFlag(args, "format", OUTPUT_FORMATS, "json");
  const requestedInputFormat = enumFlag(args, "input-format", INPUT_FORMATS, "auto");
  const input = readInput(inputArg);
  const detectedFormat = detectFormat(input.content, input.extension);
  const prepared = prepareContentForPrompt(input.content);
  const inputFormat = requestedInputFormat === "auto" ? detectedFormat : requestedInputFormat;
  const promptContent = requestedInputFormat === "auto" && prepared.format === detectedFormat ? prepared.content : input.content;
  const skill = loadSkill(skillId, flagString(args, "skills-dir"));
  const prompt = assemblePrompt({ body: skill.body, content: promptContent, format: inputFormat });
  if (outFormat === "json") output({ skill: skill.id, input: input.source, inputFormat, prompt }, outFormat);
  else output(prompt, "text");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (flagBool(args, "version") || args.positionals[0] === "version") {
    process.stdout.write(`html-anything ${VERSION}\n`);
    return;
  }
  if (flagBool(args, "help") || args.positionals.length === 0 || args.positionals[0] === "help") {
    if (args.positionals.slice(1).join(" ") === "html generate") process.stdout.write(generateHelp());
    else process.stdout.write(rootHelp());
    return;
  }
  const [noun, verb] = args.positionals;
  if (noun === "html" && verb === "generate") {
    await runHtmlGenerate(args);
    return;
  }
  if (noun === "prompt" && verb === "build") {
    runPromptBuild(args);
    return;
  }
  if (noun === "skill" && verb === "list") {
    runSkillList(args);
    return;
  }
  if (noun === "skill" && verb === "show") {
    runSkillShow(args);
    return;
  }
  if (noun === "schema") {
    const outFormat = enumFlag(args, "format", OUTPUT_FORMATS, "json");
    output(schema(), outFormat);
    return;
  }
  throw usageError(`Unknown command: ${args.positionals.join(" ")}`, "Run: html-anything --help");
}

main().catch(fail);
