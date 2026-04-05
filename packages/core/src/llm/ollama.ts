import type { LLMProvider, ChatMessage, CompletionOptions } from "../types.js";

export class OllamaProvider implements LLMProvider {
  name = "ollama";
  private baseUrl: string;
  private model: string;

  constructor(options?: { baseUrl?: string; model?: string }) {
    this.baseUrl = options?.baseUrl ?? "http://localhost:11434";
    this.model = options?.model ?? "llama3.1:8b";
  }

  async isAvailable(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async complete(messages: ChatMessage[], options?: CompletionOptions): Promise<string> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      stream: false,
      think: false, // Disable thinking mode (qwen3.5 etc.) to avoid empty content
      keep_alive: "10m",
      options: {
        temperature: options?.temperature ?? 0.3,
        num_predict: options?.maxTokens ?? 4096,
      },
    };

    if (options?.jsonMode) {
      body.format = "json";
    }

    // No timeout — local LLM inference can take minutes for complex prompts
    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Ollama API error (${res.status}): ${text}`);
    }

    const data = (await res.json()) as { message?: { content?: string; thinking?: string } };
    const content = data.message?.content ?? "";

    // Some models put the answer in thinking when content is empty
    if (!content && data.message?.thinking) {
      return data.message.thinking;
    }

    return content;
  }
}
