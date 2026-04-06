import type { Article, DependencyGraph, CompilationAction } from "./types.js";

export function createDependencyGraph(): DependencyGraph {
  return {
    sourceToArticles: {},
    articleToArticles: {},
    lastCompiled: {},
  };
}

/**
 * Record that a source produced a set of articles.
 * Merges new article paths with existing ones (non-lossy).
 */
export function recordCompilation(
  deps: DependencyGraph,
  sourcePath: string,
  actions: CompilationAction[],
  knownArticles: Array<Pick<Article, "path" | "title">> = [],
): void {
  const newArticlePaths = actions.map((a) => a.path);
  const existing = deps.sourceToArticles[sourcePath] ?? [];
  deps.sourceToArticles[sourcePath] = [...new Set([...existing, ...newArticlePaths])];
  deps.lastCompiled[sourcePath] = new Date().toISOString();

  const titleToPath = new Map<string, string>();
  for (const article of knownArticles) {
    titleToPath.set(normalizeKey(article.title), article.path);
  }
  for (const action of actions) {
    titleToPath.set(normalizeKey(action.title), action.path);
  }

  // Track article-to-article dependencies based on wikilinks in content.
  for (const action of actions) {
    const linkedPaths = [...new Set(
      extractWikilinks(action.content)
        .map((link) => titleToPath.get(normalizeKey(link)))
        .filter((p): p is string => p !== undefined),
    )];

    if (linkedPaths.length === 0) {
      delete deps.articleToArticles[action.path];
      continue;
    }

    deps.articleToArticles[action.path] = linkedPaths;
  }
}

/**
 * Find articles that should be recompiled after an article is updated.
 * Returns paths with max depth of 2.
 */
export function findAffected(
  deps: DependencyGraph,
  updatedPaths: string[],
  maxDepth: number = 2,
): string[] {
  const affected = new Set<string>();
  const visited = new Set<string>(updatedPaths);

  let frontier = new Set(updatedPaths);

  for (let depth = 0; depth < maxDepth; depth++) {
    const nextFrontier = new Set<string>();

    for (const [articlePath, linkedArticles] of Object.entries(deps.articleToArticles)) {
      if (visited.has(articlePath)) continue;

      for (const linked of linkedArticles) {
        if (frontier.has(linked)) {
          affected.add(articlePath);
          nextFrontier.add(articlePath);
          visited.add(articlePath);
          break;
        }
      }
    }

    frontier = nextFrontier;
    if (frontier.size === 0) break;
  }

  return [...affected];
}

/**
 * Remove a source from the dependency graph.
 * Returns article paths that are now orphaned (zero sources).
 */
export function removeSource(deps: DependencyGraph, sourcePath: string): string[] {
  const articles = deps.sourceToArticles[sourcePath] ?? [];
  delete deps.sourceToArticles[sourcePath];
  delete deps.lastCompiled[sourcePath];

  // Find articles that have no remaining sources
  const orphaned: string[] = [];
  for (const articlePath of articles) {
    const hasOtherSource = Object.entries(deps.sourceToArticles).some(
      ([, paths]) => paths.includes(articlePath),
    );
    if (!hasOtherSource) {
      orphaned.push(articlePath);
    }
  }

  return orphaned;
}

function extractWikilinks(content: string): string[] {
  const matches = content.matchAll(/\[\[([^\]]+)\]\]/g);
  return [...matches].map((m) => m[1].split("|")[0].split("#")[0].trim());
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}
