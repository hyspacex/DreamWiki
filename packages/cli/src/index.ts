#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import {
  compile,
  OllamaProvider,
  OpenAICompatibleProvider,
  AnthropicProvider,
  createRegistry,
  createDependencyGraph,
  recordCompilation,
  loadSchema,
  type Article,
  type CompilationPlan,
  type LLMProvider,
  type ArticleRegistry,
  type DependencyGraph,
} from "@dreamwiki/core";

const WIKI_DIR = "DreamWiki";
const STATE_DIR = ".dreamwiki";
const SOURCES_DIR = "Sources";

// ── Helpers ──────────────────────────────────────────────

function loadArticles(wikiRoot: string): Article[] {
  const wikiDir = path.join(wikiRoot, WIKI_DIR);
  if (!fs.existsSync(wikiDir)) return [];

  const articles: Article[] = [];
  walkDir(wikiDir, (filePath) => {
    if (!filePath.endsWith(".md")) return;
    if (path.basename(filePath) === "index.md" || path.basename(filePath) === "log.md") return;

    const content = fs.readFileSync(filePath, "utf-8");
    const relativePath = path.relative(wikiRoot, filePath).replace(/\\/g, "/");
    const article = parseArticle(relativePath, content);
    if (article) articles.push(article);
  });

  return articles;
}

function parseArticle(relativePath: string, content: string): Article | null {
  const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!frontmatterMatch) {
    return {
      path: relativePath,
      title: path.basename(relativePath, ".md"),
      type: "concept",
      content,
      tags: [],
      confidence: "medium",
      related: [],
      sources: [],
      lastCompiled: "",
    };
  }

  const frontmatter = frontmatterMatch[1];
  const body = frontmatterMatch[2].trim();

  const get = (key: string): string => {
    const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    return match?.[1]?.replace(/^["']|["']$/g, "") ?? "";
  };

  const getList = (key: string): string[] => {
    const match = frontmatter.match(new RegExp(`^${key}:\\s*\\[(.*)\\]$`, "m"));
    if (match) return match[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);

    // YAML list format
    const lines: string[] = [];
    const regex = new RegExp(`^${key}:\\s*$`, "m");
    if (regex.test(frontmatter)) {
      const after = frontmatter.split(regex)[1];
      for (const line of after.split("\n")) {
        const item = line.match(/^\s+-\s+"?(.+?)"?\s*$/);
        if (item) lines.push(item[1]);
        else if (line.trim() && !line.startsWith(" ")) break;
      }
    }
    return lines;
  };

  return {
    path: relativePath,
    title: get("title") || path.basename(relativePath, ".md"),
    type: (get("type") as Article["type"]) || "concept",
    content: body,
    tags: getList("tags"),
    confidence: (get("confidence") as Article["confidence"]) || "medium",
    related: getList("related"),
    sources: getList("sources"),
    lastCompiled: get("last_compiled"),
  };
}

function loadState(wikiRoot: string): { registry: ArticleRegistry; deps: DependencyGraph } {
  const stateDir = path.join(wikiRoot, STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });

  const registryPath = path.join(stateDir, "registry.json");
  const depsPath = path.join(stateDir, "deps.json");

  const registry = fs.existsSync(registryPath)
    ? JSON.parse(fs.readFileSync(registryPath, "utf-8"))
    : createRegistry();

  const deps = fs.existsSync(depsPath)
    ? JSON.parse(fs.readFileSync(depsPath, "utf-8"))
    : createDependencyGraph();

  return { registry, deps };
}

function saveState(wikiRoot: string, registry: ArticleRegistry, deps: DependencyGraph): void {
  const stateDir = path.join(wikiRoot, STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "registry.json"), JSON.stringify(registry, null, 2));
  fs.writeFileSync(path.join(stateDir, "deps.json"), JSON.stringify(deps, null, 2));
}

function writeArticle(wikiRoot: string, articlePath: string, action: { title: string; type: string; content: string; tags: string[]; confidence: string; related: string[]; sources?: string[] }): void {
  const fullPath = path.join(wikiRoot, articlePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });

  const existingSources = fs.existsSync(fullPath)
    ? (parseArticle(articlePath, fs.readFileSync(fullPath, "utf-8"))?.sources ?? [])
    : [];
  const mergedSources = [...new Set([...(action.sources ?? []), ...existingSources])];

  const frontmatter = [
    "---",
    `title: "${action.title}"`,
    `type: ${action.type}`,
    mergedSources.length === 0 ? "sources: []" : "sources:",
    ...mergedSources.map((source) => `  - ${JSON.stringify(source)}`),
    `tags: [${action.tags.join(", ")}]`,
    `confidence: ${action.confidence}`,
    `related: [${action.related.map((r) => `"${r}"`).join(", ")}]`,
    `last_compiled: ${new Date().toISOString()}`,
    "---",
    "",
  ].join("\n");

  fs.writeFileSync(fullPath, frontmatter + action.content + "\n");
}

function createProvider(): LLMProvider {
  const model = process.env.DREAMWIKI_MODEL;

  // Check environment for provider config
  if (process.env.ANTHROPIC_API_KEY) {
    return new AnthropicProvider({
      apiKey: process.env.ANTHROPIC_API_KEY,
      model,
    });
  }

  if (process.env.OPENAI_API_KEY) {
    return new OpenAICompatibleProvider({
      apiKey: process.env.OPENAI_API_KEY,
      model,
      baseUrl: process.env.OPENAI_BASE_URL,
    });
  }

  // Default to Ollama
  return new OllamaProvider({
    baseUrl: process.env.OLLAMA_URL,
    model,
  });
}

function walkDir(dir: string, callback: (filePath: string) => void): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkDir(full, callback);
    else callback(full);
  }
}

// ── Commands ─────────────────────────────────────────────

let lastPlan: CompilationPlan | null = null;
const PLAN_CACHE_PATH = path.join(STATE_DIR, ".last-plan.json");

async function planCommand(sourcePath: string): Promise<void> {
  const wikiRoot = process.cwd();
  const fullSourcePath = path.resolve(sourcePath);

  if (!fs.existsSync(fullSourcePath)) {
    console.error(`Source not found: ${sourcePath}`);
    process.exit(1);
  }

  const sourceText = fs.readFileSync(fullSourcePath, "utf-8");
  const relPath = path.relative(wikiRoot, fullSourcePath).replace(/\\/g, "/");

  const provider = createProvider();
  const available = await provider.isAvailable();
  if (!available) {
    console.error(`LLM provider (${provider.name}) is not available. Check your configuration.`);
    process.exit(1);
  }

  console.log(`Provider: ${provider.name}`);
  console.log(`Source: ${relPath}`);
  console.log("Compiling...\n");

  const existingArticles = loadArticles(wikiRoot);
  const { registry } = loadState(wikiRoot);

  const plan = await compile(provider, sourceText, relPath, existingArticles, {
    wikiRoot,
    registry,
    schema: loadSchema(wikiRoot),
  });

  // Cache the plan AND the mutated registry for apply command
  const stateDir = path.join(wikiRoot, STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(wikiRoot, PLAN_CACHE_PATH), JSON.stringify(plan, null, 2));
  fs.writeFileSync(path.join(stateDir, "registry.json"), JSON.stringify(registry, null, 2));

  printPlan(plan, wikiRoot);
}

function printPlan(plan: CompilationPlan, wikiRoot: string): void {
  if (plan.actions.length === 0) {
    console.log("No articles to create or update.");
    if (plan.warnings.length > 0) {
      console.log("\nWarnings:");
      for (const w of plan.warnings) console.log(`  ⚠ ${w}`);
    }
    return;
  }

  console.log(`Plan: ${plan.actions.length} action(s)\n`);

  for (const action of plan.actions) {
    const icon = action.action === "create" ? "+" : "~";
    const words = action.content.split(/\s+/).length;
    console.log(`  ${icon} ${action.action.toUpperCase()} ${action.path}`);
    console.log(`    Title: ${action.title} (${action.type}, ${words} words)`);
    console.log(`    Tags: ${action.tags.join(", ") || "(none)"}`);
    if (action.reason) console.log(`    Reason: ${action.reason}`);

    // Show existing file diff summary
    const existing = path.join(wikiRoot, action.path);
    if (fs.existsSync(existing)) {
      const oldContent = fs.readFileSync(existing, "utf-8");
      const oldWords = oldContent.split(/\s+/).length;
      console.log(`    Existing: ${oldWords} words → ${words} words`);
    }
    console.log();
  }

  if (plan.warnings.length > 0) {
    console.log("Warnings:");
    for (const w of plan.warnings) console.log(`  ⚠ ${w}`);
    console.log();
  }

  console.log('Run "dreamwiki apply" to write these changes.');
}

async function applyCommand(): Promise<void> {
  const wikiRoot = process.cwd();
  const planPath = path.join(wikiRoot, PLAN_CACHE_PATH);

  if (!fs.existsSync(planPath)) {
    console.error('No plan to apply. Run "dreamwiki plan <source>" first.');
    process.exit(1);
  }

  const plan: CompilationPlan = JSON.parse(fs.readFileSync(planPath, "utf-8"));

  if (plan.actions.length === 0) {
    console.log("Plan has no actions to apply.");
    return;
  }

  const { registry, deps } = loadState(wikiRoot);

  console.log(`Applying ${plan.actions.length} action(s)...\n`);

  const filesWritten: string[] = [];
  for (const action of plan.actions) {
    writeArticle(wikiRoot, action.path, {
      ...action,
      sources: [plan.sourcePath],
    });
    console.log(`  ✓ ${action.action} ${action.path}`);
    filesWritten.push(action.path);
  }

  // Update state
  recordCompilation(deps, plan.sourcePath, plan.actions, loadArticles(wikiRoot));
  saveState(wikiRoot, registry, deps);

  // Clean up plan cache
  fs.unlinkSync(planPath);

  console.log(`\nDone. ${filesWritten.length} file(s) written.`);
}

async function compileCommand(sourcePath: string): Promise<void> {
  // compile = plan + apply in one step
  await planCommand(sourcePath);

  const wikiRoot = process.cwd();
  const planPath = path.join(wikiRoot, PLAN_CACHE_PATH);
  if (!fs.existsSync(planPath)) return;

  const plan: CompilationPlan = JSON.parse(fs.readFileSync(planPath, "utf-8"));
  if (plan.actions.length === 0) return;

  console.log("\nAuto-applying...\n");
  await applyCommand();
}

async function queryCommand(question: string): Promise<void> {
  const wikiRoot = process.cwd();
  const provider = createProvider();

  const available = await provider.isAvailable();
  if (!available) {
    console.error(`LLM provider (${provider.name}) is not available.`);
    process.exit(1);
  }

  const articles = loadArticles(wikiRoot);
  if (articles.length === 0) {
    console.log("No wiki articles found. Compile some sources first.");
    return;
  }

  // Find relevant articles
  const { buildIndex: buildIdx, search: searchIdx } = await import("@dreamwiki/core");
  const index = buildIdx(articles);
  const results = searchIdx(index, question, 5);
  const relevant = results
    .map((r: { path: string }) => articles.find((a) => a.path === r.path))
    .filter((a): a is Article => a !== undefined);

  // Build query prompt
  let context = "## Relevant Wiki Articles\n\n";
  for (const article of relevant) {
    context += `### ${article.title} (${article.path})\n${article.content}\n\n---\n\n`;
  }

  const response = await provider.complete([
    {
      role: "system",
      content:
        "You are answering questions from a personal wiki. Use ONLY the provided articles as context. Answer with citations using [[Article Title]] links. If the wiki doesn't contain enough information, say so.",
    },
    { role: "user", content: `${context}\n\n## Question\n${question}` },
  ]);

  console.log(response);
}

// ── Main ─────────────────────────────────────────────────

const [, , command, ...args] = process.argv;

switch (command) {
  case "plan":
    if (!args[0]) {
      console.error("Usage: dreamwiki plan <source-file>");
      process.exit(1);
    }
    await planCommand(args[0]);
    break;

  case "apply":
    await applyCommand();
    break;

  case "compile":
    if (!args[0]) {
      console.error("Usage: dreamwiki compile <source-file>");
      process.exit(1);
    }
    await compileCommand(args[0]);
    break;

  case "query":
    if (!args[0]) {
      console.error('Usage: dreamwiki query "your question"');
      process.exit(1);
    }
    await queryCommand(args.join(" "));
    break;

  default:
    console.log(`dreamwiki — personal knowledge base compiler

Commands:
  plan <source>     Show what would change (without writing)
  apply             Apply the last plan
  compile <source>  Plan + apply in one step
  query "question"  Ask a question against your wiki

Environment:
  ANTHROPIC_API_KEY   Use Claude (recommended for quality)
  OPENAI_API_KEY      Use OpenAI or compatible API
  OPENAI_BASE_URL     Custom OpenAI-compatible endpoint
  OLLAMA_URL          Ollama server URL (default: http://localhost:11434)
  DREAMWIKI_MODEL     Model name override
`);
    break;
}
