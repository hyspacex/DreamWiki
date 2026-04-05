import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDependencyGraph } from "../deps.js";
import { applyCompilationPlan, handleMissingSource, loadArticles, serializeArticle } from "../vault.js";
import type { Article, CompilationPlan } from "../types.js";

function makeTempWikiRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dreamwiki-core-"));
}

function writeArticleFile(wikiRoot: string, article: Article): void {
  const fullPath = path.join(wikiRoot, article.path);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, serializeArticle(article));
}

test("applyCompilationPlan writes sources frontmatter and backfills existing deps", () => {
  const wikiRoot = makeTempWikiRoot();
  const existingArticle: Article = {
    path: "DreamWiki/entity/doug-engelbart.md",
    title: "Doug Engelbart",
    type: "entity",
    content: "Original content",
    tags: [],
    confidence: "medium",
    related: [],
    sources: [],
    lastCompiled: "2026-04-04T00:00:00.000Z",
  };
  writeArticleFile(wikiRoot, existingArticle);

  const deps = createDependencyGraph();
  deps.sourceToArticles["Sources/articles/memex.md"] = [existingArticle.path];

  const plan: CompilationPlan = {
    sourcePath: "Sources/articles/engelbart.md",
    actions: [
      {
        action: "update",
        path: existingArticle.path,
        title: existingArticle.title,
        type: existingArticle.type,
        content: "Updated content",
        tags: ["history"],
        confidence: "high",
        related: ["[[Vannevar Bush]]"],
        reason: "test",
      },
    ],
    warnings: [],
    timestamp: "2026-04-04T00:00:00.000Z",
  };

  applyCompilationPlan(wikiRoot, plan, deps);

  const updated = loadArticles(wikiRoot).find((article) => article.path === existingArticle.path);
  assert.ok(updated);
  assert.deepEqual(updated.sources.sort(), [
    "Sources/articles/engelbart.md",
    "Sources/articles/memex.md",
  ]);
  assert.ok(fs.existsSync(path.join(wikiRoot, "DreamWiki/index.md")));
  assert.ok(fs.existsSync(path.join(wikiRoot, "DreamWiki/log.md")));
});

test("handleMissingSource removes provenance and marks orphaned articles", () => {
  const wikiRoot = makeTempWikiRoot();
  const article: Article = {
    path: "DreamWiki/concept/associative-indexing.md",
    title: "Associative Indexing",
    type: "concept",
    content: "Concept content",
    tags: [],
    confidence: "medium",
    related: [],
    sources: ["Sources/articles/memex.md"],
    lastCompiled: "2026-04-04T00:00:00.000Z",
  };
  writeArticleFile(wikiRoot, article);

  const deps = createDependencyGraph();
  deps.sourceToArticles["Sources/articles/memex.md"] = [article.path];

  const result = handleMissingSource(wikiRoot, deps, "Sources/articles/memex.md");
  const updated = loadArticles(wikiRoot).find((candidate) => candidate.path === article.path);

  assert.deepEqual(result.orphanedPaths, [article.path]);
  assert.ok(updated);
  assert.equal(updated.confidence, "orphaned");
  assert.deepEqual(updated.sources, []);
});
