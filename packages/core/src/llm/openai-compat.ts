import type { LLMProvider, ChatMessage, CompletionOptions } from "../types.js";

export class OpenAICompatibleProvider implements LLMProvider {
  name: string;
  private baseUrl: string;
  private apiKey: string;
  private model: string;

  constructor(options: { baseUrl?: string; apiKey: string; model?: string; name?: string }) {
    this.baseUrl = options.baseUrl ?? "https://api.openai.com/v1";
    this.apiKey = options.apiKey;
    this.model = options.model ?? "gpt-4o";
    this.name = options.name ?? "openai";
  }

  async isAvailable(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async complete(messages: ChatMessage[], options?: CompletionOptions): Promise<string> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: options?.temperature ?? 0.3,
      max_tokens: options?.maxTokens ?? 4096,
    };

    // Note: OpenAI json_object mode requires a top-level object, but our compile
    // prompt asks for a top-level array. We skip response_format and rely on the
    // prompt instruction + validation layer to handle JSON output.
    // json_mode flag is intentionally not mapped to response_format here.

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`OpenAI API error (${res.status}): ${text}`);
    }

    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content ?? "";
  }
}
