import AjvModule from "ajv";
import path from "node:path";
import type { CompilationAction } from "./types.js";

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

  // Find the first [ and last ] for array extraction
  const firstBracket = text.indexOf("[");
  const lastBracket = text.lastIndexOf("]");
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    text = text.slice(firstBracket, lastBracket + 1);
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
    // Try to handle truncated JSON by closing open structures
    try {
      const fixed = jsonStr + "]}";
      parsed = JSON.parse(fixed);
      warnings.push("JSON appeared truncated, attempted recovery");
    } catch {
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

/**
 * Check for semantic issues like near-duplicates or regurgitation.
 */
export function semanticChecks(
  actions: CompilationAction[],
  sourceText: string,
  existingArticles: Map<string, string>,
): string[] {
  const warnings: string[] = [];

  for (const action of actions) {
    // Word count regression on updates
    if (action.action === "update") {
      const existing = existingArticles.get(action.path);
      if (existing) {
        const oldWords = existing.split(/\s+/).length;
        const newWords = action.content.split(/\s+/).length;
        if (newWords < oldWords * 0.7) {
          warnings.push(
            `"${action.title}" shrank from ${oldWords} to ${newWords} words — possible information loss`,
          );
        }
      }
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

  return warnings;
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
