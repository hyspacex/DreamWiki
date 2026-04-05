# DreamWiki

DreamWiki compiles source documents into an interlinked local knowledge wiki.

Drop markdown sources into `Sources/`, run the compiler, and DreamWiki writes synthesized wiki articles into `DreamWiki/`. The current repo contains:

- `packages/core`: compiler, dependency graph, vault helpers, and the local HTTP server
- `packages/cli`: `dreamwiki` CLI for compile/query workflows
- `packages/mcp`: MCP server wrapper for external tool integration
- `packages/obsidian-plugin`: Obsidian plugin shell that talks to the local DreamWiki server
- `Sources/`: example source documents
- `DreamWiki/`: example generated wiki output

## Local Development

```bash
npm install
npm run build
npm test
```

CLI entry points:

```bash
dreamwiki plan Sources/articles/example.md
dreamwiki compile Sources/articles/example.md
dreamwiki query "What does the wiki say about associative indexing?"
```

Environment variables:

- `ANTHROPIC_API_KEY`
- `OPENAI_API_KEY`
- `OPENAI_BASE_URL`
- `OLLAMA_URL`
- `DREAMWIKI_MODEL`
- `DREAMWIKI_ROOT`

## Privacy And Secret Hygiene

This repository is set up for public publication:

- local DreamWiki runtime state is ignored via `.dreamwiki/`
- Obsidian workspace data is ignored via `.obsidian/`
- local assistant/editor folders are ignored
- `.env` files and common certificate/key formats are ignored

No machine-specific paths, API keys, bearer tokens, or credential files are intended to be committed. Before publishing, run a search such as:

```bash
rg -n "/Users/|OPENAI_API_KEY|ANTHROPIC_API_KEY|Authorization: Bearer|auth.token|sk-" . --glob '!node_modules/**' --glob '!.git/**'
```

## License

Apache License 2.0. See [LICENSE](LICENSE).
