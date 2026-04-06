# DreamWiki

DreamWiki compiles source documents into an interlinked local knowledge wiki.

Drop markdown sources into `Sources/`, run the compiler, and DreamWiki writes synthesized wiki articles into `DreamWiki/`.

## Repo Layout

The current repo contains:

- `packages/core`: compiler, dependency graph, vault helpers, and the local HTTP server
- `packages/cli`: `dreamwiki` CLI for compile/query workflows
- `packages/mcp`: MCP server wrapper for external tool integration
- `packages/obsidian-plugin`: Obsidian plugin shell that talks to the local DreamWiki server
- `.claude/skills/dreamwiki`: committed skill bundle, skill instructions, and sample input
- `Sources/`: example source documents
- `DreamWiki/`: generated wiki output directory at runtime

## Local Development

```bash
npm install
npm run build
npm test
```

Build the committed skill bundle directly:

```bash
npm run build:skill
```

## CLI

CLI entry points:

```bash
dreamwiki plan Sources/articles/example.md
dreamwiki compile Sources/articles/example.md
dreamwiki query "What does the wiki say about associative indexing?"
dreamwiki status
```

`plan` writes the last compilation plan to `.dreamwiki/.last-plan.json`, `apply` writes it, and `compile` does both in one step.

## Skill Workflow

The repo now ships a committed skill bundle at `.claude/skills/dreamwiki/dist/dreamwiki-core.mjs`.

The bundle exposes a file-based JSON workflow:

```bash
node .claude/skills/dreamwiki/dist/dreamwiki-core.mjs prepare . Sources/articles/example.md
node .claude/skills/dreamwiki/dist/dreamwiki-core.mjs finalize . Sources/articles/example.md /tmp/dreamwiki-llm-output.json
node .claude/skills/dreamwiki/dist/dreamwiki-core.mjs record . Sources/articles/example.md /tmp/dreamwiki-finalize.json
```

- `prepare` returns the system prompt, user prompt, registry snapshot, dependency snapshot, and related article context.
- `finalize` reads raw LLM output from a file, validates it, resolves duplicate articles, applies semantic checks, and returns accepted articles as serialized markdown plus warnings/rejections.
- `record` runs after article files are written to disk and updates `deps.json`, `registry.json`, `index.md`, and `log.md`.

The skill instructions live in `.claude/skills/dreamwiki/SKILL.md`, with a sample source at `.claude/skills/dreamwiki/examples/sample-source.md`.

## Testing

Run the full repo test suite:

```bash
npm test
```

The skill-first path is covered by:

- unit tests for JSON extraction, validation, semantic checks, and registry merging
- golden fixtures in `packages/core/src/test/fixtures/skill-first/`
- direct bundle verification via the committed `dreamwiki-core.mjs`

Current golden fixtures cover:

- create-only
- update-with-shrinkage-rejection
- duplicate-title-merge
- provenance-accumulation
- truncated-json-recovery
- empty-actions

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
