import test from "node:test";
import assert from "node:assert/strict";
import { extractJSON, semanticChecks, validateLLMOutput } from "../validate.js";
import type { CompilationAction } from "../types.js";

test("extractJSON strips fences and surrounding prose", () => {
  const raw = `Here is the plan:

\`\`\`json
[{"action":"create","path":"DreamWiki/entity/memex.md","title":"Memex","type":"entity","content":"Memex is a hypothetical knowledge machine with associative trails and durable citation support.","tags":["hypertext"],"confidence":"high","related":[]}]
\`\`\`

Let me know if you want edits.`;

  assert.equal(
    extractJSON(raw),
    `[{"action":"create","path":"DreamWiki/entity/memex.md","title":"Memex","type":"entity","content":"Memex is a hypothetical knowledge machine with associative trails and durable citation support.","tags":["hypertext"],"confidence":"high","related":[]}]`,
  );
});

test("validateLLMOutput recovers truncated JSON arrays", () => {
  const raw = `[
    {
      "action": "create",
      "path": "DreamWiki/concept/associative-indexing.md",
      "title": "Associative Indexing",
      "type": "concept",
      "content": "Associative indexing links ideas through trails so retrieval follows relationships instead of rigid hierarchy.",
      "tags": ["knowledge-systems", "retrieval"],
      "confidence": "high",
      "related": ["[[Memex]]"]
    }
  `;

  const result = validateLLMOutput(raw, "/tmp/wiki");

  assert.equal(result.valid.length, 1);
  assert.deepEqual(result.invalid, []);
  assert.ok(result.warnings.includes("JSON appeared truncated, attempted recovery"));
});

test("semanticChecks rejects shrinkage and source-heavy updates while trimming tags", () => {
  const action: CompilationAction = {
    action: "update",
    path: "DreamWiki/entity/memex.md",
    title: "Memex",
    type: "entity",
    content: "Memex is a desk-sized microfilm machine for storing and traversing linked trails of knowledge.",
    tags: Array.from({ length: 24 }, (_, index) => `tag-${index + 1}`),
    confidence: "high",
    related: ["[[Associative Indexing]]"],
    reason: "Adds clearer description",
  };

  const result = semanticChecks(
    [action],
    "Memex and associative indexing are closely related ideas in hypertext history.",
    new Map([
      [
        action.path,
        {
          content: Array.from({ length: 40 }, () => "Memex").join(" "),
          sources: Array.from({ length: 25 }, (_, index) => `Sources/articles/source-${index + 1}.md`),
        },
      ],
    ]),
  );

  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0]?.reason, "article already has 25 sources (limit 25)");
  assert.ok(result.warnings.includes('REJECTED "Memex": article already has 25 sources (limit 25)'));
  assert.equal(action.tags.length, 24);
});

test("semanticChecks trims tags on accepted actions", () => {
  const action: CompilationAction = {
    action: "create",
    path: "DreamWiki/concept/trails.md",
    title: "Trails",
    type: "concept",
    content: "Trails connect notes into reusable reading and thinking sequences that can be re-followed later.",
    tags: Array.from({ length: 22 }, (_, index) => `tag-${index + 1}`),
    confidence: "medium",
    related: [],
  };

  const result = semanticChecks(
    [action],
    "Trails connect notes through reusable paths.",
    new Map(),
  );

  assert.deepEqual(result.rejected, []);
  assert.equal(action.tags.length, 20);
  assert.ok(result.warnings.includes('"Trails" had 22 tags, trimmed to 20'));
});
