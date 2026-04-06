# DreamWiki Gotchas

- Shrinkage rejection: updates below 80% of the existing word count are rejected.
- Duplicate titles: multiple actions that normalize to the same slug are merged into one canonical article.
- Provenance accumulation: existing `sources` must be preserved when an article is updated.
- Tag limits: overlong tag lists are trimmed during finalize.
- Malformed JSON: retry once if finalize reports invalid JSON; otherwise stop and show the warnings.
- Empty actions: `[]` is a valid no-op if the source does not justify any article changes.
