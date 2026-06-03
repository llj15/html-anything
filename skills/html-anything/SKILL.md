---
name: html-anything
description: Use the html-anything CLI to turn Markdown, CSV, JSON, SQL, or plain notes into a polished single-file HTML artifact using the repository's template skills.
---

# HTML Anything CLI Skill

Use this skill when the user wants to generate a designed HTML deliverable from local content with `html-anything`.

## Setup

Ensure the `html-anything` binary is on `PATH`:

```bash
html-anything --version
```

Install this repository-contained skill into Codex when needed:

```bash
mkdir -p ~/.codex/skills
cp -R skills/html-anything ~/.codex/skills/
```

Windows PowerShell:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.codex\skills" | Out-Null
Copy-Item -Recurse -Force .\skills\html-anything "$env:USERPROFILE\.codex\skills\html-anything"
```

## Command Shape

The CLI is agent-friendly and uses noun-verb commands:

```bash
html-anything html generate <skill> <input|-> [output] [flags]
```

Examples:

```bash
html-anything html generate dashboard data.md --output ~/Desktop/output.html
echo "AI Agent 架构演进的5个阶段..." | html-anything html generate deck-tech-sharing - --output ~/Desktop/deck.html
html-anything html generate card-xiaohongshu notes.md
```

Default output is `output.html` in the current directory.

## How It Works

`html-anything html generate` does the same prompt assembly as the Web UI:

1. Load the selected template skill's `SKILL.md`.
2. Strip YAML frontmatter and keep the prompt body.
3. Detect input format from extension/content, or use `--input-format`.
4. Prepare structured input with the same `summarizeForAgent` path used by the Web UI for CSV / TSV / JSON / SQL / YAML.
5. Assemble `SHARED_DESIGN_DIRECTIVES + skill body + 【输入格式】 + 【用户内容】`.
6. Invoke a local coding-agent CLI and write the returned HTML to the output path.

## Useful Commands

```bash
html-anything skill list --format json
html-anything skill show dashboard --body --format json
html-anything prompt build dashboard data.md --format text
html-anything html generate dashboard data.md --dry-run --format json
html-anything schema --all --format json
```

## Flags

- `--agent <id>`: choose `claude`, `codex`, `cursor-agent`, `gemini`, `copilot`, `opencode`, `qwen`, `qoder`, `deepseek`, or `aider`.
- `--agent-bin <path>`: absolute path override for the chosen agent.
- `--model <id>`: pass a model id through to the agent.
- `--input-format auto|markdown|html|json|csv|tsv|sql|yaml|text`: default `auto`.
- `--skills-dir <path>`: add an extra flat directory of template skills.
- `--dry-run`: output the exact change preview as JSON and exit with code `10`.
- `--force`: overwrite an existing output file.

## Output Contract

Structured command results are JSON on stdout. Progress, warnings, and errors go to stderr. Errors are JSON objects with `error`, `message`, `suggestion`, and `retryable`.
