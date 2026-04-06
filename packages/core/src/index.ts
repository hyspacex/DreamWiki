export {
  compile,
  prepareCompilation,
  finalizeCompilation,
  recordState,
} from "./compiler.js";
export type {
  CompileOptions,
  PrepareResult,
  FinalizedArticle,
  FinalizeRejection,
  FinalizeResult,
  RecordStateResult,
} from "./compiler.js";
export { DEFAULT_SCHEMA } from "./schema.js";
export { validateLLMOutput, sanitizePath, semanticChecks, extractJSON } from "./validate.js";
export type {
  SemanticCheckOptions,
  SemanticCheckResult,
  RejectedSemanticAction,
} from "./validate.js";
export { createRegistry, registerArticle, resolveActions, slugify, canonicalPath } from "./registry.js";
export { buildIndex, search, extractKeywords } from "./search.js";
export { createDependencyGraph, recordCompilation, findAffected, removeSource } from "./deps.js";
export {
  WIKI_DIR,
  STATE_DIR,
  ensureStateDir,
  walkDir,
  parseArticle,
  serializeArticle,
  loadArticles,
  loadRegistryAndDeps,
  saveRegistryAndDeps,
  loadQueueState,
  saveQueueState,
  ensureAuthToken,
  loadSchema,
  applyCompilationPlan,
  markSourceCompiled,
  handleMissingSource,
  refreshDerivedFiles,
} from "./vault.js";
export { ensureDreamWikiServer } from "./server.js";
export { OllamaProvider } from "./llm/ollama.js";
export { OpenAICompatibleProvider } from "./llm/openai-compat.js";
export { AnthropicProvider } from "./llm/anthropic.js";
export type {
  Article,
  CompilationAction,
  CompilationPlan,
  CompilationResult,
  LLMProvider,
  ChatMessage,
  CompletionOptions,
  DependencyGraph,
  ArticleRegistry,
  WikiState,
} from "./types.js";
export type {
  QueueItem,
  FailedQueueItem,
  QueueState,
  ApplyPlanResult,
} from "./vault.js";
export type {
  DreamWikiServerConfig,
  DreamWikiServerHandle,
} from "./server.js";
