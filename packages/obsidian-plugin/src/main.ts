import {
  App,
  ItemView,
  MarkdownRenderer,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  WorkspaceLeaf,
} from "obsidian";
import { ensureDreamWikiServer, type DreamWikiServerHandle } from "@dreamwiki/core";

interface DreamWikiSettings {
  provider: "ollama" | "openai" | "anthropic";
  ollamaUrl: string;
  ollamaModel: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  openaiModel: string;
  anthropicApiKey: string;
  anthropicModel: string;
  sourcesFolder: string;
  autoCompile: boolean;
}

const DEFAULT_SETTINGS: DreamWikiSettings = {
  provider: "ollama",
  ollamaUrl: "http://localhost:11434",
  ollamaModel: "llama3.1:8b",
  openaiApiKey: "",
  openaiBaseUrl: "https://api.openai.com/v1",
  openaiModel: "gpt-4o",
  anthropicApiKey: "",
  anthropicModel: "claude-sonnet-4-6-20250514",
  sourcesFolder: "Sources",
  autoCompile: false,
};

const QUERY_VIEW_TYPE = "dreamwiki-query";

export default class DreamWikiPlugin extends Plugin {
  settings!: DreamWikiSettings;
  private statusBarEl!: HTMLElement;
  private serverHandle: DreamWikiServerHandle | null = null;
  private statusPoll: number | null = null;
  private updateTimer: number | null = null;

  async onload() {
    await this.loadSettings();

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.setText("DreamWiki: starting server...");

    this.registerView(QUERY_VIEW_TYPE, (leaf) => new QueryView(leaf, this));

    this.addCommand({
      id: "compile-source",
      name: "Compile source file",
      callback: () => this.promptCompile(),
    });

    this.addCommand({
      id: "open-query",
      name: "Open query panel",
      callback: () => this.activateQueryView(),
    });

    this.addCommand({
      id: "compile-all",
      name: "Compile all unprocessed sources",
      callback: () => this.compileAll(),
    });

    this.addSettingTab(new DreamWikiSettingTab(this.app, this));

    this.addRibbonIcon("book-open", "DreamWiki: Open query", () => {
      this.activateQueryView();
    });

    await this.ensureServer();
    await this.refreshStatusBar();
    this.statusPoll = window.setInterval(() => {
      void this.refreshStatusBar();
    }, 5000);
  }

  async onunload() {
    if (this.statusPoll !== null) {
      window.clearInterval(this.statusPoll);
      this.statusPoll = null;
    }
    if (this.updateTimer !== null) {
      window.clearTimeout(this.updateTimer);
      this.updateTimer = null;
    }
    if (this.serverHandle) {
      await this.serverHandle.close();
      this.serverHandle = null;
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.scheduleServerUpdate();
  }

  getVaultPath(): string {
    return (this.app.vault.adapter as { basePath: string }).basePath;
  }

  async ensureServer(): Promise<DreamWikiServerHandle> {
    if (this.serverHandle) {
      await this.serverHandle.updateConfig(this.createServerConfig());
      return this.serverHandle;
    }

    this.serverHandle = await ensureDreamWikiServer(this.createServerConfig());
    return this.serverHandle;
  }

  async request<T>(pathname: string, init?: RequestInit): Promise<T> {
    const server = await this.ensureServer();
    const response = await fetch(`${server.baseUrl}${pathname}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${server.token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`${response.status}: ${text}`);
    }

    return await response.json() as T;
  }

  async streamQuery(
    question: string,
    handlers: {
      onChunk: (markdown: string) => Promise<void>;
      onDone: (articles: string[]) => Promise<void>;
    },
  ): Promise<void> {
    const server = await this.ensureServer();
    const response = await fetch(`${server.baseUrl}/query`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${server.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ question }),
    });

    if (!response.ok || !response.body) {
      throw new Error(await response.text());
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let markdown = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";

      for (const part of parts) {
        const line = part
          .split("\n")
          .find((candidate) => candidate.startsWith("data: "));
        if (!line) continue;

        const payload = JSON.parse(line.slice(6)) as {
          chunk?: string;
          done?: boolean;
          articles_cited?: string[];
        };

        if (payload.chunk) {
          markdown += payload.chunk;
          await handlers.onChunk(markdown);
        }
        if (payload.done) {
          await handlers.onDone(payload.articles_cited ?? []);
        }
      }
    }
  }

  async promptCompile(): Promise<void> {
    const sourcesDir = this.settings.sourcesFolder;
    const files = this.app.vault.getFiles().filter((file) => file.path.startsWith(`${sourcesDir}/`));
    if (files.length === 0) {
      new Notice(`No files found in ${sourcesDir}/`);
      return;
    }

    const latest = [...files].sort((a, b) => b.stat.mtime - a.stat.mtime)[0];
    await this.request("/ingest", {
      method: "POST",
      body: JSON.stringify({ sourcePath: latest.path }),
    });
    new Notice(`Queued: ${latest.path}`);
    await this.refreshStatusBar();
  }

  async compileAll(): Promise<void> {
    const sourcesDir = this.settings.sourcesFolder;
    const files = this.app.vault.getFiles().filter((file) => file.path.startsWith(`${sourcesDir}/`) && file.extension === "md");

    if (files.length === 0) {
      new Notice(`No files found in ${sourcesDir}/`);
      return;
    }

    const deps = await this.loadDeps();
    const unprocessed = files.filter((file) => !deps.lastCompiled?.[file.path]);
    const targets = unprocessed.length > 0 ? unprocessed : files;

    for (const file of targets) {
      await this.request("/ingest", {
        method: "POST",
        body: JSON.stringify({ sourcePath: file.path }),
      });
    }

    new Notice(`Queued ${targets.length} source(s).`);
    await this.refreshStatusBar();
  }

  async activateQueryView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(QUERY_VIEW_TYPE);
    if (existing.length > 0) {
      this.app.workspace.revealLeaf(existing[0]);
      return;
    }

    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) return;

    await leaf.setViewState({ type: QUERY_VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  private scheduleServerUpdate(): void {
    if (this.updateTimer !== null) {
      window.clearTimeout(this.updateTimer);
    }

    this.updateTimer = window.setTimeout(() => {
      this.updateTimer = null;
      void this.ensureServer();
      void this.refreshStatusBar();
    }, 400);
  }

  private async refreshStatusBar(): Promise<void> {
    try {
      const status = await this.request<{
        queue_length: number;
        compiling: boolean;
        articles: number;
        current_source: string | null;
      }>("/status");

      const queueText = status.queue_length > 0 ? ` | ${status.queue_length} queued` : "";
      const currentText = status.compiling && status.current_source ? ` | compiling ${status.current_source}` : "";
      this.statusBarEl.setText(`DreamWiki: ${status.articles} articles${queueText}${currentText}`);
    } catch (error) {
      this.statusBarEl.setText(`DreamWiki: server error`);
      console.error("DreamWiki status error", error);
    }
  }

  private createServerConfig() {
    return {
      wikiRoot: this.getVaultPath(),
      sourcesFolder: this.settings.sourcesFolder,
      autoCompile: this.settings.autoCompile,
      provider: this.settings.provider,
      ollamaUrl: this.settings.ollamaUrl,
      ollamaModel: this.settings.ollamaModel,
      openaiApiKey: this.settings.openaiApiKey,
      openaiBaseUrl: this.settings.openaiBaseUrl,
      openaiModel: this.settings.openaiModel,
      anthropicApiKey: this.settings.anthropicApiKey,
      anthropicModel: this.settings.anthropicModel,
    };
  }

  private async loadDeps(): Promise<{ lastCompiled?: Record<string, string> }> {
    try {
      const adapter = this.app.vault.adapter as {
        exists(path: string): Promise<boolean>;
        read(path: string): Promise<string>;
      };

      if (!(await adapter.exists(".dreamwiki/deps.json"))) {
        return {};
      }

      return JSON.parse(await adapter.read(".dreamwiki/deps.json")) as { lastCompiled?: Record<string, string> };
    } catch {
      return {};
    }
  }
}

class QueryView extends ItemView {
  private readonly plugin: DreamWikiPlugin;
  private inputEl!: HTMLTextAreaElement;
  private resultEl!: HTMLDivElement;

  constructor(leaf: WorkspaceLeaf, plugin: DreamWikiPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return QUERY_VIEW_TYPE; }
  getDisplayText() { return "DreamWiki Query"; }
  getIcon() { return "search"; }

  async onOpen() {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass("dreamwiki-query-view");

    container.createEl("h3", { text: "DreamWiki Query" });

    this.inputEl = container.createEl("textarea", {
      placeholder: "Ask a question about your wiki...",
      cls: "dreamwiki-query-input",
    });
    this.inputEl.rows = 3;

    const submitBtn = container.createEl("button", {
      text: "Ask",
      cls: "mod-cta dreamwiki-query-submit",
    });
    submitBtn.addEventListener("click", () => {
      void this.runQuery();
    });

    this.inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void this.runQuery();
      }
    });

    this.resultEl = container.createDiv({ cls: "dreamwiki-query-result" });
  }

  async runQuery() {
    const question = this.inputEl.value.trim();
    if (!question) return;

    this.resultEl.empty();
    this.resultEl.createEl("p", { text: "Querying wiki...", cls: "dreamwiki-loading" });

    try {
      let citedArticles: string[] = [];
      await this.plugin.streamQuery(question, {
        onChunk: async (markdown) => {
          this.resultEl.empty();
          await MarkdownRenderer.render(this.app, markdown, this.resultEl, "", this.plugin);
        },
        onDone: async (articles) => {
          citedArticles = articles;
        },
      });

      if (citedArticles.length > 0) {
        const sourcesEl = this.resultEl.createDiv({ cls: "dreamwiki-sources" });
        sourcesEl.createEl("h4", { text: "Sources" });
        for (const articlePath of citedArticles) {
          const link = sourcesEl.createEl("a", { text: articlePath, href: "#" });
          link.addEventListener("click", (event) => {
            event.preventDefault();
            this.app.workspace.openLinkText(articlePath, "", false);
          });
          sourcesEl.createEl("br");
        }
      }
    } catch (error) {
      this.resultEl.empty();
      this.resultEl.createEl("p", {
        text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        cls: "dreamwiki-error",
      });
    }
  }
}

class DreamWikiSettingTab extends PluginSettingTab {
  private readonly plugin: DreamWikiPlugin;

  constructor(app: App, plugin: DreamWikiPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "DreamWiki Settings" });

    new Setting(containerEl)
      .setName("LLM Provider")
      .setDesc("Which LLM to use for compilation and queries")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("ollama", "Ollama (local)")
          .addOption("openai", "OpenAI / compatible")
          .addOption("anthropic", "Anthropic (Claude)")
          .setValue(this.plugin.settings.provider)
          .onChange(async (value) => {
            this.plugin.settings.provider = value as DreamWikiSettings["provider"];
            await this.plugin.saveSettings();
            this.display();
          }),
      );

    if (this.plugin.settings.provider === "ollama") {
      new Setting(containerEl)
        .setName("Ollama URL")
        .addText((text) =>
          text.setValue(this.plugin.settings.ollamaUrl).onChange(async (value) => {
            this.plugin.settings.ollamaUrl = value;
            await this.plugin.saveSettings();
          }),
        );
      new Setting(containerEl)
        .setName("Model")
        .addText((text) =>
          text.setValue(this.plugin.settings.ollamaModel).onChange(async (value) => {
            this.plugin.settings.ollamaModel = value;
            await this.plugin.saveSettings();
          }),
        );
    } else if (this.plugin.settings.provider === "openai") {
      new Setting(containerEl)
        .setName("API Key")
        .addText((text) => {
          text.inputEl.type = "password";
          return text.setValue(this.plugin.settings.openaiApiKey).onChange(async (value) => {
            this.plugin.settings.openaiApiKey = value;
            await this.plugin.saveSettings();
          });
        });
      new Setting(containerEl)
        .setName("Base URL")
        .addText((text) =>
          text.setValue(this.plugin.settings.openaiBaseUrl).onChange(async (value) => {
            this.plugin.settings.openaiBaseUrl = value;
            await this.plugin.saveSettings();
          }),
        );
      new Setting(containerEl)
        .setName("Model")
        .addText((text) =>
          text.setValue(this.plugin.settings.openaiModel).onChange(async (value) => {
            this.plugin.settings.openaiModel = value;
            await this.plugin.saveSettings();
          }),
        );
    } else {
      new Setting(containerEl)
        .setName("API Key")
        .addText((text) => {
          text.inputEl.type = "password";
          return text.setValue(this.plugin.settings.anthropicApiKey).onChange(async (value) => {
            this.plugin.settings.anthropicApiKey = value;
            await this.plugin.saveSettings();
          });
        });
      new Setting(containerEl)
        .setName("Model")
        .addText((text) =>
          text.setValue(this.plugin.settings.anthropicModel).onChange(async (value) => {
            this.plugin.settings.anthropicModel = value;
            await this.plugin.saveSettings();
          }),
        );
    }

    new Setting(containerEl)
      .setName("Sources folder")
      .setDesc("Folder the server watches for new source documents")
      .addText((text) =>
        text.setValue(this.plugin.settings.sourcesFolder).onChange(async (value) => {
          this.plugin.settings.sourcesFolder = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Auto-compile")
      .setDesc("Automatically compile changed sources through the local DreamWiki server")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoCompile).onChange(async (value) => {
          this.plugin.settings.autoCompile = value;
          await this.plugin.saveSettings();
        }),
      );
  }
}
