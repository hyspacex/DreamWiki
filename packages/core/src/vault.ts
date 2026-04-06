import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";
import { DEFAULT_SCHEMA } from "./schema.js";
import { createDependencyGraph, findAffected, recordCompilation, removeSource } from "./deps.js";
import { createRegistry } from "./registry.js";
import type { Article, ArticleRegistry, CompilationPlan, DependencyGraph } from "./types.js";

export const WIKI_DIR = "DreamWiki";
export const STATE_DIR = ".dreamwiki";
const INDEX_PATH = "DreamWiki/index.md";
const LOG_PATH = "DreamWiki/log.md";
const REGISTRY_PATH = ".dreamwiki/registry.json";
const DEPS_PATH = ".dreamwiki/deps.json";
const QUEUE_PATH = ".dreamwiki/queue.json";
const TOKEN_PATH = ".dreamwiki/auth.token";
const SCHEMA_PATH = ".dreamwiki/schema.md";

export interface QueueItem {
  sourcePath: string;
  depth: number;
  lineage: string[];
  reason?: string;
  enqueuedAt: string;
}

export interface FailedQueueItem {
  sourcePath: string;
  reason: string;
  timestamp: string;
}

export interface QueueState {
  items: QueueItem[];
  failed: FailedQueueItem[];
}

export interface ApplyPlanResult {
  affectedSourcePaths: string[];
  writtenPaths: string[];
}

export function ensureStateDir(wikiRoot: string): string {
  const stateDir = path.join(wikiRoot, STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });
  return stateDir;
}

export function walkDir(dir: string, callback: (filePath: string) => void): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDir(fullPath, callback);
      continue;
    }
    callback(fullPath);
  }
}

function splitFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string } {
  if (!content.startsWith("---\n")) {
    return { frontmatter: {}, body: content.trim() };
  }

  const lines = content.split("\n");
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex === -1) {
    return { frontmatter: {}, body: content.trim() };
  }

  const rawFrontmatter = lines.slice(1, endIndex).join("\n");
  const parsed = parse(rawFrontmatter);

  return {
    frontmatter: parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {},
    body: lines.slice(endIndex + 1).join("\n").trim(),
  };
}

function getString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return String(value);
}

export function parseArticle(relativePath: string, content: string): Article {
  const { frontmatter, body } = splitFrontmatter(content);

  const type = getString(frontmatter.type);
  const confidence = getString(frontmatter.confidence);

  return {
    path: relativePath,
    title: getString(frontmatter.title) || path.basename(relativePath, ".md"),
    type: (type as Article["type"]) || "concept",
    content: body,
    tags: parseList(frontmatter, "tags"),
    confidence: (confidence as Article["confidence"]) || "medium",
    related: parseList(frontmatter, "related"),
    sources: parseList(frontmatter, "sources"),
    lastCompiled: getString(frontmatter.last_compiled),
  };
}

export function serializeArticle(article: Article): string {
  const frontmatter = {
    title: article.title,
    type: article.type,
    sources: article.sources,
    last_compiled: article.lastCompiled,
    related: article.related,
    tags: article.tags,
    confidence: article.confidence,
  };

  return `---\n${stringify(frontmatter).trimEnd()}\n---\n\n${article.content.trim()}\n`;
}

export function loadArticles(wikiRoot: string): Article[] {
  const wikiDir = path.join(wikiRoot, WIKI_DIR);
  const articles: Article[] = [];

  walkDir(wikiDir, (filePath) => {
    if (!filePath.endsWith(".md")) return;
    const basename = path.basename(filePath);
    if (basename === "index.md" || basename === "log.md") return;

    const relativePath = path.relative(wikiRoot, filePath).replace(/\\/g, "/");
    const content = fs.readFileSync(filePath, "utf-8");
    articles.push(parseArticle(relativePath, content));
  });

  return articles;
}

export function loadRegistryAndDeps(wikiRoot: string): { registry: ArticleRegistry; deps: DependencyGraph } {
  ensureStateDir(wikiRoot);

  const registry = fs.existsSync(path.join(wikiRoot, REGISTRY_PATH))
    ? JSON.parse(fs.readFileSync(path.join(wikiRoot, REGISTRY_PATH), "utf-8")) as ArticleRegistry
    : createRegistry();

  const deps = fs.existsSync(path.join(wikiRoot, DEPS_PATH))
    ? JSON.parse(fs.readFileSync(path.join(wikiRoot, DEPS_PATH), "utf-8")) as DependencyGraph
    : createDependencyGraph();

  return { registry, deps };
}

export function saveRegistryAndDeps(wikiRoot: string, registry: ArticleRegistry, deps: DependencyGraph): void {
  ensureStateDir(wikiRoot);
  fs.writeFileSync(path.join(wikiRoot, REGISTRY_PATH), JSON.stringify(registry, null, 2));
  fs.writeFileSync(path.join(wikiRoot, DEPS_PATH), JSON.stringify(deps, null, 2));
}

export function loadQueueState(wikiRoot: string): QueueState {
  ensureStateDir(wikiRoot);
  if (!fs.existsSync(path.join(wikiRoot, QUEUE_PATH))) {
    return { items: [], failed: [] };
  }

  const parsed = JSON.parse(fs.readFileSync(path.join(wikiRoot, QUEUE_PATH), "utf-8")) as Partial<QueueState>;
  return {
    items: Array.isArray(parsed.items) ? parsed.items : [],
    failed: Array.isArray(parsed.failed) ? parsed.failed : [],
  };
}

export function saveQueueState(wikiRoot: string, queue: QueueState): void {
  ensureStateDir(wikiRoot);
  fs.writeFileSync(path.join(wikiRoot, QUEUE_PATH), JSON.stringify(queue, null, 2));
}

export function ensureAuthToken(wikiRoot: string): string {
  ensureStateDir(wikiRoot);
  const tokenFile = path.join(wikiRoot, TOKEN_PATH);
  if (fs.existsSync(tokenFile)) {
    return fs.readFileSync(tokenFile, "utf-8").trim();
  }

  const token = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(tokenFile, token);
  return token;
}

export function loadSchema(wikiRoot: string): string {
  ensureStateDir(wikiRoot);
  const fullPath = path.join(wikiRoot, SCHEMA_PATH);
  if (fs.existsSync(fullPath)) {
    return fs.readFileSync(fullPath, "utf-8");
  }

  fs.writeFileSync(fullPath, DEFAULT_SCHEMA);
  return DEFAULT_SCHEMA;
}

export function applyCompilationPlan(
  wikiRoot: string,
  plan: CompilationPlan,
  deps: DependencyGraph,
): ApplyPlanResult {
  const timestamp = new Date().toISOString();
  const articles = loadArticles(wikiRoot);
  const articlesByPath = new Map(articles.map((article) => [article.path, article]));
  const writtenPaths: string[] = [];

  for (const action of plan.actions) {
    const fullPath = path.join(wikiRoot, action.path);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });

    const existing = articlesByPath.get(action.path);
    const mergedSources = unique([
      ...sourcesForArticle(deps, action.path),
      ...(existing?.sources ?? []),
      plan.sourcePath,
    ]);
    const article: Article = {
      path: action.path,
      title: action.title,
      type: action.type,
      content: action.content,
      tags: unique(action.tags),
      confidence: action.confidence,
      related: unique(action.related),
      sources: mergedSources,
      lastCompiled: timestamp,
    };

    fs.writeFileSync(fullPath, serializeArticle(article));
    articlesByPath.set(article.path, article);
    writtenPaths.push(article.path);
  }

  recordCompilation(deps, plan.sourcePath, plan.actions, [...articlesByPath.values()]);
  updateDerivedFiles(wikiRoot, [...articlesByPath.values()], `${plan.sourcePath}: ${writtenPaths.length} article(s) written`);

  return {
    writtenPaths,
    affectedSourcePaths: collectAffectedSourcePaths(deps, writtenPaths, [...articlesByPath.values()], plan.sourcePath),
  };
}

export function markSourceCompiled(
  wikiRoot: string,
  deps: DependencyGraph,
  sourcePath: string,
  message: string,
): void {
  recordCompilation(deps, sourcePath, [], loadArticles(wikiRoot));
  updateDerivedFiles(wikiRoot, loadArticles(wikiRoot), message);
}

export function handleMissingSource(
  wikiRoot: string,
  deps: DependencyGraph,
  sourcePath: string,
): { orphanedPaths: string[]; touchedPaths: string[] } {
  const articles = loadArticles(wikiRoot);
  const articlesByPath = new Map(articles.map((article) => [article.path, article]));
  const touchedPaths = deps.sourceToArticles[sourcePath] ?? [];
  const orphanedPaths: string[] = [];
  const timestamp = new Date().toISOString();

  for (const articlePath of touchedPaths) {
    const article = articlesByPath.get(articlePath);
    if (!article) continue;

    const remainingSources = unique([
      ...sourcesForArticle(deps, articlePath),
      ...article.sources,
    ]).filter((candidate) => candidate !== sourcePath);
    const nextArticle: Article = {
      ...article,
      sources: remainingSources,
      confidence: remainingSources.length === 0 ? "orphaned" : article.confidence,
      lastCompiled: timestamp,
    };

    const fullPath = path.join(wikiRoot, articlePath);
    fs.writeFileSync(fullPath, serializeArticle(nextArticle));
    articlesByPath.set(articlePath, nextArticle);

    if (remainingSources.length === 0) {
      orphanedPaths.push(articlePath);
    }
  }

  removeSource(deps, sourcePath);
  updateDerivedFiles(
    wikiRoot,
    [...articlesByPath.values()],
    orphanedPaths.length > 0
      ? `${sourcePath}: removed source; orphaned ${orphanedPaths.join(", ")}`
      : `${sourcePath}: removed source`,
  );

  return { orphanedPaths, touchedPaths };
}

function collectAffectedSourcePaths(
  deps: DependencyGraph,
  writtenPaths: string[],
  articles: Article[],
  currentSourcePath: string,
): string[] {
  if (writtenPaths.length === 0) return [];

  const affectedArticlePaths = findAffected(deps, writtenPaths, 1);
  const articlesByPath = new Map(articles.map((article) => [article.path, article]));
  const nextSources = new Set<string>();

  for (const articlePath of affectedArticlePaths) {
    const article = articlesByPath.get(articlePath);
    if (!article) continue;
    for (const sourcePath of article.sources) {
      if (sourcePath !== currentSourcePath) {
        nextSources.add(sourcePath);
      }
    }
  }

  return [...nextSources];
}

export function refreshDerivedFiles(wikiRoot: string, articles: Article[], logMessage: string): void {
  updateDerivedFiles(wikiRoot, articles, logMessage);
}

function updateDerivedFiles(wikiRoot: string, articles: Article[], logMessage: string): void {
  const wikiDir = path.join(wikiRoot, WIKI_DIR);
  fs.mkdirSync(wikiDir, { recursive: true });

  const grouped = groupByType(articles);
  const lines: string[] = [
    "# DreamWiki Index",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Counts",
    `- Total articles: ${articles.length}`,
    `- Entities: ${grouped.entity.length}`,
    `- Concepts: ${grouped.concept.length}`,
    `- Summaries: ${grouped.summary.length}`,
    `- Syntheses: ${grouped.synthesis.length}`,
    "",
    "## Articles",
  ];

  for (const article of [...articles].sort((a, b) => a.title.localeCompare(b.title))) {
    lines.push(
      `- [[${article.title}]] (${article.type}, ${article.confidence}) — ${article.path}`,
    );
  }

  fs.writeFileSync(path.join(wikiRoot, INDEX_PATH), `${lines.join("\n")}\n`);

  const logFile = path.join(wikiRoot, LOG_PATH);
  const entry = [
    `## ${new Date().toISOString()}`,
    "",
    `- ${logMessage}`,
    "",
  ].join("\n");

  fs.appendFileSync(logFile, entry);
}

function parseList(frontmatter: Record<string, unknown>, key: string): string[] {
  const value = frontmatter[key];

  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item : item == null ? "" : String(item)).trim())
      .filter(Boolean);
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }

  return [];
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function groupByType(articles: Article[]): Record<Article["type"], Article[]> {
  return {
    entity: articles.filter((article) => article.type === "entity"),
    concept: articles.filter((article) => article.type === "concept"),
    summary: articles.filter((article) => article.type === "summary"),
    synthesis: articles.filter((article) => article.type === "synthesis"),
  };
}

function sourcesForArticle(deps: DependencyGraph, articlePath: string): string[] {
  return Object.entries(deps.sourceToArticles)
    .filter(([, articlePaths]) => articlePaths.includes(articlePath))
    .map(([sourcePath]) => sourcePath);
}
