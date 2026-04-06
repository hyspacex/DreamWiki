import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  finalizeCompilation,
  loadArticles,
  parseArticle,
  prepareCompilation,
  recordState,
} from "../index.js";

interface ExpectedAccepted {
  path: string;
  action: "create" | "update";
  title: string;
  type: "entity" | "concept" | "summary" | "synthesis";
  wordCount: number;
  content: string;
  tags: string[];
  confidence: "high" | "medium" | "low";
  related: string[];
  sources: string[];
}

interface ExpectedFixture {
  accepted: ExpectedAccepted[];
  acceptedPaths: string[];
  rejected: Array<{ path: string; title: string; reason: string }>;
  warnings: string[];
  updatedRegistry: {
    slugs: Record<string, string>;
    aliases: Record<string, string>;
  };
  postRecord?: {
    recordedPaths: string[];
    sourceToArticles: Record<string, string[]>;
    articleSources: Record<string, string[]>;
  };
}

const FIXTURE_NAMES = [
  "create-only",
  "update-with-shrinkage-rejection",
  "duplicate-title-merge",
  "provenance-accumulation",
  "truncated-json-recovery",
  "empty-actions",
] as const;

const FIXTURES_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "src",
  "test",
  "fixtures",
  "skill-first",
);

function makeTempWikiRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dreamwiki-skill-first-"));
}

function seedFixture(wikiRoot: string, fixtureName: string): { fixtureDir: string; sourcePath: string } {
  const fixtureDir = path.join(FIXTURES_ROOT, fixtureName);
  const seedDir = path.join(fixtureDir, "seed");
  if (fs.existsSync(seedDir)) {
    fs.cpSync(seedDir, wikiRoot, { recursive: true });
  }

  const sourcePath = `Sources/articles/${fixtureName}.md`;
  const sourceFile = path.join(wikiRoot, sourcePath);
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  fs.copyFileSync(path.join(fixtureDir, "source.md"), sourceFile);

  return { fixtureDir, sourcePath };
}

function loadExpectedFixture(fixtureDir: string): ExpectedFixture {
  return JSON.parse(
    fs.readFileSync(path.join(fixtureDir, "expected.json"), "utf-8"),
  ) as ExpectedFixture;
}

function writeAcceptedArticles(
  wikiRoot: string,
  accepted: Array<{ path: string; serializedMarkdown: string }>,
): void {
  for (const article of accepted) {
    const fullPath = path.join(wikiRoot, article.path);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, article.serializedMarkdown);
  }
}

test("prepareCompilation returns prompts and the full dependency graph snapshot", () => {
  const wikiRoot = makeTempWikiRoot();
  const { fixtureDir, sourcePath } = seedFixture(wikiRoot, "provenance-accumulation");
  const expectedDeps = JSON.parse(
    fs.readFileSync(
      path.join(fixtureDir, "seed", ".dreamwiki", "deps.json"),
      "utf-8",
    ),
  );

  const result = prepareCompilation(wikiRoot, sourcePath);

  assert.equal(result.sourcePath, sourcePath);
  assert.ok(result.systemPrompt.includes("## Scope Controls"));
  assert.ok(result.userPrompt.includes(`## New Source: ${sourcePath}`));
  assert.deepEqual(result.depsSnapshot, expectedDeps);
  assert.ok(result.relatedArticles.some((article) => article.path === "DreamWiki/entity/memex.md"));
  assert.ok(result.existingArticles.some((article) => article.path === "DreamWiki/entity/memex.md"));
});

for (const fixtureName of FIXTURE_NAMES) {
  test(`skill-first fixture: ${fixtureName}`, () => {
    const wikiRoot = makeTempWikiRoot();
    const { fixtureDir, sourcePath } = seedFixture(wikiRoot, fixtureName);
    const expected = loadExpectedFixture(fixtureDir);
    const llmOutputPath = path.join(wikiRoot, `${fixtureName}.llm-output.txt`);
    fs.copyFileSync(path.join(fixtureDir, "llm-output.txt"), llmOutputPath);

    const result = finalizeCompilation(llmOutputPath, wikiRoot, sourcePath);

    assert.deepEqual(result.acceptedPaths, expected.acceptedPaths);
    assert.deepEqual(result.rejected, expected.rejected);
    assert.deepEqual(result.warnings, expected.warnings);
    assert.deepEqual(result.updatedRegistry, expected.updatedRegistry);
    assert.deepEqual(
      result.accepted.map((article) => ({
        path: article.path,
        action: article.action,
        title: article.title,
        type: article.type,
        wordCount: article.wordCount,
        serialized: {
          ...parseArticle(article.path, article.serializedMarkdown),
          lastCompiled: "<timestamp>",
        },
        hasFrontmatter: article.serializedMarkdown.startsWith("---\n"),
      })),
      expected.accepted.map((article) => ({
        path: article.path,
        action: article.action,
        title: article.title,
        type: article.type,
        wordCount: article.wordCount,
        serialized: {
          path: article.path,
          title: article.title,
          type: article.type,
          content: article.content,
          tags: article.tags,
          confidence: article.confidence,
          related: article.related,
          sources: article.sources,
          lastCompiled: "<timestamp>",
        },
        hasFrontmatter: true,
      })),
    );

    if (!expected.postRecord) {
      return;
    }

    writeAcceptedArticles(wikiRoot, result.accepted);
    const recorded = recordState(
      wikiRoot,
      sourcePath,
      result.acceptedPaths,
      result.updatedRegistry,
    );
    const deps = JSON.parse(
      fs.readFileSync(path.join(wikiRoot, ".dreamwiki", "deps.json"), "utf-8"),
    ) as { sourceToArticles: Record<string, string[]> };
    const articles = new Map(loadArticles(wikiRoot).map((article) => [article.path, article]));

    assert.deepEqual(recorded.recordedPaths, expected.postRecord.recordedPaths);
    assert.deepEqual(deps.sourceToArticles, expected.postRecord.sourceToArticles);

    for (const [articlePath, expectedSources] of Object.entries(expected.postRecord.articleSources)) {
      assert.deepEqual(articles.get(articlePath)?.sources, expectedSources);
    }
  });
}
