# caduceus-mcp

Local stdio MCP server for bounded Markdown memory, SQLite FTS5 and Ollama hybrid session search, and procedural skill management.

`caduceus-mcp` keeps durable context in plain Markdown files with hard character caps. It indexes thread messages in SQLite, searches them with FTS5 or hybrid ranking, and stores skills as folders with a `SKILL.md` file.

## Requirements

- Node.js 26 or newer.
- Optional Ollama for semantic search.

## Quick start

Run the published package with npx:

```bash
npx -y caduceus-mcp
npx -y caduceus-mcp --version
npx -y caduceus-mcp --help
```

Without flags the process starts the MCP stdio server and waits for a client. `--version` prints the package version. `--help` lists flags, environment variables, and tools.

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
| `memory://project/{projectId}/memory` | Bounded per-project `MEMORY.md`. |

## T3 Code integration

Register the server with `t3_mcp_server_update`:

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

See [docs/t3-setup.md](docs/t3-setup.md) for local builds, environment overrides, verification steps, and troubleshooting. See [docs/curator-prompt.md](docs/curator-prompt.md) for the session curation prompt.

## Optional Ollama setup

Semantic and hybrid search use one Ollama embedding model. Pull it once:

```bash
ollama pull qwen3-embedding:0.6b
```

The default URL is `http://127.0.0.1:11434` and the default model is `qwen3-embedding:0.6b`.

If Ollama is stopped, the model is missing, or a request times out, `session_search` returns FTS5 results with `degradedToFts: true`. Ingest still succeeds and stores no embeddings for skipped messages. FTS5 search needs no Ollama setup.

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

Character caps must be positive integers. Invalid values fail at startup with a `ConfigError`.

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
```

`npm run build` writes JavaScript to `dist/` and copies the SQL migrations to `dist/storage/migrations/`. `npm pack --dry-run` lists the files that would be published.

## License

MIT. See [LICENSE](LICENSE).
