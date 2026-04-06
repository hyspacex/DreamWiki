import AjvModule from "ajv";
import path from "node:path";
import type { Article, CompilationAction } from "./types.js";

const Ajv = AjvModule.default ?? AjvModule;
const ajv = new Ajv({ allErrors: true });

const actionSchema = {
  type: "object",
  required: ["action", "path", "title", "type", "content", "tags", "confidence", "related"],
  properties: {
    action: { type: "string", enum: ["create", "update"] },
    path: { type: "string", minLength: 1 },
    title: { type: "string", minLength: 1 },
    type: { type: "string", enum: ["entity", "concept", "summary", "synthesis"] },
    content: { type: "string", minLength: 1 },
    tags: { type: "array", items: { type: "string" } },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    related: { type: "array", items: { type: "string" } },
    reason: { type: "string" },
  },
  additionalProperties: false,
};

const responseSchema = {
  type: "array",
  items: actionSchema,
  minItems: 0,
};

const validateResponse = ajv.compile(responseSchema);

export interface ValidationResult {
  valid: CompilationAction[];
  invalid: Array<{ entry: unknown; errors: string[] }>;
  warnings: string[];
}

/**
 * Extract JSON from raw LLM output that may include markdown fences,
 * preamble text, or other noise.
 */
export function extractJSON(raw: string): string {
  let text = raw.trim();

  // Strip markdown fences — use greedy match to handle large content
  const fenceStart = text.indexOf("```");
  if (fenceStart !== -1) {
    const afterFence = text.indexOf("\n", fenceStart);
    const fenceEnd = text.lastIndexOf("```");
    if (afterFence !== -1 && fenceEnd > afterFence) {
      text = text.slice(afterFence + 1, fenceEnd).trim();
    }
  }

  const firstArray = text.indexOf("[");
  const firstObject = text.indexOf("{");
  const starts = [firstArray, firstObject].filter((index) => index >= 0);
  if (starts.length > 0) {
    text = text.slice(Math.min(...starts));
  }

  const lastArray = text.lastIndexOf("]");
  const lastObject = text.lastIndexOf("}");
  const end = Math.max(lastArray, lastObject);
  if (end >= 0) {
    text = text.slice(0, end + 1);
  }

  return text;
}

/**
 * Validate and sanitize a path from LLM output.
 * Returns null if the path is unsafe.
 */
export function sanitizePath(articlePath: string, wikiRoot: string): string | null {
  // Normalize to forward slashes
  const normalized = articlePath.replace(/\\/g, "/");

  // Must start with DreamWiki/
  if (!normalized.startsWith("DreamWiki/")) {
    return null;
  }

  // Resolve against wiki root and check it stays within bounds
  const resolved = path.resolve(wikiRoot, normalized);
  const expectedPrefix = path.resolve(wikiRoot, "DreamWiki");
  if (!resolved.startsWith(expectedPrefix + path.sep) && resolved !== expectedPrefix) {
    return null;
  }

  // No path traversal sequences
  if (normalized.includes("..") || normalized.includes("~")) {
    return null;
  }

  return normalized;
}

/**
 * Parse and validate raw LLM output into compilation actions.
 */
export function validateLLMOutput(raw: string, wikiRoot: string): ValidationResult {
  const warnings: string[] = [];
  const invalid: ValidationResult["invalid"] = [];

  // Extract JSON from potentially noisy output
  const jsonStr = extractJSON(raw);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    const recovered = recoverJSONString(jsonStr);
    if (recovered) {
      try {
        parsed = JSON.parse(recovered);
        warnings.push("JSON appeared truncated, attempted recovery");
      } catch {
        return { valid: [], invalid: [{ entry: raw.slice(0, 200), errors: ["Failed to parse JSON"] }], warnings };
      }
    } else {
      return { valid: [], invalid: [{ entry: raw.slice(0, 200), errors: ["Failed to parse JSON"] }], warnings };
    }
  }

  // Handle common wrong shapes
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    // LLM returned an object instead of array — check for common wrappers
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.articles)) {
      parsed = obj.articles;
      warnings.push("Unwrapped 'articles' key from response object");
    } else if (Array.isArray(obj.actions)) {
      parsed = obj.actions;
      warnings.push("Unwrapped 'actions' key from response object");
    } else {
      // Single action wrapped in object? Try as array of one
      parsed = [parsed];
      warnings.push("Wrapped single object response in array");
    }
  }

  if (!Array.isArray(parsed)) {
    return { valid: [], invalid: [{ entry: parsed, errors: ["Response is not a JSON array"] }], warnings };
  }

  // Empty array is valid (source may not produce any new articles)
  if (parsed.length === 0) {
    return { valid: [], invalid: [], warnings: ["LLM returned empty array — no articles generated"] };
  }

  const valid: CompilationAction[] = [];

  for (const entry of parsed) {
    if (!validateResponse([entry])) {
      const errors = validateResponse.errors?.map((e: { instancePath?: string; message?: string }) => `${e.instancePath} ${e.message}`) ?? ["Unknown validation error"];
      invalid.push({ entry, errors });
      continue;
    }

    const action = entry as CompilationAction;

    // Sanitize path
    const safePath = sanitizePath(action.path, wikiRoot);
    if (!safePath) {
      invalid.push({ entry, errors: [`Unsafe path: ${action.path}`] });
      continue;
    }

    // Semantic checks
    if (action.content.length < 50) {
      warnings.push(`Article "${action.title}" has very short content (${action.content.length} chars)`);
    }

    if (action.action === "update" && !action.reason) {
      warnings.push(`Update to "${action.title}" has no reason specified`);
    }

    valid.push({ ...action, path: safePath });
  }

  return { valid, invalid, warnings };
}

export interface SemanticCheckOptions {
  /** Minimum ratio of new/old word count before an update is rejected (default: 0.8) */
  minWordRatio?: number;
  /** Maximum number of tags per article (default: 20) */
  maxTags?: number;
  /** Maximum number of sources that can contribute to a single article (default: 25) */
  maxSourcesPerArticle?: number;
}

export interface RejectedSemanticAction {
  action: CompilationAction;
  reason: string;
}

export interface SemanticCheckResult {
  warnings: string[];
  rejected: RejectedSemanticAction[];
}

/**
 * Check for semantic issues like near-duplicates, regurgitation, or content shrinkage.
 * Returns both warnings and rejected actions.
 */
export function semanticChecks(
  actions: CompilationAction[],
  sourceText: string,
  existingArticles: Map<string, Pick<Article, "content" | "sources">>,
  options?: SemanticCheckOptions,
): SemanticCheckResult {
  const warnings: string[] = [];
  const rejected: RejectedSemanticAction[] = [];
  const minWordRatio = options?.minWordRatio ?? 0.8;
  const maxTags = options?.maxTags ?? 20;
  const maxSourcesPerArticle = options?.maxSourcesPerArticle ?? 25;

  for (const action of actions) {
    const existing = existingArticles.get(action.path);

    if (action.action === "update" && existing) {
      if (existing.sources.length >= maxSourcesPerArticle) {
        const reason = `article already has ${existing.sources.length} sources (limit ${maxSourcesPerArticle})`;
        warnings.push(`REJECTED "${action.title}": ${reason}`);
        rejected.push({ action, reason });
        continue;
      }

      // Word count regression on updates — REJECT, don't just warn
      if (existing.content.trim().length > 0) {
        const oldWords = existing.content.split(/\s+/).length;
        const newWords = action.content.split(/\s+/).length;
        if (newWords < oldWords * minWordRatio) {
          const reason = `shrank from ${oldWords} to ${newWords} words (${Math.round((newWords / oldWords) * 100)}% of original, threshold ${Math.round(minWordRatio * 100)}%)`;
          warnings.push(`REJECTED "${action.title}": ${reason}`);
          rejected.push({ action, reason });
          continue;
        }
      }
    }

    // Enforce tag limits
    if (action.tags.length > maxTags) {
      const originalCount = action.tags.length;
      action.tags = action.tags.slice(0, maxTags);
      warnings.push(`"${action.title}" had ${originalCount} tags, trimmed to ${maxTags}`);
    }

    // Source text regurgitation (Jaccard similarity on 3-grams)
    const sourceGrams = ngrams(sourceText, 3);
    const contentGrams = ngrams(action.content, 3);
    const overlap = jaccardSimilarity(sourceGrams, contentGrams);
    if (overlap > 0.6) {
      warnings.push(
        `"${action.title}" has ${Math.round(overlap * 100)}% 3-gram overlap with source — may be regurgitation`,
      );
    }

    // Near-duplicate detection across actions
    for (const other of actions) {
      if (other === action) continue;
      const aGrams = ngrams(action.content, 3);
      const bGrams = ngrams(other.content, 3);
      const sim = jaccardSimilarity(aGrams, bGrams);
      if (sim > 0.5) {
        warnings.push(`"${action.title}" and "${other.title}" are ${Math.round(sim * 100)}% similar — possible duplicates`);
      }
    }
  }

  return { warnings, rejected };
}

function recoverJSONString(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let recovered = "";
  const closers: string[] = [];
  let inString = false;
  let escape = false;

  for (const char of trimmed) {
    recovered += char;

    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }

      if (char === "\\") {
        escape = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }

    if (char === "\"") {
      inString = true;
      continue;
    }

    if (char === "{") {
      closers.push("}");
      continue;
    }

    if (char === "[") {
      closers.push("]");
      continue;
    }

    if (char === "}" || char === "]") {
      if (closers[closers.length - 1] === char) {
        closers.pop();
      }
    }
  }

  if (inString) {
    recovered += "\"";
  }

  recovered = recovered.replace(/,\s*$/u, "");
  while (closers.length > 0) {
    recovered += closers.pop();
  }

  return recovered.replace(/,\s*([}\]])/gu, "$1");
}

function ngrams(text: string, n: number): Set<string> {
  const words = text.toLowerCase().split(/\s+/);
  const grams = new Set<string>();
  for (let i = 0; i <= words.length - n; i++) {
    grams.add(words.slice(i, i + n).join(" "));
  }
  return grams;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  return intersection / (a.size + b.size - intersection);
}
