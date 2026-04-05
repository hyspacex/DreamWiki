import type { ArticleRegistry, CompilationAction } from "./types.js";

/**
 * Generate a deterministic slug from a title.
 */
export function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

/**
 * Build the canonical path for an article given its type and title.
 */
export function canonicalPath(type: string, title: string): string {
  return `DreamWiki/${type}/${slugify(title)}.md`;
}

/**
 * Load a registry from disk (JSON file).
 */
export function createRegistry(): ArticleRegistry {
  return { slugs: {}, aliases: {} };
}

/**
 * Register an article and return its canonical path.
 * If a similar title already exists (alias match), returns the existing path.
 */
export function registerArticle(
  registry: ArticleRegistry,
  title: string,
  type: string,
  proposedPath?: string,
): string {
  const slug = slugify(title);
  const key = `${type}:${slug}`;

  // Check if this slug already exists
  if (registry.slugs[key]) {
    return registry.slugs[key];
  }

  // Check aliases
  if (registry.aliases[key]) {
    return registry.slugs[registry.aliases[key]];
  }

  // New article — register it
  const articlePath = proposedPath ?? canonicalPath(type, title);
  registry.slugs[key] = articlePath;

  // Register common aliases (lowercase, no punctuation)
  const simpleKey = `${type}:${title.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  if (simpleKey !== key) {
    registry.aliases[simpleKey] = key;
  }

  return articlePath;
}

/**
 * Resolve actions through the registry to prevent duplicate articles.
 * If two actions create articles with similar titles, they get merged to the same path.
 */
export function resolveActions(
  registry: ArticleRegistry,
  actions: CompilationAction[],
): CompilationAction[] {
  const resolved = new Map<string, CompilationAction>();

  for (const action of actions) {
    const resolvedPath = registerArticle(registry, action.title, action.type, action.path);
    const mapped = resolvedPath !== action.path
      ? { ...action, path: resolvedPath, action: "update" as const, reason: action.reason ?? `Merged with existing article at ${resolvedPath}` }
      : action;

    const existing = resolved.get(mapped.path);
    if (existing) {
      // Merge: combine content, keep the longer/later version, union tags
      resolved.set(mapped.path, {
        ...existing,
        action: "update" as const,
        content: existing.content + "\n\n" + mapped.content,
        tags: [...new Set([...existing.tags, ...mapped.tags])],
        related: [...new Set([...existing.related, ...mapped.related])],
        reason: `Merged ${actions.filter((a) => registerArticle(registry, a.title, a.type, a.path) === mapped.path).length} actions targeting same article`,
      });
    } else {
      resolved.set(mapped.path, mapped);
    }
  }

  return [...resolved.values()];
}
