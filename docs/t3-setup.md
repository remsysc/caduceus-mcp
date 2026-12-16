# T3 Code setup for caduceus-mcp

This runbook registers the local caduceus-mcp stdio server in T3 Code and loads curated memory at session start.

Nothing here runs automatically. Apply each step only after operator review.

## Prerequisites

- Node.js 26 or newer. Check with `node --version`.
- A built package or a published npm package.
- For local builds: `npm install && npm run build` from the repository root.
- Optional Ollama for semantic search. Hybrid search falls back to FTS5 when Ollama is unavailable.

## Register with npx

Use this config after `caduceus-mcp` is published to npm. Send the JSON body to `t3_mcp_server_update`.

```json
{
  "name": "caduceus-mcp",
  "server": {
    "enabled": true,
    "command": "npx",
    "args": ["-y", "caduceus-mcp"],
    "env": {
      "CADUCEUS_DATA_DIR": "/home/you/.caduceus-mcp",
      "CADUCEUS_SKILLS_DIR": "/home/you/.agents/skills"
    }
  }
}
```

## Register a local development build

Use this config before publish or when testing a build from the working tree. Replace the path with the absolute path to your checkout.

```json
{
  "name": "caduceus-mcp",
  "server": {
    "enabled": true,
    "command": "node",
    "args": ["/path/to/caduceus-mcp/dist/index.js"],
    "env": {
      "CADUCEUS_DATA_DIR": "/home/you/.caduceus-mcp",
      "CADUCEUS_SKILLS_DIR": "/home/you/.agents/skills",
      "CADUCEUS_OLLAMA_URL": "http://127.0.0.1:11434",
      "CADUCEUS_EMBED_MODEL": "qwen3-embedding:0.6b"
    }
  }
}
```

The local config starts in about 150 ms on a warm disk. The server opens SQLite and applies pending migrations before it answers `initialize`.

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

Character caps must be positive integers. Invalid values fail at startup with a `ConfigError`.

## Optional Ollama setup

Semantic search needs one embedding model. Pull it once:

```bash
ollama pull qwen3-embedding:0.6b
curl -s http://127.0.0.1:11434/api/tags
```

If Ollama is stopped, the model is missing, or a request times out, `session_search` returns FTS5 results with `degradedToFts: true`. Ingest still succeeds and stores no embeddings for the skipped messages.

## Startup instruction snippet

Operator review required. Apply this snippet to each provider's global rules file only after you approve the wording and the tool names.

```text
Before starting work, call the caduceus-mcp tool memory_read with scope "all" and the current projectId. Treat the returned entries as durable user preferences and project facts. Before asking the user to repeat context, call session_search. Save only durable facts with memory_mutate. Do not store transient task detail.
```

The snippet assumes the server is registered under the name `caduceus-mcp`. Adjust the name if you register it under a different key.

## Verify registration

Read the server map after applying the config:

```text
t3_mcp_servers_read
```

The response must contain a `caduceus-mcp` entry with `command` and `args` that match the JSON above. Open a new thread and confirm that all five tools are available: `memory_read`, `memory_mutate`, `session_ingest`, `session_search`, and `skill_manage`.

## Verify the binary directly

```bash
node dist/index.js --version
node dist/index.js --help
```

Both commands exit 0. `--version` prints the version from `package.json`. `--help` lists the flags, environment variables, and tools.

## Troubleshooting

- `Unknown option` on startup means T3 passed an unexpected flag. Remove it from `args`.
- `ConfigError` means an environment value is invalid. Check URLs and character caps.
- Missing tools mean the `initialize` handshake failed. Run the binary directly and check stderr.
- Empty search results with a fresh database mean no threads were ingested yet. Run `session_ingest` or the curator task.
