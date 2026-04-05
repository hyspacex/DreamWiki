#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import {
  compile,
  buildIndex,
  search,
  createRegistry,
  createDependencyGraph,
  recordCompilation,
  loadSchema,
  OllamaProvider,
  OpenAICompatibleProvider,
  AnthropicProvider,
  type Article,
  type LLMProvider,
  type ArticleRegistry,
  type DependencyGraph,
} from "@dreamwiki/core";

// ── Config ───────────────────────────────────────────────

const WIKI_ROOT = process.env.DREAMWIKI_ROOT ?? process.cwd();
const WIKI_DIR = "DreamWiki";
const STATE_DIR = ".dreamwiki";

// ── Helpers ──────────────────────────────────────────────

function createProvider(): LLMProvider {
  const model = process.env.DREAMWIKI_MODEL;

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
  return new OllamaProvider({
    baseUrl: process.env.OLLAMA_URL,
    model,
  });
}

function walkDir(dir: string, callback: (filePath: string) => void): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkDir(full, callback);
    else callback(full);
  }
}

function loadArticles(): Article[] {
  const wikiDir = path.join(WIKI_ROOT, WIKI_DIR);
  const articles: Article[] = [];

  walkDir(wikiDir, (filePath) => {
    if (!filePath.endsWith(".md")) return;
    const basename = path.basename(filePath);
    if (basename === "index.md" || basename === "log.md") return;

    const content = fs.readFileSync(filePath, "utf-8");
    const relativePath = path.relative(WIKI_ROOT, filePath).replace(/\\/g, "/");
    articles.push(parseArticle(relativePath, content));
  });

  return articles;
}

function parseArticle(relativePath: string, content: string): Article {
  const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const body = frontmatterMatch ? frontmatterMatch[2].trim() : content;
  const fm = frontmatterMatch ? frontmatterMatch[1] : "";

  const get = (key: string): string => {
    const match = fm.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    return match?.[1]?.replace(/^["']|["']$/g, "") ?? "";
  };

  const getList = (key: string): string[] => {
    const match = fm.match(new RegExp(`^${key}:\\s*\\[(.*)\\]$`, "m"));
    if (match) return match[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    return [];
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

function loadState(): { registry: ArticleRegistry; deps: DependencyGraph } {
  const stateDir = path.join(WIKI_ROOT, STATE_DIR);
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

function saveState(registry: ArticleRegistry, deps: DependencyGraph): void {
  const stateDir = path.join(WIKI_ROOT, STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "registry.json"), JSON.stringify(registry, null, 2));
  fs.writeFileSync(path.join(stateDir, "deps.json"), JSON.stringify(deps, null, 2));
}

// ── MCP Server ───────────────────────────────────────────

const server = new McpServer(
  { name: "dreamwiki", version: "0.1.0" },
  { capabilities: { logging: {} } },
);

// Tool: query — ask a question against the wiki
server.tool(
  "query",
  { question: z.string().describe("The question to ask against your wiki") },
  async ({ question }) => {
    const articles = loadArticles();
    if (articles.length === 0) {
      return { content: [{ type: "text" as const, text: "No wiki articles found. Compile some sources first." }] };
    }

    const index = buildIndex(articles);
    const results = search(index, question, 5);
    const relevant = results
      .map((r) => articles.find((a) => a.path === r.path))
      .filter((a): a is Article => a !== undefined);

    if (relevant.length === 0) {
      return { content: [{ type: "text" as const, text: "No relevant articles found for this question." }] };
    }

    const provider = createProvider();
    const available = await provider.isAvailable();
    if (!available) {
      // Fall back to returning raw relevant articles without LLM synthesis
      const text = relevant
        .map((a) => `## ${a.title}\n${a.content}`)
        .join("\n\n---\n\n");
      return { content: [{ type: "text" as const, text: `(LLM unavailable — raw articles)\n\n${text}` }] };
    }

    let context = "## Relevant Wiki Articles\n\n";
    for (const article of relevant) {
      context += `### ${article.title} (${article.path})\n${article.content}\n\n---\n\n`;
    }

    const response = await provider.complete([
      {
        role: "system",
        content:
          "You are answering questions from a personal wiki. Use ONLY the provided articles as context. Cite specific articles using [[Article Title]] links. If the wiki doesn't contain enough information, say so clearly.",
      },
      { role: "user", content: `${context}\n\n## Question\n${question}` },
    ]);

    return { content: [{ type: "text" as const, text: response }] };
  },
);

// Tool: list-articles — browse the wiki
server.tool(
  "list-articles",
  {
    type: z.enum(["entity", "concept", "summary", "synthesis"]).optional().describe("Filter by article type"),
    tag: z.string().optional().describe("Filter by tag"),
  },
  async ({ type, tag }) => {
    const articles = loadArticles();
    let filtered = articles;

    if (type) {
      filtered = filtered.filter((a) => a.type === type);
    }
    if (tag) {
      const tagLower = tag.toLowerCase();
      filtered = filtered.filter((a) => a.tags.some((t) => t.toLowerCase().includes(tagLower)));
    }

    if (filtered.length === 0) {
      return { content: [{ type: "text" as const, text: "No articles found matching the criteria." }] };
    }

    const list = filtered
      .map((a) => `- **${a.title}** (${a.type}) — ${a.path}\n  Tags: ${a.tags.join(", ") || "(none)"} | Confidence: ${a.confidence}`)
      .join("\n");

    return { content: [{ type: "text" as const, text: `${filtered.length} article(s):\n\n${list}` }] };
  },
);

// Tool: get-article — read a specific article
server.tool(
  "get-article",
  { path: z.string().describe("Path to the article (e.g., DreamWiki/entity/doug-engelbart.md)") },
  async ({ path: articlePath }) => {
    const fullPath = path.join(WIKI_ROOT, articlePath);
    if (!fullPath.startsWith(path.resolve(WIKI_ROOT, WIKI_DIR))) {
      return { content: [{ type: "text" as const, text: "Error: path must be within DreamWiki/" }] };
    }

    if (!fs.existsSync(fullPath)) {
      return { content: [{ type: "text" as const, text: `Article not found: ${articlePath}` }] };
    }

    const content = fs.readFileSync(fullPath, "utf-8");
    return { content: [{ type: "text" as const, text: content }] };
  },
);

// Tool: compile — compile a source into wiki articles (plan only, read-only by default)
server.tool(
  "compile",
  {
    sourcePath: z.string().describe("Path to the source file to compile (relative to wiki root)"),
    apply: z.boolean().default(false).describe("If true, write the articles. If false (default), show the plan only."),
  },
  async ({ sourcePath, apply: shouldApply }) => {
    // Bounds check: reject path traversal
    const fullPath = path.resolve(WIKI_ROOT, sourcePath);
    if (!fullPath.startsWith(path.resolve(WIKI_ROOT) + path.sep)) {
      return { content: [{ type: "text" as const, text: `Error: source path must be within the wiki root` }] };
    }
    if (!fs.existsSync(fullPath)) {
      return { content: [{ type: "text" as const, text: `Source not found: ${sourcePath}` }] };
    }

    const sourceText = fs.readFileSync(fullPath, "utf-8");
    const provider = createProvider();
    const available = await provider.isAvailable();
    if (!available) {
      return { content: [{ type: "text" as const, text: `LLM provider (${provider.name}) is not available.` }] };
    }

    const articles = loadArticles();
    const { registry, deps } = loadState();

    const plan = await compile(provider, sourceText, sourcePath, articles, {
      wikiRoot: WIKI_ROOT,
      registry,
      schema: loadSchema(WIKI_ROOT),
    });

    if (plan.actions.length === 0) {
      const warnings = plan.warnings.length > 0 ? `\nWarnings: ${plan.warnings.join(", ")}` : "";
      return { content: [{ type: "text" as const, text: `No articles to create or update.${warnings}` }] };
    }

    let result = `Plan: ${plan.actions.length} action(s)\n\n`;
    for (const action of plan.actions) {
      const words = action.content.split(/\s+/).length;
      result += `${action.action.toUpperCase()} ${action.path} — "${action.title}" (${action.type}, ${words} words)\n`;
      if (action.reason) result += `  Reason: ${action.reason}\n`;
    }

    if (plan.warnings.length > 0) {
      result += `\nWarnings:\n${plan.warnings.map((w) => `  - ${w}`).join("\n")}`;
    }

    if (shouldApply) {
      for (const action of plan.actions) {
        const articleFullPath = path.join(WIKI_ROOT, action.path);
        fs.mkdirSync(path.dirname(articleFullPath), { recursive: true });
        const existingSources = fs.existsSync(articleFullPath)
          ? parseArticle(action.path, fs.readFileSync(articleFullPath, "utf-8")).sources
          : [];
        const mergedSources = [...new Set([sourcePath, ...existingSources])];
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
        fs.writeFileSync(articleFullPath, frontmatter + action.content + "\n");
      }

      recordCompilation(deps, sourcePath, plan.actions, loadArticles());
      saveState(registry, deps);
      result += `\n\nApplied: ${plan.actions.length} file(s) written.`;
    } else {
      result += '\n\nThis is a preview. Set apply=true to write the articles.';
    }

    return { content: [{ type: "text" as const, text: result }] };
  },
);

// Tool: status — current wiki stats
server.tool("status", {}, async () => {
  const articles = loadArticles();
  const { deps } = loadState();
  const sourceCount = Object.keys(deps.sourceToArticles).length;

  const byType = articles.reduce(
    (acc, a) => {
      acc[a.type] = (acc[a.type] ?? 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  const provider = createProvider();
  const providerAvailable = await provider.isAvailable();

  let text = `DreamWiki Status\n`;
  text += `  Wiki root: ${WIKI_ROOT}\n`;
  text += `  Articles: ${articles.length}\n`;
  text += `  Sources compiled: ${sourceCount}\n`;
  text += `  By type: ${Object.entries(byType).map(([t, n]) => `${t}=${n}`).join(", ") || "(none)"}\n`;
  text += `  LLM provider: ${provider.name} (${providerAvailable ? "available" : "unavailable"})\n`;

  return { content: [{ type: "text" as const, text }] };
});

// ── Start ────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
