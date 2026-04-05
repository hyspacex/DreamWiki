import test from "node:test";
import assert from "node:assert/strict";
import { createDependencyGraph, recordCompilation } from "../deps.js";
import type { CompilationAction } from "../types.js";

test("recordCompilation resolves wikilinks against known articles and de-duplicates targets", () => {
  const deps = createDependencyGraph();
  const action: CompilationAction = {
    action: "update",
    path: "DreamWiki/entity/doug-engelbart.md",
    title: "Doug Engelbart",
    type: "entity",
    content: "See [[Vannevar Bush]], [[Memex]], and [[Memex]].",
    tags: [],
    confidence: "high",
    related: [],
    reason: "test",
  };

  recordCompilation(deps, "Sources/articles/engelbart.md", [action], [
    { path: "DreamWiki/entity/vannevar-bush.md", title: "Vannevar Bush" },
    { path: "DreamWiki/entity/memex.md", title: "Memex" },
  ]);

  assert.deepEqual(deps.articleToArticles[action.path], [
    "DreamWiki/entity/vannevar-bush.md",
    "DreamWiki/entity/memex.md",
  ]);
});
