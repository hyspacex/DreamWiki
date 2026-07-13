import fs from "node:fs";
import path from "node:path";
import { recordCompilation } from "./deps.js";
import { buildIndex, search } from "./search.js";
import { DEFAULT_SCHEMA } from "./schema.js";
import { resolveActions } from "./registry.js";
import {
  loadArticles,
  loadRegistryAndDeps,
  loadSchema,
  refreshDerivedFiles,
  saveRegistryAndDeps,
  serializeArticle,
} from "./vault.js";
import {
  semanticChecks,
  validateLLMOutput,
  type RejectedSemanticAction,
} from "./validate.js";
import type {
  Article,
  ArticleRegistry,
  ChatMessage,
  CompilationAction,
  CompilationPlan,
  DependencyGraph,
  LLMProvider,
} from "./types.js";

export interface CompileOptions {
  schema?: string;
  maxRelatedArticles?: number;
  wikiRoot: string;
  registry: ArticleRegistry;
}

export interface PrepareResult {
  sourcePath: string;
  systemPrompt: string;
  userPrompt: string;
  registrySnapshot: ArticleRegistry;
  depsSnapshot: DependencyGraph;
  existingArticles: Array<{ path: string; content: string; wordCount: number }>;
  relatedArticles: Array<Article & { wordCount: number }>;
  timestamp: string;
}

export interface FinalizedArticle {
  path: string;
  action: CompilationAction["action"];
  title: string;
  type: CompilationAction["type"];
  wordCount: number;
  serializedMarkdown: string;
}

export interface FinalizeRejection {
  path: string;
  title: string;
  reason: string;
}

export interface FinalizeResult {
  sourcePath: string;
  accepted: FinalizedArticle[];
  acceptedPaths: string[];
  rejected: FinalizeRejection[];
  warnings: string[];
  updatedRegistry: ArticleRegistry;
  timestamp: string;
}

export interface RecordStateResult {
  sourcePath: string;
  recordedPaths: string[];
  missingPaths: string[];
  timestamp: string;
}

interface PlanBuildResult {
  plan: CompilationPlan;
  rejected: RejectedSemanticAction[];
}

interface ProcessedLLMOutput {
  validation: ReturnType<typeof validateLLMOutput>;
  build: PlanBuildResult;
}

/**
 * Compile a source document against existing wiki articles.
 * Returns a plan of actions (create/update) without writing anything.
 */
export async function compile(
  provider: LLMProvider,
  sourceText: string,
  sourcePath: string,
  existingArticles: Article[],
  options: CompileOptions,
): Promise<CompilationPlan> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  const relatedArticles = findRelatedArticles(
    sourceText,
    existingArticles,
    options.maxRelatedArticles ?? 10,
  );
  const messages = buildPrompt(schema, sourceText, sourcePath, relatedArticles);
  const warnings: string[] = [];

  let raw: string;
  try {
    raw = await provider.complete(messages, {
      jsonMode: true,
      temperature: 0.3,
      maxTokens: 16384,
    });
  } catch (err) {
    return {
      sourcePath,
      actions: [],
      warnings: [`LLM call failed: ${err instanceof Error ? err.message : String(err)}`],
      timestamp: new Date().toISOString(),
    };
  }

  const processed = processLLMOutput(
    raw,
    sourcePath,
    sourceText,
    existingArticles,
    options,
    warnings,
  );

  if (
    processed.validation.invalid.length > 0 &&
    processed.validation.valid.length === 0 &&
    raw.trim().length > 0
  ) {
    warnings.push("All actions invalid, attempting correction...");
    const corrected = await retryWithCorrection(provider, messages, raw);
    if (corrected) {
      const retried = processLLMOutput(
        corrected,
        sourcePath,
        sourceText,
        existingArticles,
        options,
        warnings,
      );
      if (retried.validation.valid.length > 0) {
        warnings.push("Correction succeeded");
        return retried.build.plan;
      }
    }
    warnings.push("Correction failed — no valid actions produced");
  }

  return processed.build.plan;
}

export function prepareCompilation(
  wikiRoot: string,
  sourcePath: string,
  options: Pick<CompileOptions, "schema" | "maxRelatedArticles"> = {},
): PrepareResult {
  const normalizedWikiRoot = path.resolve(wikiRoot);
  const resolvedSourcePath = normalizeSourcePath(normalizedWikiRoot, sourcePath);
  const sourceText = readUtf8File(resolvedSourcePath.fullPath);
  const existingArticles = loadArticles(normalizedWikiRoot);
  const { registry, deps } = loadRegistryAndDeps(normalizedWikiRoot);
  const schema = options.schema ?? loadSchema(normalizedWikiRoot);
  const relatedArticles = findRelatedArticles(
    sourceText,
    existingArticles,
    options.maxRelatedArticles ?? 10,
  );
  const messages = buildPrompt(
    schema,
    sourceText,
    resolvedSourcePath.relativePath,
    relatedArticles,
  );

  return {
    sourcePath: resolvedSourcePath.relativePath,
    systemPrompt: messages[0]?.content ?? "",
    userPrompt: messages[1]?.content ?? "",
    registrySnapshot: cloneRegistry(registry),
    depsSnapshot: cloneDeps(deps),
    existingArticles: existingArticles.map((article) => ({
      path: article.path,
      content: article.content,
      wordCount: countWords(article.content),
    })),
    relatedArticles: relatedArticles.map((article) => ({
      ...article,
      wordCount: countWords(article.content),
    })),
    timestamp: new Date().toISOString(),
  };
}

export function finalizeCompilation(
  llmOutputPath: string,
  wikiRoot: string,
  sourcePath: string,
  options: Pick<CompileOptions, "schema" | "maxRelatedArticles"> = {},
): FinalizeResult {
  const normalizedWikiRoot = path.resolve(wikiRoot);
  const resolvedSourcePath = normalizeSourcePath(normalizedWikiRoot, sourcePath);
  const raw = readLLMOutput(llmOutputPath);
  const sourceText = readUtf8File(resolvedSourcePath.fullPath);
  const existingArticles = loadArticles(normalizedWikiRoot);
  const { registry, deps } = loadRegistryAndDeps(normalizedWikiRoot);
  const workingRegistry = cloneRegistry(registry);
  const warnings: string[] = [];
  const processed = processLLMOutput(
    raw,
    resolvedSourcePath.relativePath,
    sourceText,
    existingArticles,
    {
      wikiRoot: normalizedWikiRoot,
      registry: workingRegistry,
      schema: options.schema ?? loadSchema(normalizedWikiRoot),
      maxRelatedArticles: options.maxRelatedArticles,
    },
    warnings,
  );

  if (
    processed.validation.invalid.length > 0 &&
    processed.validation.valid.length === 0 &&
    raw.trim().length > 0
  ) {
    throw new Error(processed.validation.invalid[0]?.errors[0] ?? "No valid compilation actions found");
  }

  const existingByPath = new Map(existingArticles.map((article) => [article.path, article]));
  const timestamp = new Date().toISOString();
  const accepted = processed.build.plan.actions.map((action) => {
    const existing = existingByPath.get(action.path);
    const serializedArticle: Article = {
      path: action.path,
      title: action.title,
      type: action.type,
      content: action.content,
      tags: unique(action.tags),
      confidence: action.confidence,
      related: unique(action.related),
      sources: unique([
        ...collectSourcesForArticle(deps, action.path),
        ...(existing?.sources ?? []),
        resolvedSourcePath.relativePath,
      ]),
      lastCompiled: timestamp,
    };

    return {
      path: action.path,
      action: action.action,
      title: action.title,
      type: action.type,
      wordCount: countWords(action.content),
      serializedMarkdown: serializeArticle(serializedArticle),
    };
  });

  return {
    sourcePath: resolvedSourcePath.relativePath,
    accepted,
    acceptedPaths: accepted.map((article) => article.path),
    rejected: processed.build.rejected.map(({ action, reason }) => ({
      path: action.path,
      title: action.title,
      reason,
    })),
    warnings: processed.build.plan.warnings,
    updatedRegistry: workingRegistry,
    timestamp,
  };
}

export function recordState(
  wikiRoot: string,
  sourcePath: string,
  acceptedPaths: string[],
  updatedRegistry: ArticleRegistry,
): RecordStateResult {
  const normalizedWikiRoot = path.resolve(wikiRoot);
  const resolvedSourcePath = normalizeSourcePath(normalizedWikiRoot, sourcePath);
  const normalizedAcceptedPaths = unique(
    acceptedPaths.map((articlePath) => normalizeArticlePath(normalizedWikiRoot, articlePath)),
  );
  const { deps } = loadRegistryAndDeps(normalizedWikiRoot);
  const articles = loadArticles(normalizedWikiRoot);
  const acceptedSet = new Set(normalizedAcceptedPaths);
  const articlesByPath = new Map(articles.map((article) => [article.path, article]));
  const missingPaths = normalizedAcceptedPaths.filter((articlePath) => !articlesByPath.has(articlePath));

  if (missingPaths.length > 0) {
    throw new Error(`Accepted article files are missing on disk: ${missingPaths.join(", ")}`);
  }

  const syntheticActions = normalizedAcceptedPaths
    .map((articlePath) => articlesByPath.get(articlePath))
    .filter((article): article is Article => article !== undefined)
    .map((article) => ({
      action: "update" as const,
      path: article.path,
      title: article.title,
      type: article.type,
      content: article.content,
      tags: article.tags,
      confidence: article.confidence === "orphaned" ? "medium" : article.confidence,
      related: article.related,
      reason: "record-state",
    }));

  recordCompilation(deps, resolvedSourcePath.relativePath, syntheticActions, articles);
  saveRegistryAndDeps(normalizedWikiRoot, updatedRegistry, deps);
  refreshDerivedFiles(
    normalizedWikiRoot,
    articles,
    normalizedAcceptedPaths.length === 0
      ? `${resolvedSourcePath.relativePath}: no article changes`
      : `${resolvedSourcePath.relativePath}: ${normalizedAcceptedPaths.length} article(s) written`,
  );

  return {
    sourcePath: resolvedSourcePath.relativePath,
    recordedPaths: normalizedAcceptedPaths,
    missingPaths: [],
    timestamp: new Date().toISOString(),
  };
}

function processLLMOutput(
  raw: string,
  sourcePath: string,
  sourceText: string,
  existingArticles: Article[],
  options: CompileOptions,
  warnings: string[],
): ProcessedLLMOutput {
  const validation = validateLLMOutput(raw, options.wikiRoot);
  warnings.push(...validation.warnings);

  for (const invalid of validation.invalid) {
    warnings.push(`Invalid action: ${invalid.errors.join(", ")}`);
  }

  return {
    validation,
    build: buildPlan(sourcePath, validation.valid, sourceText, existingArticles, options, warnings),
  };
}

function buildPlan(
  sourcePath: string,
  actions: CompilationAction[],
  sourceText: string,
  existingArticles: Article[],
  options: CompileOptions,
  warnings: string[],
): PlanBuildResult {
  const resolved = resolveActions(options.registry, actions);
  const existingContent = new Map(existingArticles.map((article) => [article.path, article]));
  const { warnings: semanticWarnings, rejected } = semanticChecks(
    resolved,
    sourceText,
    existingContent,
  );
  warnings.push(...semanticWarnings);

  const rejectedPaths = new Set(rejected.map(({ action }) => action.path));
  const accepted = resolved.filter((action) => !rejectedPaths.has(action.path));

  return {
    plan: {
      sourcePath,
      actions: accepted,
      warnings,
      timestamp: new Date().toISOString(),
    },
    rejected,
  };
}

function findRelatedArticles(
  sourceText: string,
  existingArticles: Article[],
  maxRelatedArticles: number,
): Article[] {
  if (existingArticles.length === 0) {
    return [];
  }

  const index = buildIndex(existingArticles);
  const results = search(index, sourceText, maxRelatedArticles);
  return results
    .map((result) => existingArticles.find((article) => article.path === result.path))
    .filter((article): article is Article => article !== undefined);
}

const FULL_CONTEXT_ARTICLES = 3;

function buildPrompt(
  schema: string,
  sourceText: string,
  sourcePath: string,
  relatedArticles: Article[],
): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: schema }];
  let userContent = `## New Source: ${sourcePath}\n\n${sourceText}`;

  if (relatedArticles.length > 0) {
    userContent += "\n\n---\n\n## Existing Wiki Articles (for context)\n\n";
    relatedArticles.forEach((article, index) => {
      userContent += `### ${article.title} (${article.path})\n`;
      userContent += `Type: ${article.type} | Confidence: ${article.confidence}\n`;
      userContent += `Tags: ${article.tags.join(", ")}\n\n`;
      if (index < FULL_CONTEXT_ARTICLES) {
        userContent += `${article.content}\n\n---\n\n`;
      } else {
        const lead = article.content.split(/\n\s*\n/)[0] ?? "";
        userContent += `${lead}\n\n_(Lead paragraph only. Read the full article at its path before deciding whether to update it.)_\n\n---\n\n`;
      }
    });
  }

  messages.push({ role: "user", content: userContent });
  return messages;
}

async function retryWithCorrection(
  provider: LLMProvider,
  originalMessages: ChatMessage[],
  badOutput: string,
): Promise<string | null> {
  try {
    const messages: ChatMessage[] = [
      ...originalMessages,
      { role: "assistant", content: badOutput },
      {
        role: "user",
        content:
          "Your previous response was not valid JSON. Please return ONLY a JSON array of action objects as specified in the schema. No explanation, no markdown fences, just the JSON array.",
      },
    ];
    return await provider.complete(messages, { jsonMode: true, temperature: 0.1 });
  } catch {
    return null;
  }
}

function readUtf8File(filePath: string): string {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  return fs.readFileSync(filePath, "utf-8");
}

function readLLMOutput(llmOutputPath: string): string {
  if (!fs.existsSync(llmOutputPath)) {
    throw new Error(`LLM output file not found: ${llmOutputPath}`);
  }

  const size = fs.statSync(llmOutputPath).size;
  if (size > 2 * 1024 * 1024) {
    throw new Error(`LLM output file is too large (${size} bytes)`);
  }

  const raw = fs.readFileSync(llmOutputPath, "utf-8").trim();
  if (!raw) {
    throw new Error("LLM output file is empty");
  }

  return raw;
}

function normalizeSourcePath(
  wikiRoot: string,
  sourcePath: string,
): { fullPath: string; relativePath: string } {
  const fullPath = path.resolve(wikiRoot, sourcePath);
  const resolvedWikiRoot = path.resolve(wikiRoot);
  if (!isWithinRoot(fullPath, resolvedWikiRoot)) {
    throw new Error(`Source path must stay within wiki root: ${sourcePath}`);
  }

  return {
    fullPath,
    relativePath: path.relative(resolvedWikiRoot, fullPath).replace(/\\/g, "/"),
  };
}

function normalizeArticlePath(wikiRoot: string, articlePath: string): string {
  const normalized = articlePath.replace(/\\/g, "/");
  if (normalized.startsWith("DreamWiki/")) {
    return normalized;
  }

  const fullPath = path.resolve(wikiRoot, articlePath);
  if (!isWithinRoot(fullPath, wikiRoot)) {
    throw new Error(`Article path must stay within wiki root: ${articlePath}`);
  }

  const relativePath = path.relative(wikiRoot, fullPath).replace(/\\/g, "/");
  if (!relativePath.startsWith("DreamWiki/")) {
    throw new Error(`Article path must stay within DreamWiki/: ${articlePath}`);
  }

  return relativePath;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  return candidatePath === rootPath || candidatePath.startsWith(rootPath + path.sep);
}

function collectSourcesForArticle(deps: DependencyGraph, articlePath: string): string[] {
  return Object.entries(deps.sourceToArticles)
    .filter(([, articlePaths]) => articlePaths.includes(articlePath))
    .map(([sourcePath]) => sourcePath);
}

function cloneRegistry(registry: ArticleRegistry): ArticleRegistry {
  return JSON.parse(JSON.stringify(registry)) as ArticleRegistry;
}

function cloneDeps(deps: DependencyGraph): DependencyGraph {
  return JSON.parse(JSON.stringify(deps)) as DependencyGraph;
}

function countWords(content: string): number {
  return content.trim().split(/\s+/).filter(Boolean).length;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
