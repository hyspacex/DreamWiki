#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import {
  compile,
  OllamaProvider,
  OpenAICompatibleProvider,
  AnthropicProvider,
  loadArticles,
  loadRegistryAndDeps,
  saveRegistryAndDeps,
  loadSchema,
  applyCompilationPlan,
  ensureStateDir,
  buildIndex,
  search,
  type Article,
  type CompilationPlan,
  type LLMProvider,
} from "@dreamwiki/core";

const STATE_DIR = ".dreamwiki";
const PLAN_CACHE = ".dreamwiki/.last-plan.json";
const LOCK_FILE = ".dreamwiki/.lock";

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

/** Simple file-based lock to prevent concurrent state mutation. */
function acquireLock(wikiRoot: string): void {
  const lockPath = path.join(wikiRoot, LOCK_FILE);
  ensureStateDir(wikiRoot);
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
  } catch {
    const existingPid = fs.readFileSync(lockPath, "utf-8").trim();
    console.error(`Another dreamwiki process (PID ${existingPid}) may be running.`);
    console.error(`If not, remove ${lockPath} and retry.`);
    process.exit(1);
  }
}

function releaseLock(wikiRoot: string): void {
  const lockPath = path.join(wikiRoot, LOCK_FILE);
  try { fs.unlinkSync(lockPath); } catch { /* already removed */ }
}

// ── Commands ─────────────────────────────────────────────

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

  acquireLock(wikiRoot);
  try {
    const existingArticles = loadArticles(wikiRoot);
    const { registry } = loadRegistryAndDeps(wikiRoot);

    const plan = await compile(provider, sourceText, relPath, existingArticles, {
      wikiRoot,
      registry,
      schema: loadSchema(wikiRoot),
    });

    // Cache the plan AND the mutated registry for apply command
    ensureStateDir(wikiRoot);
    fs.writeFileSync(path.join(wikiRoot, PLAN_CACHE), JSON.stringify(plan, null, 2));
    saveRegistryAndDeps(wikiRoot, registry, loadRegistryAndDeps(wikiRoot).deps);

    printPlan(plan, wikiRoot);
  } finally {
    releaseLock(wikiRoot);
  }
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
  const planPath = path.join(wikiRoot, PLAN_CACHE);

  if (!fs.existsSync(planPath)) {
    console.error('No plan to apply. Run "dreamwiki plan <source>" first.');
    process.exit(1);
  }

  const plan: CompilationPlan = JSON.parse(fs.readFileSync(planPath, "utf-8"));

  if (plan.actions.length === 0) {
    console.log("Plan has no actions to apply.");
    return;
  }

  acquireLock(wikiRoot);
  try {
    const { deps } = loadRegistryAndDeps(wikiRoot);

    console.log(`Applying ${plan.actions.length} action(s)...\n`);

    const result = applyCompilationPlan(wikiRoot, plan, deps);
    for (const p of result.writtenPaths) {
      const action = plan.actions.find((a) => a.path === p);
      console.log(`  ✓ ${action?.action ?? "write"} ${p}`);
    }

    // Save updated deps
    const { registry } = loadRegistryAndDeps(wikiRoot);
    saveRegistryAndDeps(wikiRoot, registry, deps);

    // Clean up plan cache
    fs.unlinkSync(planPath);

    console.log(`\nDone. ${result.writtenPaths.length} file(s) written.`);
  } finally {
    releaseLock(wikiRoot);
  }
}

async function compileCommand(sourcePath: string): Promise<void> {
  await planCommand(sourcePath);

  const wikiRoot = process.cwd();
  const planPath = path.join(wikiRoot, PLAN_CACHE);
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

  const index = buildIndex(articles);
  const results = search(index, question, 5);
  const relevant = results
    .map((r: { path: string }) => articles.find((a) => a.path === r.path))
    .filter((a): a is Article => a !== undefined);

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

async function statusCommand(): Promise<void> {
  const wikiRoot = process.cwd();
  const articles = loadArticles(wikiRoot);
  const { deps } = loadRegistryAndDeps(wikiRoot);

  const sourceCount = Object.keys(deps.sourceToArticles).length;
  const byType = { entity: 0, concept: 0, summary: 0, synthesis: 0 };
  for (const a of articles) byType[a.type]++;

  console.log(`DreamWiki Status`);
  console.log(`  Articles: ${articles.length} (${byType.entity} entities, ${byType.concept} concepts, ${byType.summary} summaries, ${byType.synthesis} syntheses)`);
  console.log(`  Sources tracked: ${sourceCount}`);
  console.log(`  Last compiled:`);
  const sorted = Object.entries(deps.lastCompiled).sort(([, a], [, b]) => b.localeCompare(a));
  for (const [src, ts] of sorted.slice(0, 5)) {
    console.log(`    ${ts.slice(0, 19)} ${src}`);
  }
  if (sorted.length > 5) console.log(`    ... and ${sorted.length - 5} more`);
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

  case "status":
    await statusCommand();
    break;

  default:
    console.log(`dreamwiki — personal knowledge base compiler

Commands:
  plan <source>     Show what would change (without writing)
  apply             Apply the last plan
  compile <source>  Plan + apply in one step
  query "question"  Ask a question against your wiki
  status            Show wiki stats and recent compilations

Environment:
  ANTHROPIC_API_KEY   Use Claude (recommended for quality)
  OPENAI_API_KEY      Use OpenAI or compatible API
  OPENAI_BASE_URL     Custom OpenAI-compatible endpoint
  OLLAMA_URL          Ollama server URL (default: http://localhost:11434)
  DREAMWIKI_MODEL     Model name override
`);
    break;
}
