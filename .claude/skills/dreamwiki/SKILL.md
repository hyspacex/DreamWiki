---
name: dreamwiki
description: Compile DreamWiki source markdown into validated wiki articles using the bundled prepare/finalize/record workflow. Use when the user wants to turn notes into DreamWiki pages, update the local wiki from a source file, or run the DreamWiki plan/apply loop.
---

# DreamWiki

Use this skill when the user wants to compile one source note into DreamWiki articles.

## Workflow

1. Read `.claude/skills/dreamwiki/config.json` for `wikiRoot`.
2. Run `node .claude/skills/dreamwiki/dist/dreamwiki-core.mjs prepare <wikiRoot> <sourcePath>`.
3. Use the returned `systemPrompt` and `userPrompt` verbatim. Your compiler response must be only a JSON array of action objects.
4. Save the raw model output to `/tmp/dreamwiki-llm-output.json`.
5. Run `node .claude/skills/dreamwiki/dist/dreamwiki-core.mjs finalize <wikiRoot> <sourcePath> /tmp/dreamwiki-llm-output.json`.
6. If `finalize` fails because the output was invalid JSON, retry once with: `Your previous output was not valid JSON. Return ONLY a JSON array of action objects.`
7. Show the user the accepted articles, rejected articles, and warnings. Do not write files until the user approves.
8. On approval, write each `accepted[].serializedMarkdown` to its `path`.
9. Save the full finalize JSON to `/tmp/dreamwiki-finalize.json`.
10. Run `node .claude/skills/dreamwiki/dist/dreamwiki-core.mjs record <wikiRoot> <sourcePath> /tmp/dreamwiki-finalize.json`.

## Rules

- Do not invent your own schema or path rules. Use the prompts returned by `prepare`.
- Keep the JSON contract intact. Success is JSON on stdout. Failures are JSON with `error` and `suggestion`.
- Treat `rejected` updates as hard rejections unless the user explicitly wants to revise the source and retry.
- If `accepted` is empty and the warnings say no articles were generated, treat that as a clean no-op.
- Read [gotchas.md](gotchas.md) when warnings mention shrinkage, duplicates, provenance, or malformed JSON.

## Try It

Example source: [examples/sample-source.md](examples/sample-source.md)

If the core implementation changes, rebuild the committed bundle with `npm run build:skill`.
