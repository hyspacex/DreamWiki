import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { buildIndex, search } from "./search.js";
import { compile } from "./compiler.js";
import { loadSchema } from "./vault.js";
import {
  applyCompilationPlan,
  ensureAuthToken,
  loadArticles,
  loadQueueState,
  loadRegistryAndDeps,
  markSourceCompiled,
  saveQueueState,
  saveRegistryAndDeps,
  type QueueItem,
  type QueueState,
  handleMissingSource,
} from "./vault.js";
import { AnthropicProvider } from "./llm/anthropic.js";
import { OllamaProvider } from "./llm/ollama.js";
import { OpenAICompatibleProvider } from "./llm/openai-compat.js";
import type { Article, LLMProvider } from "./types.js";

const SERVER_VERSION = "0.1.0";
const DEFAULT_PORT = 27124;
const RETRY_DELAY_MS = 30_000;
const WATCH_DEBOUNCE_MS = 500;
const MAX_PROPAGATION_DEPTH = 2;

export interface DreamWikiServerConfig {
  wikiRoot: string;
  sourcesFolder: string;
  autoCompile: boolean;
  port?: number;
  provider: "ollama" | "openai" | "anthropic";
  ollamaUrl: string;
  ollamaModel: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  openaiModel: string;
  anthropicApiKey: string;
  anthropicModel: string;
}

export interface DreamWikiServerHandle {
  baseUrl: string;
  token: string;
  close(): Promise<void>;
  updateConfig(config: DreamWikiServerConfig): Promise<void>;
}

interface QueueOutcome {
  enqueue: QueueItem[];
  kind: "done" | "retry";
}

class DreamWikiServer {
  baseUrl = "";
  private config: DreamWikiServerConfig;
  private readonly token: string;
  private readonly queue: QueueState;
  private readonly eventClients = new Set<http.ServerResponse>();
  private readonly server: http.Server;
  private processing = false;
  private currentSourcePath: string | null = null;
  private watcher: fs.FSWatcher | null = null;
  private watchDebounce: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollSnapshot = new Map<string, number>();
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(config: DreamWikiServerConfig) {
    this.config = config;
    this.token = ensureAuthToken(config.wikiRoot);
    this.queue = loadQueueState(config.wikiRoot);
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  async start(): Promise<void> {
    const port = await this.listen(this.config.port ?? DEFAULT_PORT);
    this.baseUrl = `http://127.0.0.1:${port}`;
    await this.refreshWatcher();
    void this.processQueue();
  }

  async close(): Promise<void> {
    this.stopWatcher();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const client of this.eventClients) {
      client.end();
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  async updateConfig(config: DreamWikiServerConfig): Promise<void> {
    this.config = config;
    await this.refreshWatcher();
    void this.broadcastStatus();
  }

  getHandle(): DreamWikiServerHandle {
    return {
      baseUrl: this.baseUrl,
      token: this.token,
      close: async () => this.close(),
      updateConfig: async (config) => this.updateConfig(config),
    };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.addCorsHeaders(res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", this.baseUrl || "http://127.0.0.1");
    if (!this.isAuthorized(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/status") {
      await this.respondJson(res, await this.buildStatus());
      return;
    }

    if (req.method === "GET" && url.pathname === "/index") {
      await this.respondJson(res, { articles: loadArticles(this.config.wikiRoot) });
      return;
    }

    if (req.method === "GET" && url.pathname === "/events") {
      this.openEventStream(res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest") {
      const body = await this.readJsonBody(req);
      const sourcePath = typeof body.sourcePath === "string" ? normalizeSourcePath(body.sourcePath) : "";
      if (!sourcePath) {
        await this.respondJson(res, { error: "sourcePath is required" }, 400);
        return;
      }

      this.enqueueSource(sourcePath, 0, [sourcePath], "api-ingest");
      await this.respondJson(res, await this.buildStatus());
      return;
    }

    if (req.method === "POST" && url.pathname === "/query") {
      const body = await this.readJsonBody(req);
      const question = typeof body.question === "string" ? body.question.trim() : "";
      if (!question) {
        await this.respondJson(res, { error: "question is required" }, 400);
        return;
      }

      await this.handleQuery(question, res);
      return;
    }

    await this.respondJson(res, { error: "Not found" }, 404);
  }

  private async handleQuery(question: string, res: http.ServerResponse): Promise<void> {
    const articles = loadArticles(this.config.wikiRoot);
    const index = buildIndex(articles);
    const relevant = search(index, question, 5)
      .map((result) => articles.find((article) => article.path === result.path))
      .filter((article): article is Article => article !== undefined);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    if (relevant.length === 0) {
      this.writeSse(res, { chunk: "No relevant articles found." });
      this.writeSse(res, { done: true, articles_cited: [] });
      res.end();
      return;
    }

    const provider = this.createProvider();
    const available = await provider.isAvailable();
    const relevantPaths = relevant.map((article) => article.path);

    if (!available) {
      const fallback = relevant
        .map((article) => `## ${article.title}\n${article.content}`)
        .join("\n\n---\n\n");
      await this.streamSseText(res, fallback, relevantPaths);
      return;
    }

    let context = "## Relevant Wiki Articles\n\n";
    for (const article of relevant) {
      context += `### ${article.title} (${article.path})\n${article.content}\n\n---\n\n`;
    }

    try {
      const response = await provider.complete([
        {
          role: "system",
          content:
            "You are answering questions from a personal wiki. Use ONLY the provided articles as context. Cite specific articles using [[Article Title]] links. If the wiki doesn't contain enough information, say so clearly.",
        },
        { role: "user", content: `${context}\n\n## Question\n${question}` },
      ]);
      await this.streamSseText(res, response, relevantPaths);
    } catch (error) {
      this.writeSse(res, { chunk: `Error: ${error instanceof Error ? error.message : String(error)}` });
      this.writeSse(res, { done: true, articles_cited: relevantPaths });
      res.end();
    }
  }

  private async processQueue(): Promise<void> {
    if (this.processing || this.queue.items.length === 0) return;

    this.processing = true;
    await this.broadcastStatus();

    while (this.queue.items.length > 0) {
      const item = this.queue.items[0];
      this.currentSourcePath = item.sourcePath;
      const outcome = await this.processQueueItem(item);
      this.currentSourcePath = null;

      if (outcome.kind === "retry") {
        break;
      }

      this.queue.items.shift();
      for (const nextItem of outcome.enqueue) {
        this.enqueueSource(nextItem.sourcePath, nextItem.depth, nextItem.lineage, nextItem.reason, false);
      }
      this.persistQueue();
      await this.broadcastStatus();
    }

    this.processing = false;
    this.persistQueue();
    await this.broadcastStatus();
  }

  private async processQueueItem(item: QueueItem): Promise<QueueOutcome> {
    const fullSourcePath = path.join(this.config.wikiRoot, item.sourcePath);
    const { registry, deps } = loadRegistryAndDeps(this.config.wikiRoot);

    if (!fs.existsSync(fullSourcePath)) {
      const deletion = handleMissingSource(this.config.wikiRoot, deps, item.sourcePath);
      saveRegistryAndDeps(this.config.wikiRoot, registry, deps);
      this.publishEvent({
        type: "source-deleted",
        sourcePath: item.sourcePath,
        orphanedPaths: deletion.orphanedPaths,
      });
      return { kind: "done", enqueue: [] };
    }

    const provider = this.createProvider();
    const available = await provider.isAvailable();
    if (!available) {
      this.scheduleRetry();
      this.publishEvent({ type: "provider-unavailable", sourcePath: item.sourcePath });
      return { kind: "retry", enqueue: [] };
    }

    let sourceText: string;
    try {
      sourceText = readSourceText(fullSourcePath);
    } catch (error) {
      this.recordFailure(item.sourcePath, error instanceof Error ? error.message : String(error));
      return { kind: "done", enqueue: [] };
    }

    const articles = loadArticles(this.config.wikiRoot);
    const plan = await compile(provider, sourceText, item.sourcePath, articles, {
      wikiRoot: this.config.wikiRoot,
      registry,
      schema: loadSchema(this.config.wikiRoot),
    });

    if (isHardFailure(plan.warnings)) {
      this.recordFailure(item.sourcePath, plan.warnings.join("; "));
      return { kind: "done", enqueue: [] };
    }

    if (plan.actions.length === 0) {
      markSourceCompiled(this.config.wikiRoot, deps, item.sourcePath, `${item.sourcePath}: no article changes`);
      saveRegistryAndDeps(this.config.wikiRoot, registry, deps);
      this.publishEvent({ type: "compiled", sourcePath: item.sourcePath, writtenPaths: [] });
      return { kind: "done", enqueue: [] };
    }

    const result = applyCompilationPlan(this.config.wikiRoot, plan, deps);
    saveRegistryAndDeps(this.config.wikiRoot, registry, deps);
    this.publishEvent({
      type: "compiled",
      sourcePath: item.sourcePath,
      writtenPaths: result.writtenPaths,
      warnings: plan.warnings,
    });

    if (item.depth >= MAX_PROPAGATION_DEPTH) {
      return { kind: "done", enqueue: [] };
    }

    const enqueue = result.affectedSourcePaths
      .filter((sourcePath) => !item.lineage.includes(sourcePath))
      .map((sourcePath) => ({
        sourcePath,
        depth: item.depth + 1,
        lineage: [...item.lineage, sourcePath],
        reason: `propagated-from:${item.sourcePath}`,
        enqueuedAt: new Date().toISOString(),
      }));

    return { kind: "done", enqueue };
  }

  private recordFailure(sourcePath: string, reason: string): void {
    this.queue.failed.push({
      sourcePath,
      reason,
      timestamp: new Date().toISOString(),
    });
    this.persistQueue();
    this.publishEvent({ type: "failed", sourcePath, reason });
  }

  private enqueueSource(
    sourcePath: string,
    depth: number,
    lineage: string[],
    reason?: string,
    processImmediately: boolean = true,
  ): void {
    const normalizedSourcePath = normalizeSourcePath(sourcePath);
    if (!normalizedSourcePath) return;

    if (this.currentSourcePath === normalizedSourcePath) return;

    const existing = this.queue.items.find((item) => item.sourcePath === normalizedSourcePath);
    if (existing) {
      if (depth < existing.depth) {
        existing.depth = depth;
        existing.lineage = lineage;
        existing.reason = reason;
      }
      this.persistQueue();
      return;
    }

    this.queue.items.push({
      sourcePath: normalizedSourcePath,
      depth,
      lineage,
      reason,
      enqueuedAt: new Date().toISOString(),
    });
    this.persistQueue();
    this.publishEvent({ type: "queued", sourcePath: normalizedSourcePath, depth, reason });

    if (processImmediately) {
      void this.processQueue();
    }
  }

  private persistQueue(): void {
    saveQueueState(this.config.wikiRoot, this.queue);
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.processQueue();
    }, RETRY_DELAY_MS);
  }

  private async refreshWatcher(): Promise<void> {
    this.stopWatcher();

    if (!this.config.autoCompile) return;

    const sourcesDir = path.join(this.config.wikiRoot, this.config.sourcesFolder);
    fs.mkdirSync(sourcesDir, { recursive: true });

    try {
      this.watcher = fs.watch(sourcesDir, { recursive: true }, (_eventType, filename) => {
        const relativePath = typeof filename === "string" ? filename : String(filename ?? "");
        if (!relativePath || !isSupportedSourceFile(relativePath)) return;
        this.enqueueWatchedPath(path.join(this.config.sourcesFolder, relativePath).replace(/\\/g, "/"));
      });
      this.publishEvent({ type: "watching", mode: "fs.watch" });
    } catch {
      this.startPollingWatcher(sourcesDir);
      this.publishEvent({ type: "watching", mode: "polling" });
    }
  }

  private stopWatcher(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollSnapshot.clear();
  }

  private enqueueWatchedPath(sourcePath: string): void {
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
    }
    this.watchDebounce = setTimeout(() => {
      this.enqueueSource(sourcePath, 0, [sourcePath], "watch");
    }, WATCH_DEBOUNCE_MS);
  }

  private startPollingWatcher(sourcesDir: string): void {
    this.pollSnapshot = this.scanSources(sourcesDir);
    this.pollTimer = setInterval(() => {
      const nextSnapshot = this.scanSources(sourcesDir);
      for (const [relativePath, mtimeMs] of nextSnapshot.entries()) {
        const previous = this.pollSnapshot.get(relativePath);
        if (previous === undefined || previous !== mtimeMs) {
          this.enqueueSource(relativePath, 0, [relativePath], "poll");
        }
      }
      for (const relativePath of this.pollSnapshot.keys()) {
        if (!nextSnapshot.has(relativePath)) {
          this.enqueueSource(relativePath, 0, [relativePath], "poll-delete");
        }
      }
      this.pollSnapshot = nextSnapshot;
    }, 2000);
  }

  private scanSources(sourcesDir: string): Map<string, number> {
    const snapshot = new Map<string, number>();
    if (!fs.existsSync(sourcesDir)) return snapshot;

    const stack = [sourcesDir];
    while (stack.length > 0) {
      const current = stack.pop()!;
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (!isSupportedSourceFile(fullPath)) continue;
        const relativePath = path.relative(this.config.wikiRoot, fullPath).replace(/\\/g, "/");
        snapshot.set(relativePath, fs.statSync(fullPath).mtimeMs);
      }
    }

    return snapshot;
  }

  private createProvider(): LLMProvider {
    switch (this.config.provider) {
      case "anthropic":
        return new AnthropicProvider({
          apiKey: this.config.anthropicApiKey,
          model: this.config.anthropicModel || undefined,
        });
      case "openai":
        return new OpenAICompatibleProvider({
          apiKey: this.config.openaiApiKey,
          model: this.config.openaiModel || undefined,
          baseUrl: this.config.openaiBaseUrl || undefined,
        });
      default:
        return new OllamaProvider({
          baseUrl: this.config.ollamaUrl || undefined,
          model: this.config.ollamaModel || undefined,
        });
    }
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.token}`;
  }

  private openEventStream(res: http.ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    this.eventClients.add(res);
    void this.broadcastStatus(res);
    res.on("close", () => {
      this.eventClients.delete(res);
    });
  }

  private async broadcastStatus(target?: http.ServerResponse): Promise<void> {
    const payload = { type: "status", status: await this.buildStatus() };
    if (target) {
      this.writeSse(target, payload);
      return;
    }
    this.publishEvent(payload);
  }

  private publishEvent(payload: Record<string, unknown>): void {
    for (const client of this.eventClients) {
      this.writeSse(client, payload);
    }
  }

  private writeSse(res: http.ServerResponse, payload: Record<string, unknown>): void {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  private async streamSseText(
    res: http.ServerResponse,
    text: string,
    relevantPaths: string[],
  ): Promise<void> {
    const chunks = chunkText(text, 300);
    for (const chunk of chunks) {
      this.writeSse(res, { chunk });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    this.writeSse(res, { done: true, articles_cited: relevantPaths });
    res.end();
  }

  private async buildStatus(): Promise<Record<string, unknown>> {
    const articles = loadArticles(this.config.wikiRoot);
    const { deps } = loadRegistryAndDeps(this.config.wikiRoot);
    const provider = this.createProvider();
    const available = await provider.isAvailable();

    return {
      version: SERVER_VERSION,
      queue_length: this.queue.items.length,
      failed_count: this.queue.failed.length,
      compiling: this.processing,
      current_source: this.currentSourcePath,
      articles: articles.length,
      last_compile: Object.values(deps.lastCompiled).sort().at(-1) ?? null,
      provider: provider.name,
      provider_available: available,
    };
  }

  private async respondJson(
    res: http.ServerResponse,
    body: Record<string, unknown>,
    statusCode: number = 200,
  ): Promise<void> {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
  }

  private addCorsHeaders(res: http.ServerResponse): void {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }

  private async listen(preferredPort: number): Promise<number> {
    try {
      return await this.tryListen(preferredPort);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EADDRINUSE") throw error;
      return this.tryListen(0);
    }
  }

  private async tryListen(port: number): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });

    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to determine server address");
    }
    return address.port;
  }
}

const servers = new Map<string, DreamWikiServer>();

export async function ensureDreamWikiServer(config: DreamWikiServerConfig): Promise<DreamWikiServerHandle> {
  const key = path.resolve(config.wikiRoot);
  const existing = servers.get(key);
  if (existing) {
    await existing.updateConfig(config);
    return existing.getHandle();
  }

  const server = new DreamWikiServer(config);
  await server.start();
  servers.set(key, server);
  return {
    ...server.getHandle(),
    close: async () => {
      servers.delete(key);
      await server.close();
    },
  };
}

function normalizeSourcePath(sourcePath: string): string {
  return sourcePath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function isSupportedSourceFile(filePath: string): boolean {
  return /\.(md|markdown|txt|pdf)$/i.test(filePath);
}

function readSourceText(fullPath: string): string {
  if (/\.pdf$/i.test(fullPath)) {
    throw new Error("PDF parsing is not configured yet");
  }
  return fs.readFileSync(fullPath, "utf-8");
}

function chunkText(text: string, size: number): string[] {
  if (!text) return [""];
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size));
  }
  return chunks;
}

function isHardFailure(warnings: string[]): boolean {
  return warnings.some((warning) =>
    /LLM call failed|Correction failed|Failed to parse JSON|Invalid action/i.test(warning),
  );
}
