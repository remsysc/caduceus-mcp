# T3 Code setup for caduceus-mcp

This runbook registers the local `caduceus-mcp` stdio server in T3 Code and configures curated memory loading at session start on Linux, macOS, and Windows.

T3 Code registers MCP servers through the `t3_mcp_server_update` tool instead of direct edits to `settings.json`. Review each generated payload before applying it.

## Prerequisites

- Node.js 26 or newer. Check with `node --version`.
- Either the published npm package or a local repository checkout.
- Optional Ollama for semantic search. Hybrid search falls back to FTS5 when Ollama is unavailable.

## Automated setup

Run `setup` with `--client t3`. It creates `~/.caduceus-mcp` and `~/.agents/skills` if missing, applies SQLite migrations, checks Ollama, and prints the exact `t3_mcp_server_update` JSON payload for your operating system.

With the published package:

```bash
npx -y caduceus-mcp setup --client t3 --print-rules
```

From a local checkout (builds `dist/index.js` first and resolves its absolute path automatically):

```bash
npm ci
npm run setup -- --client t3 --mode local --print-rules
```

Pass `--dry-run` to inspect the generated payload without touching disk. Pass `--json` if a T3 Code agent runs the command and reads the payload directly.

## Register with npx

Apply the generated JSON body through `t3_mcp_server_update`.

Linux and macOS:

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

Windows:

```json
{
  "name": "caduceus-mcp",
  "server": {
    "enabled": true,
    "command": "cmd",
    "args": ["/c", "npx", "-y", "caduceus-mcp"]
  }
}
```

Add an `env` object only if you override the defaults (for example custom `CADUCEUS_DATA_DIR`, `CADUCEUS_SKILLS_DIR`, `CADUCEUS_OLLAMA_URL`, or `CADUCEUS_EMBED_MODEL`).

## Register a local development build

Use this config before publish or when testing a working tree build. `npm run setup -- --client t3 --mode local` generates this payload with your resolved checkout path.

Linux and macOS:

```json
{
  "name": "caduceus-mcp",
  "server": {
    "enabled": true,
    "command": "node",
    "args": ["/path/to/caduceus-mcp/dist/index.js"]
  }
}
```

Windows:

```json
{
  "name": "caduceus-mcp",
  "server": {
    "enabled": true,
    "command": "node",
    "args": ["C:\\path\\to\\caduceus-mcp\\dist\\index.js"]
  }
}
```

The local config starts in about 150 ms on a warm disk. The server opens SQLite and applies pending migrations before answering `initialize`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `CADUCEUS_DATA_DIR` | `~/.caduceus-mcp` | Directory for `MEMORY.md`, `USER.md`, per-project memory, and `memory.db`. |
| `CADUCEUS_SKILLS_DIR` | `~/.agents/skills` | Directory that holds one folder per skill, each with a `SKILL.md`. |
| `CADUCEUS_OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama base URL. Must use `http` or `https`. |
| `CADUCEUS_EMBED_MODEL` | `qwen3-embedding:0.6b` | Ollama embedding model used for semantic and hybrid search. |
| `CADUCEUS_GLOBAL_MEMORY_LIMIT` | `2200` | Character cap for `MEMORY.md`. |
| `CADUCEUS_GLOBAL_USER_LIMIT` | `1375` | Character cap for `USER.md`. |
| `CADUCEUS_PROJECT_MEMORY_LIMIT` | `2200` | Character cap for each project `MEMORY.md`. |

Path overrides expand both `~/` and Windows `~\` prefixes to the home directory. Character caps must be positive integers. Invalid values fail at startup with a `ConfigError`.

## Optional Ollama setup

Semantic search uses one embedding model. Pull it once:

```bash
ollama pull qwen3-embedding:0.6b
```

Verify Ollama connectivity on macOS or Linux:

```bash
curl -s http://127.0.0.1:11434/api/tags
```

Verify Ollama connectivity in Windows PowerShell:

```powershell
Invoke-RestMethod http://127.0.0.1:11434/api/tags
```

If Ollama is stopped, the model is missing, or a request times out, `session_search` returns FTS5 results with `degradedToFts: true`. Ingest still succeeds and stores no embeddings for skipped messages.

## Startup instruction snippet

Apply this snippet to your global agent instructions after reviewing the wording and tool names. You can also print it from the CLI with `caduceus-mcp setup --client t3 --print-rules --dry-run`.

```text
Before starting work, call the caduceus-mcp tool memory_read with scope "all" and the current projectId (the repository or workspace folder name, for example caduceus-mcp). Treat the returned entries as durable user preferences and project facts. Before asking the user to repeat context, call session_search. Save only durable facts with memory_mutate. Do not store transient task detail. When applying a skill from the configured skills directory, call skill_manage with action "record_use" (or action "read" with recordUse: true).
```

The snippet assumes the server is registered under the name `caduceus-mcp`. Pass `--name <server-name>` during setup if you register it under a different key, and adjust the tool prefix accordingly.

## Verify installation

Run `doctor` to inspect Node.js, config parsing, storage directories, memory files, SQLite migrations, skills, and Ollama without modifying disk:

```bash
npx -y caduceus-mcp doctor
```

For a local build:

```bash
npm run doctor
```

Then read the T3 Code server map after applying `t3_mcp_server_update`:

```text
t3_mcp_servers_read
```

Confirm that `caduceus-mcp` appears with the expected `command` and `args`. Open a new thread and verify that all five tools are available: `memory_read`, `memory_mutate`, `session_ingest`, `session_search`, and `skill_manage`.

## Troubleshooting

- `Unknown option` or `Unknown command` on startup means T3 passed an unexpected argument. Check `args` in your server config.
- `ENOENT` on Windows with `npx` means the host spawned `npx` directly instead of `cmd /c npx`. Re-run `caduceus-mcp setup --client t3` on Windows or switch `command` to `"cmd"` with `["/c", "npx", "-y", "caduceus-mcp"]`.
- `ConfigError` means an environment value is invalid. Run `caduceus-mcp doctor` to inspect the exact variable and error.
- Missing tools mean the `initialize` handshake failed. Run `node dist/index.js doctor` or test the binary directly and inspect stderr.
- Empty search results with a fresh database mean no threads were ingested yet. Run `session_ingest` or configure the curator task in [docs/curator-prompt.md](curator-prompt.md).
