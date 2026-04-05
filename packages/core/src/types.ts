export interface Article {
  path: string;
  title: string;
  type: "entity" | "concept" | "summary" | "synthesis";
  content: string;
  tags: string[];
  confidence: "high" | "medium" | "low" | "orphaned";
  related: string[];
  sources: string[];
  lastCompiled: string;
}

export interface CompilationAction {
  action: "create" | "update";
  path: string;
  title: string;
  type: "entity" | "concept" | "summary" | "synthesis";
  content: string;
  tags: string[];
  confidence: "high" | "medium" | "low";
  related: string[];
  reason?: string;
}

export interface CompilationPlan {
  sourcePath: string;
  actions: CompilationAction[];
  warnings: string[];
  timestamp: string;
}

export interface CompilationResult {
  plan: CompilationPlan;
  applied: boolean;
  filesWritten: string[];
}

export interface LLMProvider {
  complete(messages: ChatMessage[], options?: CompletionOptions): Promise<string>;
  isAvailable(): Promise<boolean>;
  name: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompletionOptions {
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
}

export interface DependencyGraph {
  sourceToArticles: Record<string, string[]>;
  articleToArticles: Record<string, string[]>;
  lastCompiled: Record<string, string>;
}

export interface ArticleRegistry {
  slugs: Record<string, string>; // canonical slug -> path
  aliases: Record<string, string>; // alias -> canonical slug
}

export interface WikiState {
  articles: Map<string, Article>;
  deps: DependencyGraph;
  registry: ArticleRegistry;
}
