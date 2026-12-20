# caduceus-mcp

Local stdio MCP server for bounded Markdown memory, SQLite FTS5 and Ollama hybrid session search, and procedural skill management.

`caduceus-mcp` stores durable context in plain Markdown files with hard character caps. It indexes thread messages in SQLite, searches them with FTS5 or hybrid ranking, and manages skills as folders with a `SKILL.md` file. It runs on Linux, macOS, and Windows.

## Requirements

- Node.js 26 or newer. Check with `node --version`.
- Optional Ollama for semantic search. FTS5 search needs no Ollama setup.

## Quick start

Run `setup` for your MCP client. The command initializes storage, applies SQLite migrations, checks optional Ollama availability, and prints or writes client configuration.

T3 Code:

```bash
npx -y caduceus-mcp setup --client t3
```

Claude Desktop (writes `claude_desktop_config.json` atomically):

```bash
npx -y caduceus-mcp setup --client claude-desktop --write
```

Claude Code (writes `.mcp.json` in the current workspace or prints `claude mcp add`):

```bash
npx -y caduceus-mcp setup --client claude-code --write
```

Cursor (writes `~/.cursor/mcp.json`):

```bash
npx -y caduceus-mcp setup --client cursor --write
```

Codex (prints `codex mcp add` and TOML config):

```bash
npx -y caduceus-mcp setup --client codex
```

Any other JSON-configured MCP client:

```bash
npx -y caduceus-mcp setup --client generic --write --config /path/to/mcp.json
```

Verify the installation without modifying any files:

```bash
npx -y caduceus-mcp doctor
```

Add `--dry-run` to `setup` to preview all changes before writing, `--json` for machine-readable output, or `--print-rules` to print the recommended agent startup instruction snippet.

### Local checkout setup

When running from a cloned repository before npm publish or during local development:

```bash
git clone https://github.com/remsysc/caduceus-mcp.git
cd caduceus-mcp
npm ci
npm run setup -- --client t3 --mode local
npm run doctor
```

Replace `t3` with `claude-desktop`, `claude-code`, `cursor`, `codex`, or `generic`, and add `--write` for JSON-configured clients.

## CLI commands

Running `caduceus-mcp` with no arguments starts the MCP stdio server and waits for a client. Every subcommand supports `--help` with options and copy-pasteable examples.

| Command | Purpose |
| --- | --- |
| `caduceus-mcp` or `caduceus-mcp serve` | Start the MCP stdio server. |
| `caduceus-mcp setup [options]` | Initialize storage, run migrations, and print or write MCP client config. |
| `caduceus-mcp doctor [options]` | Run read-only checks on Node.js, config, storage, migrations, skills, and Ollama. |
| `caduceus-mcp --version` | Print the package version and exit. |
| `caduceus-mcp <command> --help` | Print command-specific options and examples. |

Useful `setup` flags:

- `--client <t3|claude-desktop|claude-code|cursor|codex|generic>`: choose the target MCP client.
- `--mode <npx|local>`: launch with `npx` (wrapped in `cmd /c` on Windows) or with `node` pointing at the local `dist/index.js`.
- `--write`: atomically merge into the client's JSON config while keeping existing servers intact.
- `--config <path>`: override the target JSON config file path.
- `--dry-run`: preview storage and config changes without touching disk.
- `--data-dir`, `--skills-dir`, `--ollama-url`, `--embed-model`: override environment settings for setup and the generated config.
- `--print-rules`: print the startup instruction snippet for agent rules.
- `--json`: emit structured JSON output for scripts and coding agents.

## Client configuration defaults

`setup` detects the current operating system and generates platform-compatible commands and default config paths.

| Client | Linux | macOS | Windows |
| --- | --- | --- | --- |
| `t3` | `t3_mcp_server_update` tool | `t3_mcp_server_update` tool | `t3_mcp_server_update` tool |
| `claude-desktop` | `$XDG_CONFIG_HOME/Claude/claude_desktop_config.json` or `~/.config/Claude/claude_desktop_config.json` | `~/Library/Application Support/Claude/claude_desktop_config.json` | `%APPDATA%\Claude\claude_desktop_config.json` |
| `claude-code` | `./.mcp.json` or `claude mcp add` | `./.mcp.json` or `claude mcp add` | `.\.mcp.json` or `claude mcp add` |
| `cursor` | `~/.cursor/mcp.json` | `~/.cursor/mcp.json` | `%USERPROFILE%\.cursor\mcp.json` |
| `codex` | `codex mcp add` or `~/.codex/config.toml` | `codex mcp add` or `~/.codex/config.toml` | `codex mcp add` or `%USERPROFILE%\.codex\config.toml` |
| `generic` | Pass `--config <path>` with `--write` | Pass `--config <path>` with `--write` | Pass `--config <path>` with `--write` |

On Windows, `--mode npx` generates `"command": "cmd"` with `"args": ["/c", "npx", "-y", "caduceus-mcp"]` because `npx` is a `.cmd` batch script. On macOS and Linux, it generates `"command": "npx"` with `"args": ["-y", "caduceus-mcp"]`. `--mode local` uses `"command": "node"` with the resolved path to `dist/index.js` on all operating systems.

## T3 Code integration

Run `npx -y caduceus-mcp setup --client t3` to generate the exact `t3_mcp_server_update` payload for your platform, or register it manually:

```json
{
  "name": "caduceus-mcp",
  "server": {
    "enabled": true,
    "command": "npx",
    "args": ["-y", "caduceus-mcp"]
  }
}
```

On Windows, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "caduceus-mcp"]`.

See [docs/t3-setup.md](docs/t3-setup.md) for local builds, environment overrides, verification steps, and troubleshooting. See [docs/curator-prompt.md](docs/curator-prompt.md) for the scheduled session curation prompt.

## Tools

| Tool | Purpose |
| --- | --- |
| `memory_read` | Read global memory, the user profile, and project memory. |
| `memory_mutate` | Add, replace, or remove a memory entry. Supports an expected SHA-256 check. |
| `session_ingest` | Index thread messages for search. Optionally stores Ollama embeddings. |
| `session_search` | Search indexed messages with `hybrid`, `fts`, or `semantic` mode. Supports thread windows. |
| `skill_manage` | List, read, create, patch, or delete skills. Records skill use for staleness checks. |

## MCP resources

| Resource | Content |
| --- | --- |
| `memory://global/memory` | Bounded global `MEMORY.md`. |
| `memory://global/user` | Bounded global `USER.md`. |
| `memory://project/{projectId}/memory` | Bounded per-project `MEMORY.md` (supports resource listing). |

Use the repository or workspace folder name (for example `caduceus-mcp`) as `projectId` across memory tools, session tools, and resource URIs.

## Optional Ollama setup

Semantic and hybrid search use one Ollama embedding model. Pull it once:

```bash
ollama pull qwen3-embedding:0.6b
```

The default URL is `http://127.0.0.1:11434` and the default model is `qwen3-embedding:0.6b`.

If Ollama is stopped, the model is missing, or a request times out, `session_search` returns FTS5 results with `degradedToFts: true`. Ingest still succeeds and stores no embeddings for skipped messages.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `CADUCEUS_DATA_DIR` | `~/.caduceus-mcp` | Directory for `MEMORY.md`, `USER.md`, per-project memory, and `memory.db`. |
| `CADUCEUS_SKILLS_DIR` | `~/.agents/skills` | Directory containing one folder per skill, each with a `SKILL.md`. |
| `CADUCEUS_OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama base URL. Must use `http` or `https`. |
| `CADUCEUS_EMBED_MODEL` | `qwen3-embedding:0.6b` | Ollama embedding model. |
| `CADUCEUS_GLOBAL_MEMORY_LIMIT` | `2200` | Character cap for `MEMORY.md`. |
| `CADUCEUS_GLOBAL_USER_LIMIT` | `1375` | Character cap for `USER.md`. |
| `CADUCEUS_PROJECT_MEMORY_LIMIT` | `2200` | Character cap for each project `MEMORY.md`. |

Path variables expand both `~/` and Windows `~\` prefixes to the current user's home directory. Character caps must be positive integers. Invalid values fail at startup with a `ConfigError`.

## Development and contributing

```bash
npm ci
npm run typecheck
npm run build
npm test
```

`npm run build` writes JavaScript to `dist/` and copies the SQL migrations to `dist/storage/migrations/`. `npm pack --dry-run` lists the files included in the published package.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the branching workflow, code standards, and pull request checklist.

## License

MIT. See [LICENSE](LICENSE).
