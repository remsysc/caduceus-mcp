# Contributing to caduceus-mcp

This guide covers local development, branching, code standards, testing, and issue reporting for `caduceus-mcp`.

## Prerequisites

- Node.js 26 or newer. Check with `node --version`.
- Git.
- Optional Ollama with `qwen3-embedding:0.6b` if you want to test semantic and hybrid search against a live model. Unit tests do not require Ollama.

Development works on Linux, macOS, and Windows.

## Local setup

Clone the repository, install dependencies, and run the full check suite:

```bash
git clone https://github.com/remsysc/caduceus-mcp.git
cd caduceus-mcp
npm ci
npm run typecheck
npm run build
npm test
```

To initialize a local build and print a client registration payload for T3 Code, run:

```bash
npm run setup -- --client t3 --mode local
npm run doctor
```

Use `--dry-run` with `setup` to preview actions without creating directories or files.

## Repository layout

List the tracked source, test, and documentation files with `git ls-files src test docs`.

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | CLI entrypoint, command dispatch, and stdio MCP server startup. |
| `src/cli/` | Argument parsing, layered help text, MCP client config generation, `setup`, and `doctor`. |
| `src/domain/` | Pure configuration parsing, memory rules, search helpers, hybrid ranking, and skill frontmatter linting. |
| `src/embeddings/` | Embedding provider interface and Ollama client. |
| `src/mcp/` | Zod input schemas and MCP server tool and resource registration. |
| `src/storage/` | SQLite connection, migrations, session FTS5 index, bounded Markdown store, and skill store. |
| `test/` | Automated tests using `node:test` and `node:assert/strict`. |
| `docs/` | Operator guides for T3 Code setup and the scheduled curator task. |

## Branching and pull requests

1. Branch from `staging` for every change. Do not commit directly to `main` or `staging`.
2. Keep each pull request focused on one logical change.
3. Target `staging` when opening a pull request. Maintainers promote `staging` to `main`, where Release Please opens release pull requests and publishes packages when a GitHub Release is created.
4. Write commit titles and pull request titles using Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`). Release Please computes version bumps and changelog entries from these prefixes.
5. Keep internal planning notes, specs, and local scratch files out of git history. Check `git status` before committing.

## Code standards

- Keep `tsconfig.json` strict settings passing (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `rewriteRelativeImportExtensions`).
- Use Node.js built-ins where possible. Open an issue to discuss any new runtime dependency before adding it to `package.json`.
- Do not add inline comments in TypeScript source or test files. Express intent with clear types, small functions, and descriptive names.
- Validate untrusted input at system boundaries (`src/cli/`, `src/domain/config.ts`, `src/mcp/schemas.ts`) and keep domain logic pure.
- Preserve existing security invariants: path containment in `MarkdownMemoryStore` and `SkillStore`, parameterized SQLite queries, FTS5 query escaping, and atomic temp-file writes.
- Keep code and tests cross-platform across Linux, macOS, and Windows. Use `node:path` instead of hardcoded path separators, avoid Unix-only shell assumptions, and handle both `~/` and `~\` tilde paths.

## Testing and verification

Run the same checks that `.github/workflows/ci.yml` executes before opening a pull request:

```bash
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

Testing rules:

- Write behavior tests in `test/` using `node:test` and `node:assert/strict`.
- Create isolated temporary directories with `fs.mkdtempSync(path.join(os.tmpdir(), ...))` and remove them in `after()`. Never read or write the developer's real home directory in tests.
- When changing CLI behavior, verify the built binary directly with `node dist/index.js ...` in addition to unit tests.

## Documentation standards

- Use sentence-case headings, straight quotes, and active instructions.
- Avoid em dashes, decorative emojis, and personal home directory paths.
- Update `README.md`, `docs/`, and `src/cli/help.ts` together when you add or change CLI commands, flags, environment variables, or MCP tools.

## Reporting bugs and proposing features

Open a GitHub issue at `https://github.com/remsysc/caduceus-mcp/issues` with:

- Your operating system and `node --version` output.
- The command or MCP tool call that failed, with minimal steps to reproduce.
- The output of `caduceus-mcp doctor --json` with any private paths redacted.
