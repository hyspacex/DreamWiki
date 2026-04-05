import type { Article, ChatMessage, CompilationAction, CompilationPlan, LLMProvider } from "./types.js";
import { DEFAULT_SCHEMA } from "./schema.js";
import { validateLLMOutput, semanticChecks } from "./validate.js";
import { resolveActions } from "./registry.js";
import { buildIndex, search } from "./search.js";
import type { ArticleRegistry } from "./types.js";

export interface CompileOptions {
  schema?: string;
  maxRelatedArticles?: number;
  wikiRoot: string;
  registry: ArticleRegistry;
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
  const maxRelated = options.maxRelatedArticles ?? 10;
  const warnings: string[] = [];

  // Find related articles using BM25
  let relatedArticles: Article[] = [];
  if (existingArticles.length > 0) {
    const index = buildIndex(existingArticles);
    const results = search(index, sourceText, maxRelated);
    relatedArticles = results
      .map((r) => existingArticles.find((a) => a.path === r.path))
      .filter((a): a is Article => a !== undefined);
  }

  // Build the prompt
  const messages = buildPrompt(schema, sourceText, sourcePath, relatedArticles);

  // Call the LLM
  let raw: string;
  try {
    raw = await provider.complete(messages, { jsonMode: true, temperature: 0.3, maxTokens: 16384 });
  } catch (err) {
    return {
      sourcePath,
      actions: [],
      warnings: [`LLM call failed: ${err instanceof Error ? err.message : String(err)}`],
      timestamp: new Date().toISOString(),
    };
  }

  // Validate and parse response
  const validation = validateLLMOutput(raw, options.wikiRoot);
  warnings.push(...validation.warnings);

  if (validation.invalid.length > 0) {
    for (const inv of validation.invalid) {
      warnings.push(`Invalid action: ${inv.errors.join(", ")}`);
    }

    // If ALL actions are invalid and we have raw output, try a correction prompt
    if (validation.valid.length === 0 && raw.trim().length > 0) {
      warnings.push("All actions invalid, attempting correction...");
      const corrected = await retryWithCorrection(provider, messages, raw);
      if (corrected) {
        const retryValidation = validateLLMOutput(corrected, options.wikiRoot);
        warnings.push(...retryValidation.warnings);
        if (retryValidation.valid.length > 0) {
          warnings.push("Correction succeeded");
          return buildPlan(sourcePath, retryValidation.valid, sourceText, existingArticles, options, warnings);
        }
      }
      warnings.push("Correction failed — no valid actions produced");
    }
  }

  return buildPlan(sourcePath, validation.valid, sourceText, existingArticles, options, warnings);
}

function buildPlan(
  sourcePath: string,
  actions: CompilationAction[],
  sourceText: string,
  existingArticles: Article[],
  options: CompileOptions,
  warnings: string[],
): CompilationPlan {
  // Resolve through registry to prevent duplicates
  const resolved = resolveActions(options.registry, actions);

  // Run semantic checks
  const existingContent = new Map(existingArticles.map((a) => [a.path, a.content]));
  const semanticWarnings = semanticChecks(resolved, sourceText, existingContent);
  warnings.push(...semanticWarnings);

  return {
    sourcePath,
    actions: resolved,
    warnings,
    timestamp: new Date().toISOString(),
  };
}

function buildPrompt(
  schema: string,
  sourceText: string,
  sourcePath: string,
  relatedArticles: Article[],
): ChatMessage[] {
  const messages: ChatMessage[] = [
    { role: "system", content: schema },
  ];

  // Source content as user message (defense against prompt injection)
  let userContent = `## New Source: ${sourcePath}\n\n${sourceText}`;

  if (relatedArticles.length > 0) {
    userContent += "\n\n---\n\n## Existing Wiki Articles (for context)\n\n";
    for (const article of relatedArticles) {
      userContent += `### ${article.title} (${article.path})\n`;
      userContent += `Type: ${article.type} | Confidence: ${article.confidence}\n`;
      userContent += `Tags: ${article.tags.join(", ")}\n\n`;
      userContent += article.content + "\n\n---\n\n";
    }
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
